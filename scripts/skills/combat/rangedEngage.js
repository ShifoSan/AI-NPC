import { world } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  findSurfaceY,
  getContainer,
  hasLineOfSight,
  isEntityAlive,
  isEntityValid,
  lookAtEntity,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  selectItemMatching,
  stopMoving
} from "../../core/primitives.js";

const BOW_ID = "minecraft:bow";
const ARROW_ID = "minecraft:arrow";
const MIN_RANGE = 8;
const MAX_RANGE = 15;
const URGENT_KITE_RANGE = 5.5;
const MAX_TRACK_DIST = 32;
const CHARGE_TICKS = 22;
const POST_SHOT_COOLDOWN = 6;
const NAV_REFRESH_TICKS = 8;
const KILL_GRACE_TICKS = 50;
const KITE_CHECK_BUDGET = 21;
const LOS_MAX_CHECKS = 20;
const STALL_WINDOW_TICKS = 25;
const STALL_MIN_MOVE = 0.4;
const MAX_LOS_STALLS = 3;

const KITE_ANGLES_RAD = [0, 0.55, -0.55];

function getEntityHealth(entity) {
  try {
    const comp = entity?.getComponent?.("minecraft:health");
    return typeof comp?.currentValue === "number" ? comp.currentValue : null;
  } catch {
    return null;
  }
}

function sameDimension(ctx, entity) {
  try {
    if (entity?.dimension && ctx?.dimension) {
      return entity.dimension.id === ctx.dimension.id;
    }
    return true;
  } catch {
    return false;
  }
}

function hasItemInInventory(bot, typeId) {
  try {
    const container = getContainer(bot);
    if (!container) return false;
    for (let i = 0; i < container.size; i++) {
      const item = container.getItem(i);
      if (item && item.typeId === typeId && item.amount > 0) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function resolveTarget(ctx, targetId) {
  if (!isEntityValid(ctx?.bot)) return null;

  if (targetId) {
    const sensorHostile = ctx.sensors?.nearestHostile;
    if (sensorHostile?.id === targetId && isEntityAlive(sensorHostile) && sameDimension(ctx, sensorHostile)) {
      return sensorHostile;
    }

    try {
      const direct = world.getEntity?.(targetId);
      if (isEntityAlive(direct) && sameDimension(ctx, direct)) {
        return direct;
      }
    } catch {}

    try {
      const nearby = ctx.dimension?.getEntities?.({
        location: ctx.bot.location,
        maxDistance: MAX_TRACK_DIST + 8
      });
      if (nearby) {
        for (const e of nearby) {
          if (e?.id === targetId && isEntityAlive(e)) return e;
        }
      }
    } catch {}

    return null;
  }

  const nearest = ctx.sensors?.nearestHostile;
  if (isEntityAlive(nearest) && nearest.id !== ctx.bot.id && sameDimension(ctx, nearest)) {
    return nearest;
  }

  return null;
}

function aimAtTarget(ctx, target, targetPos, d) {
  if (d > 6) {
    const arcLift = Math.min(2.2, d * d * 0.008);
    lookAtPos(ctx, {
      x: targetPos.x,
      y: targetPos.y + 1.0 + arcLift,
      z: targetPos.z
    });
  } else if (target) {
    lookAtEntity(ctx, target);
  } else {
    lookAtPos(ctx, { x: targetPos.x, y: targetPos.y + 1.0, z: targetPos.z });
  }
}

function pickKitePoint(ctx, targetPos) {
  const botPos = ctx.bot.location;
  let dx = botPos.x - targetPos.x;
  let dz = botPos.z - targetPos.z;
  const len = Math.hypot(dx, dz);

  if (len < 0.001) {
    dx = 1;
    dz = 0;
  } else {
    dx /= len;
    dz /= len;
  }

  const baseAngle = Math.atan2(dz, dx);
  const stepDist = 6;
  const approxY = Math.floor(botPos.y);
  let checks = 0;

  for (const offset of KITE_ANGLES_RAD) {
    // findSurfaceY(..., delta) performs up to (2 * delta + 1) * 3 = 6 * delta + 3 block reads
    const remaining = KITE_CHECK_BUDGET - checks;
    if (remaining < 3) break;
    const maxDelta = Math.min(3, Math.floor((remaining - 3) / 6));

    const angle = baseAngle + offset;
    const tx = botPos.x + Math.cos(angle) * stepDist;
    const tz = botPos.z + Math.sin(angle) * stepDist;

    const res = findSurfaceY(ctx.dimension, tx, approxY, tz, maxDelta);
    checks += res.checks;

    if (res.y !== null) {
      if (checks > 0) ctx.budget?.consumeScan?.(checks);
      return { x: tx, y: res.y, z: tz };
    }
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return {
    x: botPos.x + dx * stepDist,
    y: botPos.y,
    z: botPos.z + dz * stepDist
  };
}

function stopUsingSafe(bot) {
  try {
    bot.stopUsingItem();
  } catch {}
}

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

export default defineSkill({
  id: "rangedEngage",
  category: "combat",
  priority: SkillPriority.COMBAT,
  interruptible: true,
  isReflex: false,
  description: "Engages target with a bow at 8-15 blocks, kiting backward if rushed and charging for 22 ticks.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx?.bot)) return false;
    if (!hasItemInInventory(ctx.bot, BOW_ID)) return false;
    if (!hasItemInInventory(ctx.bot, ARROW_ID)) return false;

    const params = args ?? ctx.args ?? {};
    return resolveTarget(ctx, params.targetId) !== null;
  },

  start(ctx, args) {
    const params = args ?? ctx.args ?? {};
    const state = ctx.skillState;

    state.targetId = params.targetId ?? null;
    state.target = resolveTarget(ctx, state.targetId);
    if (!state.targetId && state.target?.id) {
      state.targetId = state.target.id;
    }

    state.bowSlot = selectItemMatching(ctx.bot, (id) => id === BOW_ID);
    state.charging = false;
    state.chargeStartTick = -999;
    state.nextShotTick = ctx.tick;
    state.lastShotTick = -999;
    state.shotsFired = 0;
    state.lastNavTick = -999;
    state.kitePos = null;
    state.wasBlockedLos = false;
    state.losStallCount = 0;
    state.losLastProgressTick = ctx.tick;
    try {
      state.losLastProgressPos = isEntityValid(ctx.bot) ? { ...ctx.bot.location } : null;
    } catch {
      state.losLastProgressPos = null;
    }
  },

  resume(ctx) {
    const state = ctx.skillState;
    state.charging = false;
    state.kitePos = null;
    state.lastNavTick = -999;
    state.wasBlockedLos = false;
    state.losStallCount = 0;
    state.losLastProgressTick = ctx.tick;
    try {
      state.losLastProgressPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    } catch {
      state.losLastProgressPos = null;
    }
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const bot = ctx.bot;
    const state = ctx.skillState;

    if (!hasItemInInventory(bot, BOW_ID)) {
      if (state.charging) stopUsingSafe(bot);
      state.charging = false;
      return SkillResult.failed("no_bow");
    }

    if (!hasItemInInventory(bot, ARROW_ID)) {
      if (state.charging) stopUsingSafe(bot);
      state.charging = false;
      return SkillResult.failed("no_arrows");
    }

    let target = state.target;
    if (isEntityValid(target)) {
      const hp = getEntityHealth(target);
      if (hp !== null && hp <= 0) {
        if (state.charging) stopUsingSafe(bot);
        state.charging = false;
        return SkillResult.success("target_eliminated");
      }
    } else {
      const reacquired = state.targetId ? resolveTarget(ctx, state.targetId) : null;
      if (reacquired) {
        state.target = reacquired;
        target = reacquired;
      } else {
        if (state.charging) stopUsingSafe(bot);
        state.charging = false;
        if (state.shotsFired > 0 && ctx.tick - state.lastShotTick <= KILL_GRACE_TICKS) {
          return SkillResult.success("target_eliminated");
        }
        return SkillResult.failed("target_lost");
      }
    }

    if (!sameDimension(ctx, target)) {
      if (state.charging) stopUsingSafe(bot);
      state.charging = false;
      return SkillResult.failed("target_lost");
    }

    let botPos;
    let targetPos;
    let d;
    try {
      botPos = bot.location;
      targetPos = target.location;
      d = dist(botPos, targetPos);
    } catch {
      if (state.charging) stopUsingSafe(bot);
      state.charging = false;
      return SkillResult.failed("target_lost");
    }

    if (d > MAX_TRACK_DIST) {
      if (state.charging) stopUsingSafe(bot);
      state.charging = false;
      return SkillResult.failed("target_lost");
    }

    // Ensure bow stays equipped in hotbar
    if (state.bowSlot === -1) {
      state.bowSlot = selectItemMatching(bot, (id) => id === BOW_ID);
      if (state.bowSlot === -1) return SkillResult.failed("no_bow");
    } else {
      try {
        const current = getContainer(bot)?.getItem(state.bowSlot);
        if (current?.typeId !== BOW_ID) {
          state.bowSlot = selectItemMatching(bot, (id) => id === BOW_ID);
          if (state.bowSlot === -1) return SkillResult.failed("no_bow");
        } else {
          bot.selectedSlotIndex = state.bowSlot;
        }
      } catch {}
    }

    // 1. Target too close (< 8 blocks): kite backward
    if (d < MIN_RANGE) {
      state.wasBlockedLos = false;
      state.losStallCount = 0;

      const chargeElapsed = state.charging ? ctx.tick - state.chargeStartTick : 0;

      // Cancel early draw if target rushes inside 5.5 blocks so we can sprint away
      if (d < URGENT_KITE_RANGE && state.charging && chargeElapsed < CHARGE_TICKS - 4) {
        stopUsingSafe(bot);
        state.charging = false;
      }

      if (!state.kitePos || ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        state.kitePos = pickKitePoint(ctx, targetPos);
        state.lastNavTick = ctx.tick;
      }

      setSprintingSafe(bot, !state.charging && d < URGENT_KITE_RANGE);
      moveDirectTo(ctx, state.kitePos, state.charging ? 0.85 : 1.0);
      aimAtTarget(ctx, target, targetPos, d);

      if (state.charging && chargeElapsed >= CHARGE_TICKS) {
        stopUsingSafe(bot);
        state.charging = false;
        state.shotsFired++;
        state.lastShotTick = ctx.tick;
        state.nextShotTick = ctx.tick + POST_SHOT_COOLDOWN;
      }

      return SkillResult.running();
    }

    // 2. Target too far (> 15 blocks): close distance into range
    if (d > MAX_RANGE) {
      state.wasBlockedLos = false;
      state.losStallCount = 0;

      if (state.charging) {
        stopUsingSafe(bot);
        state.charging = false;
      }

      setSprintingSafe(bot, d > MAX_RANGE + 3);
      lookAtEntity(ctx, target);

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        navigateTo(ctx, targetPos, 1.0);
        state.lastNavTick = ctx.tick;
      }

      return SkillResult.running();
    }

    // 3. Optimal engagement band (8-15 blocks): verify LOS before drawing or releasing
    state.kitePos = null;
    const hasLos = hasLineOfSight(ctx, target, LOS_MAX_CHECKS);

    if (!hasLos) {
      if (state.charging) {
        stopUsingSafe(bot);
        state.charging = false;
      }

      if (!state.wasBlockedLos || !state.losLastProgressPos) {
        state.wasBlockedLos = true;
        state.losLastProgressTick = ctx.tick;
        state.losLastProgressPos = { ...botPos };
        state.losStallCount = 0;
        state.lastNavTick = -999;
      }

      setSprintingSafe(bot, false);
      lookAtEntity(ctx, target);

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        navigateTo(ctx, targetPos, 1.0);
        state.lastNavTick = ctx.tick;
      }

      if (ctx.tick - state.losLastProgressTick >= STALL_WINDOW_TICKS) {
        const moved = dist(botPos, state.losLastProgressPos);
        if (moved < STALL_MIN_MOVE) {
          state.losStallCount++;
          if (state.losStallCount >= MAX_LOS_STALLS) {
            stopMoving(ctx);
            return SkillResult.failed("no_line_of_sight");
          }
        } else {
          state.losStallCount = 0;
        }
        state.losLastProgressTick = ctx.tick;
        state.losLastProgressPos = { ...botPos };
      }

      return SkillResult.running();
    }

    // Clear sightline: hold steady, aim with vertical arc, charge 22 ticks, release
    state.wasBlockedLos = false;
    state.losStallCount = 0;
    state.losLastProgressPos = null;

    setSprintingSafe(bot, false);
    stopMoving(ctx);
    aimAtTarget(ctx, target, targetPos, d);

    if (!state.charging) {
      if (ctx.tick >= state.nextShotTick) {
        try {
          bot.selectedSlotIndex = state.bowSlot;
          const started = bot.useItemInSlot(state.bowSlot);
          if (started !== false) {
            state.charging = true;
            state.chargeStartTick = ctx.tick;
          }
        } catch {
          return SkillResult.failed("bow_use_failed");
        }
      }
      return SkillResult.running();
    }

    if (ctx.tick - state.chargeStartTick >= CHARGE_TICKS) {
      stopUsingSafe(bot);
      state.charging = false;
      state.shotsFired++;
      state.lastShotTick = ctx.tick;
      state.nextShotTick = ctx.tick + POST_SHOT_COOLDOWN;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) {
      stopUsingSafe(ctx.bot);
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
    }
    if (ctx?.skillState) {
      ctx.skillState.charging = false;
    }
  }
});

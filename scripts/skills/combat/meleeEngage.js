import { world } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  equipBestWeapon,
  hasLineOfSight,
  isEntityAlive,
  isEntityValid,
  lookAtEntity,
  moveDirectTo,
  navigateToEntity,
  stopMoving
} from "../../core/primitives.js";

const ATTACK_REACH = 3.2;
const CRIT_APPROACH_DIST = 4.5;
const MAX_CHASE_DIST = 32;
const NAV_REFRESH_TICKS = 8;
const JUMP_COOLDOWN_TICKS = 14;
const KILL_GRACE_TICKS = 40;
const ATTACK_PACE_MIN = 10;
const ATTACK_PACE_MAX = 12;
const STALL_WINDOW_TICKS = 25;
const STALL_MIN_PROGRESS = 0.4;
const MAX_CHASE_STALLS = 3;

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
        maxDistance: MAX_CHASE_DIST + 12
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

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

function tryJump(bot) {
  try {
    if (bot.isOnGround === false) return false;
    bot.jump();
    return true;
  } catch {
    return false;
  }
}

function isFalling(bot) {
  try {
    const vel = bot.getVelocity?.();
    return Boolean(vel && vel.y < -0.04);
  } catch {
    return false;
  }
}

function nextAttackInterval(attackCount) {
  // Paces attacks between 10 and 12 ticks
  return ATTACK_PACE_MIN + (attackCount % (ATTACK_PACE_MAX - ATTACK_PACE_MIN + 1));
}

export default defineSkill({
  id: "meleeEngage",
  category: "combat",
  priority: SkillPriority.COMBAT,
  interruptible: true,
  isReflex: false,
  description: "Equips best sword/axe, closes with sprint-jump crits, and paces melee attacks every 10-12 ticks.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx?.bot)) return false;
    const params = args ?? ctx.args ?? {};
    return resolveTarget(ctx, params.targetId) !== null;
  },

  start(ctx, args) {
    const params = args ?? ctx.args ?? {};
    const state = ctx.skillState;
    const { weaponId, slot } = equipBestWeapon(ctx.bot);

    state.targetId = params.targetId ?? null;
    state.target = resolveTarget(ctx, state.targetId);
    if (!state.targetId && state.target?.id) {
      state.targetId = state.target.id;
    }

    state.weaponId = weaponId;
    state.weaponSlot = slot;
    state.attackCount = 0;
    state.attackInterval = ATTACK_PACE_MIN;
    state.lastAttackTick = -999;
    state.lastNavTick = -999;
    state.lastJumpTick = -999;
    state.hadHit = false;
    state.lastTargetHp = state.target ? getEntityHealth(state.target) : null;

    let startPos = null;
    let startDist = Infinity;
    try {
      if (isEntityValid(ctx.bot)) {
        startPos = { ...ctx.bot.location };
        if (isEntityValid(state.target)) {
          startDist = dist(startPos, state.target.location);
        }
      }
    } catch {}

    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = startPos;
    state.bestChaseDist = startDist;
    state.stallCount = 0;
  },

  resume(ctx) {
    const state = ctx.skillState;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    try {
      state.lastProgressPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    } catch {
      state.lastProgressPos = null;
    }
    state.bestChaseDist = Infinity;
    state.stallCount = 0;
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const bot = ctx.bot;
    const state = ctx.skillState;
    let target = state.target;

    // Check explicit death first
    if (isEntityValid(target)) {
      const hp = getEntityHealth(target);
      if (hp !== null) {
        if (hp <= 0) return SkillResult.success("target_eliminated");
        state.lastTargetHp = hp;
      }
    } else {
      // Attempt single re-acquire by ID in case reference went stale
      const reacquired = state.targetId ? resolveTarget(ctx, state.targetId) : null;
      if (reacquired) {
        state.target = reacquired;
        target = reacquired;
      } else {
        const recentlyHit = state.hadHit && ctx.tick - state.lastAttackTick <= KILL_GRACE_TICKS;
        if (recentlyHit) {
          return SkillResult.success("target_eliminated");
        }
        return SkillResult.failed("target_lost");
      }
    }

    if (!sameDimension(ctx, target)) {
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
      return SkillResult.failed("target_lost");
    }

    if (d > MAX_CHASE_DIST) {
      return SkillResult.failed("target_lost");
    }

    if (state.weaponSlot !== -1) {
      try {
        bot.selectedSlotIndex = state.weaponSlot;
      } catch {}
    }

    lookAtEntity(ctx, target);

    const sinceAttack = ctx.tick - state.lastAttackTick;
    const sinceJump = ctx.tick - state.lastJumpTick;
    const inReach = d <= ATTACK_REACH;
    const hasLos = inReach ? hasLineOfSight(ctx, target, 8) : false;

    if (!inReach || !hasLos) {
      setSprintingSafe(bot, d > 2.4);

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        navigateToEntity(ctx, target, 1.0);
        state.lastNavTick = ctx.tick;
      }

      // Chase stall detection across 25-tick windows
      if (!state.lastProgressPos) {
        state.lastProgressPos = { ...botPos };
        state.lastProgressTick = ctx.tick;
        state.bestChaseDist = d;
      } else if (ctx.tick - state.lastProgressTick >= STALL_WINDOW_TICKS) {
        const moved = dist(botPos, state.lastProgressPos);
        const closedDist = Number.isFinite(state.bestChaseDist) ? state.bestChaseDist - d : 0;

        if (moved < STALL_MIN_PROGRESS && closedDist < STALL_MIN_PROGRESS) {
          state.stallCount++;
          if (state.stallCount >= MAX_CHASE_STALLS) {
            setSprintingSafe(bot, false);
            stopMoving(ctx);
            return SkillResult.failed("target_unreachable");
          }
          if (tryJump(bot)) {
            state.lastJumpTick = ctx.tick;
          }
        } else {
          state.stallCount = 0;
        }

        state.lastProgressTick = ctx.tick;
        state.lastProgressPos = { ...botPos };
        if (d < state.bestChaseDist) {
          state.bestChaseDist = d;
        }
      }

      // Leap when closing into crit window (only when out of reach, not blocked by a wall)
      if (
        !inReach &&
        d <= CRIT_APPROACH_DIST &&
        sinceJump >= JUMP_COOLDOWN_TICKS &&
        sinceAttack >= state.attackInterval - 4
      ) {
        if (tryJump(bot)) {
          state.lastJumpTick = ctx.tick;
        }
      }

      return SkillResult.running();
    }

    // Within melee reach with clear line of sight
    state.stallCount = 0;
    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = { ...botPos };
    state.bestChaseDist = d;
    state.lastNavTick = -999;

    if (d < 1.8) {
      setSprintingSafe(bot, false);
      stopMoving(ctx);
    } else {
      setSprintingSafe(bot, true);
      moveDirectTo(ctx, targetPos, 0.9);
    }

    // Initiate crit hop shortly before swing is ready
    if (sinceJump >= JUMP_COOLDOWN_TICKS && sinceAttack >= state.attackInterval - 3) {
      if (tryJump(bot)) {
        state.lastJumpTick = ctx.tick;
      }
    }

    // Wait briefly for downward arc on fresh jump, bounded by max 12-tick cadence
    const waitingForCritArc =
      sinceJump > 0 && sinceJump <= 2 && !isFalling(bot) && sinceAttack < ATTACK_PACE_MAX;

    if (sinceAttack >= state.attackInterval && !waitingForCritArc) {
      try {
        if (typeof bot.attackEntity === "function") {
          bot.attackEntity(target);
        } else {
          bot.attack?.();
        }
      } catch {
        return SkillResult.failed("attack_failed");
      }

      state.hadHit = true;
      state.lastAttackTick = ctx.tick;
      state.attackCount++;
      state.attackInterval = nextAttackInterval(state.attackCount);

      const postHp = getEntityHealth(target);
      if (postHp !== null && postHp <= 0) {
        return SkillResult.success("target_eliminated");
      }
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) {
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
    }
  }
});

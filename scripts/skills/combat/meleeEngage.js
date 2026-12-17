import { world } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  lookAtEntity,
  moveDirectTo,
  navigateTo,
  selectItemMatching,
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

const WEAPON_PRIORITY = Object.freeze([
  "minecraft:netherite_sword",
  "minecraft:diamond_sword",
  "minecraft:netherite_axe",
  "minecraft:iron_sword",
  "minecraft:diamond_axe",
  "minecraft:stone_sword",
  "minecraft:iron_axe",
  "minecraft:golden_sword",
  "minecraft:wooden_sword",
  "minecraft:stone_axe",
  "minecraft:golden_axe",
  "minecraft:wooden_axe"
]);

function isEntityValid(entity) {
  if (!entity) return false;
  try {
    if (typeof entity.isValid === "function") return entity.isValid();
    if (typeof entity.isValid === "boolean") return entity.isValid;
    return Boolean(entity.location);
  } catch {
    return false;
  }
}

function getEntityHealth(entity) {
  try {
    const comp = entity?.getComponent?.("minecraft:health");
    return typeof comp?.currentValue === "number" ? comp.currentValue : null;
  } catch {
    return null;
  }
}

function isEntityAlive(entity) {
  if (!isEntityValid(entity)) return false;
  const hp = getEntityHealth(entity);
  return hp === null || hp > 0;
}

function equipBestWeapon(bot) {
  for (const weaponId of WEAPON_PRIORITY) {
    const slot = selectItemMatching(bot, (id) => id === weaponId);
    if (slot !== -1) return { weaponId, slot };
  }
  return { weaponId: null, slot: -1 };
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

    let d;
    let targetPos;
    try {
      targetPos = target.location;
      d = dist(bot.location, targetPos);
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

    if (d > ATTACK_REACH) {
      setSprintingSafe(bot, d > 2.4);

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        const nav = navigateTo(ctx, targetPos, 1.2);
        if (!nav) {
          moveDirectTo(ctx, targetPos, 1.2);
        }
        state.lastNavTick = ctx.tick;
      }

      // Leap when closing into crit window
      if (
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

    // Within melee reach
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

import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import {
  dist,
  equipBestWeapon,
  hasLineOfSight,
  isEntityAlive,
  isEntityValid,
  lookAtEntity,
  navigateTo,
  stopMoving
} from "../core/primitives.js";

const DAMAGE_WINDOW_TICKS = 60;
const MIN_HP_RATIO = 0.35;
const ATTACK_REACH = 3.2;
const MAX_ENGAGE_DIST = 16;
const MAX_ENGAGE_TICKS = 160;
const ATTACK_COOLDOWN_TICKS = 10;
const NAV_REFRESH_TICKS = 10;
const STALL_WINDOW_TICKS = 25;
const MAX_STALL_WINDOWS = 3;
const MIN_CLOSE_DIST = 0.5;
const CHASE_SPEED = 1.0;

function isFriendlyOrExcluded(ctx, attacker) {
  if (!attacker) return true;
  if (attacker.id && ctx.bot?.id && attacker.id === ctx.bot.id) return true;
  if (attacker.typeId === "minecraft:creeper") return true;

  const ownerName = ctx.memory?.ownerName;
  if (ownerName && typeof attacker.name === "string") {
    if (attacker.name.toLowerCase() === ownerName.toLowerCase()) return true;
  }

  if (ctx.memory?.allyEntityIds?.has?.(attacker.id)) return true;

  if (ctx.memory?.teamId && attacker.teamId && attacker.teamId === ctx.memory.teamId) {
    return true;
  }

  return false;
}

function getValidAttacker(ctx) {
  const attacker = ctx.sensors?.lastAttacker;
  if (!isEntityAlive(attacker)) return null;
  if (isFriendlyOrExcluded(ctx, attacker)) return null;
  try {
    if (attacker.dimension && ctx.dimension && attacker.dimension.id !== ctx.dimension.id) {
      return null;
    }
    if (dist(ctx.bot.location, attacker.location) > MAX_ENGAGE_DIST) return null;
  } catch {
    return null;
  }
  return attacker;
}

export default defineSkill({
  id: "selfDefense",
  category: "reflex",
  priority: SkillPriority.REFLEX_HIGH,
  interruptible: true,
  isReflex: true,
  description: "Equips best weapon and retaliates against hostile attackers with LOS and stall guards.",

  canRun(ctx) {
    if (!isEntityValid(ctx?.bot)) return false;
    const sensors = ctx.sensors;
    if (!sensors) return false;

    const sinceDamaged = ctx.tick - (sensors.lastDamagedTick ?? -999);
    if (sinceDamaged < 0 || sinceDamaged >= DAMAGE_WINDOW_TICKS) return false;
    if (!(sensors.maxHp > 0) || sensors.hp <= sensors.maxHp * MIN_HP_RATIO) return false;

    return getValidAttacker(ctx) !== null;
  },

  start(ctx) {
    const state = ctx.skillState;
    const { weaponId, slot } = equipBestWeapon(ctx.bot);
    state.weaponId = weaponId;
    state.weaponSlot = slot;
    state.target = getValidAttacker(ctx);
    state.startTick = ctx.tick;
    state.lastAttackTick = -999;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    state.stallCount = 0;
    try {
      state.lastTargetDist = state.target ? dist(ctx.bot.location, state.target.location) : Infinity;
    } catch {
      state.lastTargetDist = Infinity;
    }
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const sensors = ctx.sensors;
    if (sensors?.maxHp > 0 && sensors.hp <= sensors.maxHp * MIN_HP_RATIO) {
      return SkillResult.failed("low_hp");
    }

    const state = ctx.skillState;
    if (ctx.tick - state.startTick >= MAX_ENGAGE_TICKS) {
      return SkillResult.failed("engage_timeout");
    }

    const latestAttacker = getValidAttacker(ctx);
    if (latestAttacker) state.target = latestAttacker;

    const target = state.target;
    if (!isEntityAlive(target) || isFriendlyOrExcluded(ctx, target)) {
      return SkillResult.success("attacker_eliminated");
    }

    let d;
    try {
      d = dist(ctx.bot.location, target.location);
    } catch {
      return SkillResult.failed("target_unloaded");
    }

    const sinceDamaged = ctx.tick - (sensors?.lastDamagedTick ?? -999);
    if (sinceDamaged >= DAMAGE_WINDOW_TICKS && d > ATTACK_REACH + 2) {
      return SkillResult.success("attacker_disengaged");
    }

    if (d > MAX_ENGAGE_DIST + 2) {
      return SkillResult.failed("target_out_of_range");
    }

    if (state.weaponSlot !== -1) {
      try {
        ctx.bot.selectedSlotIndex = state.weaponSlot;
      } catch {}
    }

    lookAtEntity(ctx, target);

    const canHit = d <= ATTACK_REACH && hasLineOfSight(ctx, target, 8);
    if (canHit) {
      stopMoving(ctx);
      state.stallCount = 0;
      state.lastProgressTick = ctx.tick;
      state.lastTargetDist = d;

      if (ctx.tick - state.lastAttackTick >= ATTACK_COOLDOWN_TICKS) {
        try {
          if (typeof ctx.bot.attackEntity === "function") {
            ctx.bot.attackEntity(target);
          } else {
            ctx.bot.attack?.();
          }
        } catch {
          return SkillResult.failed("attack_failed");
        }
        state.lastAttackTick = ctx.tick;
      }
      return SkillResult.running();
    }

    // Track whether we are closing distance across 25-tick windows
    if (ctx.tick - state.lastProgressTick >= STALL_WINDOW_TICKS) {
      const closed =
        Number.isFinite(state.lastTargetDist) && state.lastTargetDist - d >= MIN_CLOSE_DIST;
      if (closed) {
        state.stallCount = 0;
      } else {
        state.stallCount = (state.stallCount ?? 0) + 1;
        if (state.stallCount >= MAX_STALL_WINDOWS) {
          return SkillResult.failed("target_unreachable");
        }
      }
      state.lastTargetDist = d;
      state.lastProgressTick = ctx.tick;
    }

    if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      navigateTo(ctx, target.location, CHASE_SPEED);
      state.lastNavTick = ctx.tick;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) stopMoving(ctx);
  }
});

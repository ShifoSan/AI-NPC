import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import {
  dist,
  lookAtEntity,
  moveDirectTo,
  navigateTo,
  selectItemMatching,
  stopMoving
} from "../core/primitives.js";

const DAMAGE_WINDOW_TICKS = 60;
const MIN_HP_RATIO = 0.35;
const ATTACK_REACH = 3.2;
const MAX_ENGAGE_DIST = 16;
const ATTACK_COOLDOWN_TICKS = 10;
const NAV_REFRESH_TICKS = 10;

// Ordered by Bedrock melee effectiveness across swords and axes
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

function isEntityAlive(entity) {
  if (!isEntityValid(entity)) return false;
  try {
    const health = entity.getComponent?.("minecraft:health");
    if (health && health.currentValue <= 0) return false;
    return true;
  } catch {
    return false;
  }
}

function equipBestWeapon(bot) {
  for (const weaponId of WEAPON_PRIORITY) {
    const slot = selectItemMatching(bot, (id) => id === weaponId);
    if (slot !== -1) return { weaponId, slot };
  }
  return { weaponId: null, slot: -1 };
}

function getValidAttacker(ctx) {
  const attacker = ctx.sensors?.lastAttacker;
  if (!isEntityAlive(attacker)) return null;
  if (attacker.id && ctx.bot?.id && attacker.id === ctx.bot.id) return null;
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
  description: "Equips best sword or axe and fights back against a recent attacker when HP > 35%.",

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
    state.lastAttackTick = -999;
    state.lastNavTick = -999;
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const sensors = ctx.sensors;
    if (sensors?.maxHp > 0 && sensors.hp <= sensors.maxHp * MIN_HP_RATIO) {
      return SkillResult.failed("low_hp");
    }

    const state = ctx.skillState;
    const latestAttacker = getValidAttacker(ctx);
    if (latestAttacker) state.target = latestAttacker;

    const target = state.target;
    if (!isEntityAlive(target)) {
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

    if (d <= ATTACK_REACH) {
      stopMoving(ctx);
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
    } else if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      const nav = navigateTo(ctx, target.location, 1.1);
      if (!nav) {
        moveDirectTo(ctx, target.location, 1.1);
      }
      state.lastNavTick = ctx.tick;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) stopMoving(ctx);
  }
});

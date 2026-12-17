import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import { EquipmentSlot, dist, lookAtEntity, stopMoving } from "../../core/primitives.js";

const SHIELD_ID = "minecraft:shield";
const THREAT_RADIUS = 10;
const CLEAR_RADIUS = 12;
const DEFAULT_GUARD_TICKS = 60;
const CLEAR_GRACE_TICKS = 8;
const RETRIGGER_COOLDOWN_TICKS = 30;

const SHIELD_THREAT_TYPES = new Set([
  "minecraft:skeleton",
  "minecraft:stray",
  "minecraft:bogged",
  "minecraft:pillager",
  "minecraft:creeper"
]);

const cooldownUntilByBot = new Map();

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

function hasOffhandShield(bot) {
  try {
    const equippable = bot.getComponent("minecraft:equippable");
    const offhand = equippable?.getEquipment(EquipmentSlot.Offhand);
    return offhand?.typeId === SHIELD_ID;
  } catch {
    return false;
  }
}

function isCreeperIgnited(entity) {
  if (entity?.typeId !== "minecraft:creeper") return false;
  try {
    return Boolean(
      entity.hasComponent?.("minecraft:is_ignited") ||
        entity.getComponent?.("minecraft:is_ignited")
    );
  } catch {
    return false;
  }
}

function findShieldThreat(ctx, radius = THREAT_RADIUS) {
  if (!isEntityValid(ctx?.bot)) return null;
  const botPos = ctx.bot.location;

  let best = null;
  let bestDist = Infinity;
  let bestUrgent = false;

  const consider = (entity) => {
    if (!isEntityAlive(entity)) return;
    if (!SHIELD_THREAT_TYPES.has(entity.typeId)) return;
    if (entity.id && ctx.bot.id && entity.id === ctx.bot.id) return;
    try {
      if (entity.dimension && ctx.dimension && entity.dimension.id !== ctx.dimension.id) return;
      const d = dist(botPos, entity.location);
      if (d > radius) return;
      const urgent = isCreeperIgnited(entity);
      if (
        !best ||
        (urgent && !bestUrgent) ||
        (urgent === bestUrgent && d < bestDist)
      ) {
        best = entity;
        bestDist = d;
        bestUrgent = urgent;
      }
    } catch {}
  };

  if (ctx.sensors?.nearestHostile) {
    consider(ctx.sensors.nearestHostile);
  }

  try {
    const nearby = ctx.dimension?.getEntities?.({
      location: botPos,
      maxDistance: radius
    });
    if (nearby) {
      for (const entity of nearby) {
        consider(entity);
      }
    }
  } catch {}

  return best;
}

function setSneakingSafe(bot, value) {
  try {
    bot.isSneaking = value;
  } catch {}
}

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

function recordCooldown(ctx, ticks = RETRIGGER_COOLDOWN_TICKS) {
  const botKey = ctx?.id ?? ctx?.bot?.id ?? "default";
  if (cooldownUntilByBot.size > 64) cooldownUntilByBot.clear();
  cooldownUntilByBot.set(botKey, (ctx?.tick ?? 0) + ticks);
}

export default defineSkill({
  id: "shieldGuard",
  category: "combat",
  priority: SkillPriority.COMBAT,
  interruptible: true,
  isReflex: false,
  description: "Raises offhand shield by sneaking toward nearby skeletons, pillagers, or creepers within 10 blocks.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx?.bot)) return false;
    if (!hasOffhandShield(ctx.bot)) return false;

    const params = args ?? ctx.args ?? {};
    if (!params.force) {
      const botKey = ctx.id ?? ctx.bot.id ?? "default";
      const readyTick = cooldownUntilByBot.get(botKey) ?? -1;
      if (ctx.tick < readyTick) return false;
    }

    return findShieldThreat(ctx, THREAT_RADIUS) !== null;
  },

  start(ctx, args) {
    const params = args ?? ctx.args ?? {};
    const state = ctx.skillState;

    state.startTick = ctx.tick;
    state.maxDuration = Math.max(
      10,
      Number(params.durationTicks ?? params.cooldownTicks ?? DEFAULT_GUARD_TICKS)
    );
    state.threat = findShieldThreat(ctx, THREAT_RADIUS);
    state.clearSinceTick = null;

    stopMoving(ctx);
    setSprintingSafe(ctx.bot, false);

    if (state.threat && hasOffhandShield(ctx.bot)) {
      lookAtEntity(ctx, state.threat);
      setSneakingSafe(ctx.bot, true);
    }
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const bot = ctx.bot;
    const state = ctx.skillState;

    if (!hasOffhandShield(bot)) {
      setSneakingSafe(bot, false);
      return SkillResult.failed("no_offhand_shield");
    }

    if (ctx.tick - state.startTick >= state.maxDuration) {
      setSneakingSafe(bot, false);
      recordCooldown(ctx);
      return SkillResult.success("guard_cooldown_ended");
    }

    // Re-check for closest threat inside 10 blocks, or hold tracked threat up to 12 blocks
    let activeThreat = findShieldThreat(ctx, THREAT_RADIUS);
    if (!activeThreat && isEntityAlive(state.threat)) {
      try {
        if (dist(bot.location, state.threat.location) <= CLEAR_RADIUS) {
          activeThreat = state.threat;
        }
      } catch {}
    }

    if (!activeThreat) {
      if (state.clearSinceTick === null) {
        state.clearSinceTick = ctx.tick;
      }
      if (ctx.tick - state.clearSinceTick >= CLEAR_GRACE_TICKS) {
        setSneakingSafe(bot, false);
        recordCooldown(ctx, Math.floor(RETRIGGER_COOLDOWN_TICKS / 2));
        return SkillResult.success("threat_cleared");
      }
      setSneakingSafe(bot, true);
      return SkillResult.running();
    }

    state.threat = activeThreat;
    state.clearSinceTick = null;

    stopMoving(ctx);
    setSprintingSafe(bot, false);
    lookAtEntity(ctx, activeThreat);
    setSneakingSafe(bot, true);

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) {
      setSneakingSafe(ctx.bot, false);
    }
  }
});

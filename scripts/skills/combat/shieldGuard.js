import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  EquipmentSlot,
  dist,
  hasLineOfSight,
  isEntityAlive,
  isEntityValid,
  lookAtEntity,
  stopMoving
} from "../../core/primitives.js";

const SHIELD_ID = "minecraft:shield";
const THREAT_RADIUS = 10;
const CLEAR_RADIUS = 12;
const DEFAULT_GUARD_TICKS = 60;
const CLEAR_GRACE_TICKS = 8;
const RETRIGGER_COOLDOWN_TICKS = 30;
const LOS_MAX_CHECKS = 20;
const MAX_LOS_READS_PER_TICK = 24;

const SHIELD_THREAT_TYPES = new Set([
  "minecraft:skeleton",
  "minecraft:stray",
  "minecraft:bogged",
  "minecraft:pillager",
  "minecraft:creeper"
]);

const cooldownUntilByBot = new Map();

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

function findShieldThreat(ctx, radius = THREAT_RADIUS, trackedThreat = null) {
  if (!isEntityValid(ctx?.bot)) return null;
  const botPos = ctx.bot.location;
  const eyePos = { x: botPos.x, y: botPos.y + 1.62, z: botPos.z };

  const candidates = [];
  const seen = new Set();

  const consider = (entity, maxDist, trackedOnly = false) => {
    if (!isEntityAlive(entity)) return;
    if (!SHIELD_THREAT_TYPES.has(entity.typeId)) return;
    if (entity.id && ctx.bot.id && entity.id === ctx.bot.id) return;

    const key = entity.id ?? entity;
    if (seen.has(key)) return;

    try {
      if (entity.dimension && ctx.dimension && entity.dimension.id !== ctx.dimension.id) return;
      const pos = entity.location;
      const d = dist(botPos, pos);
      if (d > maxDist) return;

      seen.add(key);
      candidates.push({
        entity,
        pos,
        dist: d,
        urgent: isCreeperIgnited(entity),
        trackedOnly: trackedOnly && d > radius
      });
    } catch {}
  };

  if (ctx.sensors?.nearestHostile) {
    consider(ctx.sensors.nearestHostile, radius);
  }

  try {
    const nearby = ctx.dimension?.getEntities?.({
      location: botPos,
      maxDistance: radius
    });
    if (nearby) {
      for (const entity of nearby) {
        consider(entity, radius);
      }
    }
  } catch {}

  if (trackedThreat) {
    consider(trackedThreat, CLEAR_RADIUS, true);
  }

  if (candidates.length === 0) return null;

  // Prioritize ignited creepers, then in-radius threats before hysteresis-tracked threats, then nearest
  candidates.sort((a, b) => {
    if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
    if (a.trackedOnly !== b.trackedOnly) return a.trackedOnly ? 1 : -1;
    return a.dist - b.dist;
  });

  // Verify LOS only on highest-priority candidate(s) within strict <= 24 reads/tick cap
  let worstCaseReads = 0;
  for (const cand of candidates) {
    const rayDist = dist(eyePos, {
      x: cand.pos.x,
      y: cand.pos.y + 0.9,
      z: cand.pos.z
    });
    const needed = rayDist < 0.8 ? 0 : Math.min(LOS_MAX_CHECKS, Math.max(1, Math.ceil(rayDist * 2)));
    if (worstCaseReads + needed > MAX_LOS_READS_PER_TICK) {
      break;
    }
    worstCaseReads += needed;

    if (hasLineOfSight(ctx, cand.entity, LOS_MAX_CHECKS)) {
      return cand.entity;
    }
  }

  return null;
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

    // Re-check for closest visible threat inside 10 blocks (or tracked threat up to 12 blocks with LOS)
    const activeThreat = findShieldThreat(ctx, THREAT_RADIUS, state.threat);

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

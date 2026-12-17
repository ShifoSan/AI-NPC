import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import {
  dist,
  getBlockSafe,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopMoving
} from "../core/primitives.js";

const LOW_HP_RATIO = 0.3;
const THREAT_TRIGGER_DIST = 12;
const FLEE_DISTANCE = 18;
const SAFE_DISTANCE = 16;
const MAX_BLOCK_CHECKS_PER_TICK = 24;
const NAV_REFRESH_TICKS = 15;
const MAX_FLEE_TICKS = 160;

// 7 angles * up to 3 block reads each = max 21 block checks (<= 24)
const FAN_ANGLES_RAD = [0, 0.52, -0.52, 1.05, -1.05, 1.57, -1.57];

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

function isLava(block) {
  if (!block) return false;
  const id = block.typeId ?? "";
  return id === "minecraft:lava" || id === "minecraft:flowing_lava";
}

function findThreat(ctx) {
  if (!isEntityValid(ctx?.bot)) return null;
  const botPos = ctx.bot.location;
  const candidates = [ctx.sensors?.nearestHostile, ctx.sensors?.lastAttacker];

  let nearest = null;
  let nearestDist = Infinity;

  for (const entity of candidates) {
    if (!isEntityAlive(entity)) continue;
    if (entity.id && ctx.bot.id && entity.id === ctx.bot.id) continue;
    try {
      if (entity.dimension && ctx.dimension && entity.dimension.id !== ctx.dimension.id) continue;
      const d = dist(botPos, entity.location);
      if (d <= THREAT_TRIGGER_DIST && d < nearestDist) {
        nearest = entity;
        nearestDist = d;
      }
    } catch {}
  }

  return nearest ? { entity: nearest, distance: nearestDist } : null;
}

function pickFleePoint(ctx, threatPos) {
  const botPos = ctx.bot.location;
  let baseX = botPos.x - threatPos.x;
  let baseZ = botPos.z - threatPos.z;
  const len = Math.hypot(baseX, baseZ);

  if (len < 0.001) {
    baseX = 1;
    baseZ = 0;
  } else {
    baseX /= len;
    baseZ /= len;
  }

  const baseAngle = Math.atan2(baseZ, baseX);
  let checks = 0;

  for (const offset of FAN_ANGLES_RAD) {
    if (checks + 3 > MAX_BLOCK_CHECKS_PER_TICK) break;

    const angle = baseAngle + offset;
    const targetX = threatPos.x + Math.cos(angle) * FLEE_DISTANCE;
    const targetZ = threatPos.z + Math.sin(angle) * FLEE_DISTANCE;
    const y = Math.floor(botPos.y);

    const ground = getBlockSafe(ctx.dimension, { x: targetX, y: y - 1, z: targetZ });
    checks++;
    const feet = getBlockSafe(ctx.dimension, { x: targetX, y, z: targetZ });
    checks++;
    const head = getBlockSafe(ctx.dimension, { x: targetX, y: y + 1, z: targetZ });
    checks++;

    if (!ground || !feet || !head) continue;
    if (isLava(ground) || isLava(feet) || isLava(head)) continue;
    if (ground.isSolid && !feet.isSolid && !head.isSolid) {
      ctx.budget?.consumeScan?.(checks);
      return { x: targetX, y: botPos.y, z: targetZ };
    }
  }

  ctx.budget?.consumeScan?.(checks);
  return {
    x: threatPos.x + baseX * FLEE_DISTANCE,
    y: botPos.y,
    z: threatPos.z + baseZ * FLEE_DISTANCE
  };
}

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

export default defineSkill({
  id: "emergencyFlee",
  category: "reflex",
  priority: SkillPriority.REFLEX_CRITICAL,
  interruptible: true,
  isReflex: true,
  description: "Sprints to a point 18 blocks away from nearby hostiles when HP <= 30%.",

  canRun(ctx) {
    if (!isEntityValid(ctx?.bot)) return false;
    const sensors = ctx.sensors;
    if (!sensors || !(sensors.maxHp > 0)) return false;
    if (sensors.hp > sensors.maxHp * LOW_HP_RATIO) return false;
    return findThreat(ctx) !== null;
  },

  start(ctx) {
    const state = ctx.skillState;
    const threatInfo = findThreat(ctx);
    state.threat = threatInfo?.entity ?? null;
    state.startTick = ctx.tick;
    state.lastNavTick = ctx.tick;
    state.lastProgressTick = ctx.tick;
    state.lastPos = { ...ctx.bot.location };

    if (!state.threat) {
      state.targetPos = null;
      return;
    }

    state.targetPos = pickFleePoint(ctx, state.threat.location);
    setSprintingSafe(ctx.bot, true);
    lookAtPos(ctx, state.targetPos);
    const nav = navigateTo(ctx, state.targetPos, 1.3);
    if (!nav) {
      moveDirectTo(ctx, state.targetPos, 1.3);
    }
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    const bot = ctx.bot;
    const botPos = bot.location;

    if (ctx.tick - state.startTick > MAX_FLEE_TICKS) {
      return findThreat(ctx)
        ? SkillResult.failed("flee_timeout")
        : SkillResult.success("escaped_threat");
    }

    const activeThreat = findThreat(ctx);
    if (activeThreat) {
      state.threat = activeThreat.entity;
    } else if (!isEntityAlive(state.threat)) {
      return SkillResult.success("threat_gone");
    } else {
      try {
        if (dist(botPos, state.threat.location) >= SAFE_DISTANCE) {
          return SkillResult.success("escaped_threat");
        }
      } catch {
        return SkillResult.success("threat_unloaded");
      }
    }

    if (!state.targetPos) {
      if (!isEntityAlive(state.threat)) return SkillResult.success("threat_gone");
      state.targetPos = pickFleePoint(ctx, state.threat.location);
    }

    if (dist(botPos, state.targetPos) <= 2.5) {
      if (activeThreat) {
        state.targetPos = pickFleePoint(ctx, activeThreat.entity.location);
        state.lastNavTick = -999;
      } else {
        return SkillResult.success("reached_safe_point");
      }
    }

    setSprintingSafe(bot, true);

    if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      lookAtPos(ctx, state.targetPos);
      const nav = navigateTo(ctx, state.targetPos, 1.3);
      if (!nav) {
        moveDirectTo(ctx, state.targetPos, 1.3);
      }
      state.lastNavTick = ctx.tick;
    }

    // Hop over small terrain lips while sprinting away
    if (ctx.tick - state.lastProgressTick >= 10) {
      if (dist(botPos, state.lastPos) < 0.3) {
        try {
          bot.jump();
        } catch {}
      }
      state.lastPos = { ...botPos };
      state.lastProgressTick = ctx.tick;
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

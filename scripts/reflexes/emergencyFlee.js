import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import {
  dist,
  findSurfaceY,
  isEntityAlive,
  isEntityValid,
  lookAtPos,
  navigateTo,
  stopMoving
} from "../core/primitives.js";

const LOW_HP_RATIO = 0.3;
const THREAT_TRIGGER_DIST = 12;
const FLEE_DISTANCE = 18;
const SAFE_DISTANCE = 16;
const FLEE_SPEED = 1.0;
const NAV_REFRESH_TICKS = 15;
const MAX_FLEE_TICKS = 160;
const MAX_CHECKS_BEFORE_SURFACE_CALL = 18;

const FAN_ANGLES_RAD = [0, 0.52, -0.52, 1.05, -1.05, 1.57, -1.57];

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
  const approxY = Math.floor(botPos.y);
  let checks = 0;

  for (const offset of FAN_ANGLES_RAD) {
    // findSurfaceY(..., 2) uses at most 7 cached block reads -> checks < 18 guarantees <= 24 total
    if (checks >= MAX_CHECKS_BEFORE_SURFACE_CALL) break;

    const angle = baseAngle + offset;
    const targetX = threatPos.x + Math.cos(angle) * FLEE_DISTANCE;
    const targetZ = threatPos.z + Math.sin(angle) * FLEE_DISTANCE;

    const res = findSurfaceY(ctx.dimension, targetX, approxY, targetZ, 2);
    checks += res.checks;

    if (res.y !== null) {
      if (checks > 0) ctx.budget?.consumeScan?.(checks);
      return { x: targetX, y: res.y, z: targetZ };
    }
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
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
  description: "Sprints to a terrain-safe point 18 blocks away from nearby hostiles when HP <= 30%.",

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
    navigateTo(ctx, state.targetPos, FLEE_SPEED);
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
      navigateTo(ctx, state.targetPos, FLEE_SPEED);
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

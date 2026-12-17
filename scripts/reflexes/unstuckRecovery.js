import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import {
  breakBlockAt,
  dist,
  floorPos,
  getBlockSafe,
  lookAtPos,
  moveDirectTo,
  stopBreaking,
  stopMoving
} from "../core/primitives.js";

const TRACK_WINDOW_TICKS = 40;
const STUCK_DIST_THRESHOLD = 0.4;
const COOLDOWN_TICKS = 50;
const MAX_SAMPLE_GAP_TICKS = 15;
const STRAFE_DURATION_TICKS = 14;
const BREAK_TIMEOUT_TICKS = 35;
const STRAFE_SPEED = 1.0;

const STATIONARY_SKILLS = new Set([
  "idle",
  "wait",
  "chat",
  "sleep",
  "craft",
  "autoEat",
  "autoEquip",
  "unstuckRecovery"
]);

const HOLDING_MODES = new Set(["idle", "hold"]);
const STATIONARY_PHASES = new Set(["scan", "trace", "smelt", "craft", "sleeping"]);

const DIRT_BLOCKS = new Set([
  "minecraft:dirt",
  "minecraft:grass_block",
  "minecraft:coarse_dirt",
  "minecraft:rooted_dirt",
  "minecraft:podzol",
  "minecraft:mycelium",
  "minecraft:mud"
]);

const trackerByBot = new Map();

function clampSpeed(speed, fallback = STRAFE_SPEED) {
  const val = Number.isFinite(speed) ? speed : fallback;
  return Math.min(1.0, Math.max(0.05, val));
}

function isBotValid(bot) {
  if (!bot) return false;
  try {
    if (typeof bot.isValid === "function") return bot.isValid();
    if (typeof bot.isValid === "boolean") return bot.isValid;
    return Boolean(bot.location);
  } catch {
    return false;
  }
}

function getTracker(botKey) {
  let tracker = trackerByBot.get(botKey);
  if (!tracker) {
    if (trackerByBot.size > 64) trackerByBot.clear();
    tracker = {
      samples: [],
      lastTick: -999,
      lastRecoveryTick: -999,
      lastMovedTick: -999,
      strafeSign: 1
    };
    trackerByBot.set(botKey, tracker);
  }
  return tracker;
}

function isOtherSkillMoving(ctx, tracker) {
  const mode = ctx.skillState?.mode;
  if (typeof mode === "string" && HOLDING_MODES.has(mode)) return false;

  const phase = ctx.skillState?.phase;
  if (typeof phase === "string" && STATIONARY_PHASES.has(phase)) return false;

  if (typeof ctx.isMoving === "boolean") return ctx.isMoving;

  if (ctx.activeSkill) {
    const activeId = typeof ctx.activeSkill === "string" ? ctx.activeSkill : ctx.activeSkill.id;
    if (activeId && STATIONARY_SKILLS.has(activeId)) return false;
    if (ctx.activeSkill.isReflex) return false;
    return true;
  }

  // Fallback heuristics when scheduler does not attach activeSkill/isMoving
  try {
    if (ctx.bot.isSprinting) return true;
    const vel = ctx.bot.getVelocity?.();
    if (vel && Math.hypot(vel.x, vel.z) > 0.002) return true;
  } catch {}

  const st = ctx.skillState;
  if (st && (st.targetPos || st.destination || st.goal || st.moving || st.navTarget)) {
    return true;
  }

  return ctx.tick - tracker.lastMovedTick <= 80;
}

function isBreakableObstruction(block) {
  if (!block || block.isAir) return false;
  const id = block.typeId ?? "";
  return id.includes("leaves") || DIRT_BLOCKS.has(id);
}

function findHeadObstruction(ctx) {
  const pos = ctx.bot.location;
  let dir = { x: 1, z: 0 };
  try {
    const view = ctx.bot.getViewDirection();
    const len = Math.hypot(view.x, view.z);
    if (len > 0.001) {
      dir = { x: view.x / len, z: view.z / len };
    }
  } catch {}

  // Check up to 2 head-height blocks ahead (strictly <= 24 block checks)
  const headY = Math.floor(pos.y) + 1;
  const candidates = [
    floorPos({ x: pos.x + dir.x * 0.9, y: headY, z: pos.z + dir.z * 0.9 }),
    floorPos({ x: pos.x + dir.x * 1.4, y: headY, z: pos.z + dir.z * 1.4 })
  ];

  const seen = new Set();
  for (const blockPos of candidates) {
    const key = `${blockPos.x},${blockPos.y},${blockPos.z}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const block = getBlockSafe(ctx.dimension, blockPos);
    if (isBreakableObstruction(block)) {
      return blockPos;
    }
  }

  return null;
}

function computeStrafeTarget(bot, strafeSign) {
  const pos = bot.location;
  let vx = 1;
  let vz = 0;
  try {
    const view = bot.getViewDirection();
    const len = Math.hypot(view.x, view.z);
    if (len > 0.001) {
      vx = view.x / len;
      vz = view.z / len;
    }
  } catch {}

  // Sideways vector perpendicular to view direction, plus slight forward push
  const sx = -vz * strafeSign;
  const sz = vx * strafeSign;
  return {
    x: pos.x + sx * 2.2 + vx * 0.8,
    y: pos.y,
    z: pos.z + sz * 2.2 + vz * 0.8
  };
}

export default defineSkill({
  id: "unstuckRecovery",
  category: "reflex",
  priority: SkillPriority.REFLEX_NORMAL,
  interruptible: true,
  isReflex: true,
  description: "Detects movement stalls over 40 ticks and recovers via jump, strafe, or clearing head-height leaf/dirt.",

  canRun(ctx) {
    if (!isBotValid(ctx?.bot)) return false;

    const botKey = ctx.id ?? ctx.bot.id ?? "default";
    const tracker = getTracker(botKey);
    const pos = ctx.bot.location;

    if (ctx.tick < tracker.lastTick || ctx.tick - tracker.lastTick > MAX_SAMPLE_GAP_TICKS) {
      tracker.samples = [];
    }

    const prevSample = tracker.samples[tracker.samples.length - 1];
    if (prevSample && dist(prevSample.pos, pos) >= 0.15) {
      tracker.lastMovedTick = ctx.tick;
    }

    tracker.lastTick = ctx.tick;

    if (ctx.tick - tracker.lastRecoveryTick < COOLDOWN_TICKS) {
      return false;
    }

    if (!isOtherSkillMoving(ctx, tracker)) {
      tracker.samples = [];
      return false;
    }

    tracker.samples.push({ tick: ctx.tick, pos: { x: pos.x, y: pos.y, z: pos.z } });

    while (
      tracker.samples.length > 2 &&
      ctx.tick - tracker.samples[1].tick >= TRACK_WINDOW_TICKS
    ) {
      tracker.samples.shift();
    }

    const oldest = tracker.samples[0];
    if (!oldest || ctx.tick - oldest.tick < TRACK_WINDOW_TICKS) {
      return false;
    }

    return dist(oldest.pos, pos) < STUCK_DIST_THRESHOLD;
  },

  start(ctx) {
    const botKey = ctx.id ?? ctx.bot.id ?? "default";
    const tracker = getTracker(botKey);
    const state = ctx.skillState;

    state.startTick = ctx.tick;
    state.startPos = { ...ctx.bot.location };
    state.obstructionPos = findHeadObstruction(ctx);
    state.strafeTarget = null;
    state.mode = state.obstructionPos ? "break" : "strafe";

    if (state.mode === "break") {
      stopMoving(ctx);
      lookAtPos(ctx, {
        x: state.obstructionPos.x + 0.5,
        y: state.obstructionPos.y + 0.5,
        z: state.obstructionPos.z + 0.5
      });
      breakBlockAt(ctx, state.obstructionPos);
    } else {
      tracker.strafeSign = -tracker.strafeSign;
      state.strafeTarget = computeStrafeTarget(ctx.bot, tracker.strafeSign);
      try {
        ctx.bot.jump();
      } catch {}
      moveDirectTo(ctx, state.strafeTarget, clampSpeed(STRAFE_SPEED));
    }
  },

  tick(ctx) {
    if (!isBotValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    const elapsed = ctx.tick - state.startTick;

    if (state.mode === "break") {
      const block = getBlockSafe(ctx.dimension, state.obstructionPos);
      if (!block || block.isAir) {
        stopBreaking(ctx);
        return SkillResult.success("cleared_obstruction");
      }

      if (elapsed >= BREAK_TIMEOUT_TICKS) {
        stopBreaking(ctx);
        // Fall back to jump + strafe if block failed to break
        const botKey = ctx.id ?? ctx.bot.id ?? "default";
        const tracker = getTracker(botKey);
        tracker.strafeSign = -tracker.strafeSign;
        state.mode = "strafe";
        state.startTick = ctx.tick;
        state.strafeTarget = computeStrafeTarget(ctx.bot, tracker.strafeSign);
        try {
          ctx.bot.jump();
        } catch {}
        moveDirectTo(ctx, state.strafeTarget, clampSpeed(STRAFE_SPEED));
        return SkillResult.running();
      }

      return SkillResult.running();
    }

    if (elapsed === 6) {
      try {
        ctx.bot.jump();
      } catch {}
    }

    if (state.strafeTarget) {
      moveDirectTo(ctx, state.strafeTarget, clampSpeed(STRAFE_SPEED));
    }

    if (dist(ctx.bot.location, state.startPos) >= STUCK_DIST_THRESHOLD) {
      return SkillResult.success("unstuck_moved");
    }

    if (elapsed >= STRAFE_DURATION_TICKS) {
      return SkillResult.failed("still_stuck");
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) {
      stopBreaking(ctx);
      stopMoving(ctx);
    }
    const botKey = ctx?.id ?? ctx?.bot?.id ?? "default";
    const tracker = trackerByBot.get(botKey);
    if (tracker) {
      tracker.samples = [];
      tracker.lastRecoveryTick = ctx?.tick ?? tracker.lastTick;
    }
  }
});

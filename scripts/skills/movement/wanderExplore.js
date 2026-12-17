import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  floorPos,
  getBlockSafe,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const MIN_DIST = 12;
const MAX_DIST = 28;
const ARRIVE_RANGE = 2.5;
const MAX_BLOCK_CHECKS_PER_TICK = 24;
const MAX_CANDIDATES = 24;
const MAX_RETRIES = 2;
const NAV_REFRESH_TICKS = 20;
const PROGRESS_WINDOW_TICKS = 35;
const WALK_TIMEOUT_TICKS = 260;

const HAZARD_IDS = new Set([
  "minecraft:lava",
  "minecraft:flowing_lava",
  "minecraft:water",
  "minecraft:flowing_water",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:magma",
  "minecraft:cactus",
  "minecraft:sweet_berry_bush",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:powder_snow",
  "minecraft:wither_rose"
]);

const CARDINALS = [
  { dx: 1, dz: 0 },
  { dx: -1, dz: 0 },
  { dx: 0, dz: 1 },
  { dx: 0, dz: -1 }
];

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

function isHazardBlock(block) {
  if (!block) return true;
  if (block.isLiquid) return true;
  return HAZARD_IDS.has(block.typeId);
}

function isDryPassable(block) {
  if (!block) return false;
  if (isHazardBlock(block)) return false;
  return Boolean(block.isAir || (!block.isSolid && !block.isLiquid));
}

function isSafeGround(block) {
  if (!block) return false;
  if (isHazardBlock(block)) return false;
  if (!block.isSolid) return false;
  const id = block.typeId ?? "";
  if (id.includes("leaves")) return false;
  return true;
}

function pickRandomCandidate(origin) {
  const angle = Math.random() * Math.PI * 2;
  const radius = MIN_DIST + Math.random() * (MAX_DIST - MIN_DIST);
  return {
    x: Math.floor(origin.x + Math.cos(angle) * radius),
    y: Math.floor(origin.y),
    z: Math.floor(origin.z + Math.sin(angle) * radius)
  };
}

/**
 * Evaluates one candidate column for a dry, solid surface with no adjacent water/lava/cliff.
 * Strictly capped to <= 24 block reads per tick and respects ctx.budget.
 */
function inspectColumn(ctx, col) {
  let checks = 0;

  const read = (x, y, z) => {
    if (checks >= MAX_BLOCK_CHECKS_PER_TICK) return { deferred: true, block: null };
    if (ctx.budget?.canScan?.() === false) return { deferred: true, block: null };
    const block = getBlockSafe(ctx.dimension, { x, y, z });
    checks++;
    ctx.budget?.consumeScan?.(1);
    return { deferred: false, block };
  };

  // Sample vertical strip [baseY - 5 .. baseY + 5] (11 reads)
  const minY = col.y - 5;
  const maxY = col.y + 5;
  const strip = new Map();

  for (let y = maxY; y >= minY; y--) {
    const r = read(col.x, y, col.z);
    if (r.deferred) return { deferred: true, pos: null };
    strip.set(y, r.block);
  }

  // Pick surface closest to bot's current elevation
  let surfaceY = null;
  let bestDelta = Infinity;

  for (let y = minY; y <= maxY - 2; y++) {
    const ground = strip.get(y);
    const feet = strip.get(y + 1);
    const head = strip.get(y + 2);
    if (isSafeGround(ground) && isDryPassable(feet) && isDryPassable(head)) {
      const delta = Math.abs(y - (col.y - 1));
      if (delta < bestDelta) {
        bestDelta = delta;
        surfaceY = y;
      }
    }
  }

  if (surfaceY === null) return { deferred: false, pos: null };

  // Check 4 cardinal neighbors for water/lava/fire and >= 3-block cliff drops (max 12 reads)
  for (const { dx, dz } of CARDINALS) {
    const nx = col.x + dx;
    const nz = col.z + dz;

    const r0 = read(nx, surfaceY, nz);
    if (r0.deferred) return { deferred: true, pos: null };
    if (!r0.block || isHazardBlock(r0.block)) return { deferred: false, pos: null };

    if (!r0.block.isSolid) {
      const r1 = read(nx, surfaceY - 1, nz);
      if (r1.deferred) return { deferred: true, pos: null };
      if (!r1.block || isHazardBlock(r1.block)) return { deferred: false, pos: null };

      if (!r1.block.isSolid) {
        const r2 = read(nx, surfaceY - 2, nz);
        if (r2.deferred) return { deferred: true, pos: null };
        if (!r2.block || isHazardBlock(r2.block) || !r2.block.isSolid) {
          return { deferred: false, pos: null };
        }
      }
    }
  }

  return {
    deferred: false,
    pos: { x: col.x + 0.5, y: surfaceY + 1, z: col.z + 0.5 }
  };
}

export default defineSkill({
  id: "wanderExplore",
  category: "movement",
  priority: SkillPriority.IDLE,
  interruptible: true,
  isReflex: false,
  description: "Finds a safe dry surface block 12-28 blocks away (avoiding water, lava, and cliffs) and walks there.",

  canRun(ctx) {
    return isBotValid(ctx?.bot);
  },

  start(ctx) {
    const state = ctx.skillState;
    state.phase = "scan";
    state.origin = isBotValid(ctx?.bot) ? floorPos(ctx.bot.location) : null;
    state.candidate = null;
    state.attempts = 0;
    state.retries = 0;
    state.targetPos = null;
    state.walkStartTick = ctx.tick;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    state.lastPos = null;
    state.stallCount = 0;
  },

  tick(ctx) {
    if (!isBotValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    const bot = ctx.bot;
    const botPos = bot.location;

    if (state.phase === "scan") {
      if (!state.origin) state.origin = floorPos(botPos);

      if (state.attempts >= MAX_CANDIDATES) {
        return SkillResult.failed("no_safe_spot");
      }

      if (!state.candidate) {
        state.candidate = pickRandomCandidate(state.origin);
      }

      const result = inspectColumn(ctx, state.candidate);
      if (result.deferred) {
        return SkillResult.running();
      }

      state.attempts++;
      state.candidate = null;

      if (result.pos) {
        state.targetPos = result.pos;
        state.phase = "walk";
        state.walkStartTick = ctx.tick;
        state.lastNavTick = -999;
        state.lastProgressTick = ctx.tick;
        state.lastPos = { x: botPos.x, y: botPos.y, z: botPos.z };
        state.stallCount = 0;
      }

      return SkillResult.running();
    }

    // Walking phase
    const target = state.targetPos;
    if (!target) {
      state.phase = "scan";
      return SkillResult.running();
    }

    const d = dist(botPos, target);
    if (d <= ARRIVE_RANGE) {
      stopMoving(ctx);
      return SkillResult.success("explored_area");
    }

    const retryOrFail = () => {
      stopMoving(ctx);
      if (state.retries < MAX_RETRIES && state.attempts < MAX_CANDIDATES) {
        state.retries++;
        state.targetPos = null;
        state.phase = "scan";
        return SkillResult.running();
      }
      return SkillResult.failed("path_blocked");
    };

    if (ctx.tick - state.walkStartTick >= WALK_TIMEOUT_TICKS) {
      return retryOrFail();
    }

    if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      lookAtPos(ctx, target);
      const nav = navigateTo(ctx, target, 0.95);
      if (!nav) {
        moveDirectTo(ctx, target, 0.95);
      }
      state.lastNavTick = ctx.tick;
    }

    if (ctx.tick - state.lastProgressTick >= PROGRESS_WINDOW_TICKS) {
      const moved = state.lastPos ? dist(botPos, state.lastPos) : 1;
      if (moved < 0.4) {
        state.stallCount++;
        try {
          bot.jump();
        } catch {}
        if (state.stallCount >= 2) {
          return retryOrFail();
        }
      } else {
        state.stallCount = 0;
      }
      state.lastPos = { x: botPos.x, y: botPos.y, z: botPos.z };
      state.lastProgressTick = ctx.tick;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) stopMoving(ctx);
  }
});

import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  floorPos,
  getBlockSafe,
  lookAtPos,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const DEFAULT_MIN_DIST = 12;
const DEFAULT_MAX_DIST = 28;
const ARRIVE_RANGE = 2.5;
const MAX_CANDIDATES = 24;
const MAX_BLOCK_CHECKS = 24;
const SCAN_UP = 5;
const SCAN_DOWN = 5;
const NAV_REFRESH_TICKS = 25;
const STALL_CHECK_TICKS = 25;
const MAX_STALL_COUNT = 3;
const WALK_TIMEOUT_TICKS = 320;

const CARDINAL_OFFSETS = Object.freeze([
  { dx: 1, dz: 0 },
  { dx: -1, dz: 0 },
  { dx: 0, dz: 1 },
  { dx: 0, dz: -1 }
]);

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

function getArgs(ctx, args) {
  return args ?? ctx?.args ?? {};
}

function isHazardous(block) {
  if (!block) return true;
  const id = block.typeId ?? "";
  return Boolean(block.isLiquid || HAZARD_IDS.has(id));
}

function isDryPassable(block) {
  if (!block) return false;
  if (isHazardous(block)) return false;
  return Boolean(block.isAir || !block.isSolid);
}

function isSafeGround(block) {
  if (!block) return false;
  if (isHazardous(block)) return false;
  return Boolean(block.isSolid);
}

function buildCandidates(origin, minDist, maxDist) {
  const candidates = [];
  const baseAngle = Math.random() * Math.PI * 2;
  for (let i = 0; i < MAX_CANDIDATES; i++) {
    const sector = (i / MAX_CANDIDATES) * Math.PI * 2;
    const jitter = (Math.random() - 0.5) * 0.25;
    const angle = baseAngle + sector + jitter;
    const radius = minDist + Math.random() * (maxDist - minDist);
    candidates.push({
      x: Math.floor(origin.x + Math.cos(angle) * radius),
      z: Math.floor(origin.z + Math.sin(angle) * radius)
    });
  }
  return candidates;
}

function resetEval(state) {
  state.evalStage = "column";
  state.evalY = state.baseY + SCAN_UP;
  state.airStreak = 0;
  state.groundY = null;
  state.neighborIndex = 0;
  state.neighborDepth = 0;
}

function advanceCandidate(state) {
  state.candidateIndex++;
  resetEval(state);
}

function stepCandidateScan(ctx, state) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) return null;

  let checks = 0;
  let foundTarget = null;

  while (checks < MAX_BLOCK_CHECKS && state.candidateIndex < state.candidates.length) {
    const col = state.candidates[state.candidateIndex];

    if (state.evalStage === "column") {
      if (state.evalY < state.baseY - SCAN_DOWN) {
        advanceCandidate(state);
        continue;
      }

      const block = getBlockSafe(ctx.dimension, { x: col.x, y: state.evalY, z: col.z });
      checks++;

      if (!block) {
        advanceCandidate(state);
        continue;
      }

      if (isDryPassable(block)) {
        state.airStreak++;
        state.evalY--;
      } else if (isSafeGround(block) && state.airStreak >= 2) {
        state.groundY = state.evalY;
        state.evalStage = "neighbors";
        state.neighborIndex = 0;
        state.neighborDepth = 0;
      } else {
        // Liquid, hazard, or solid ceiling without enough headroom
        state.airStreak = 0;
        state.evalY--;
      }
      continue;
    }

    // Verify 4 cardinal neighbors: no adjacent lava/water/hazard and no 3+ block cliff drop
    if (state.evalStage === "neighbors") {
      if (state.neighborIndex >= CARDINAL_OFFSETS.length) {
        foundTarget = {
          x: col.x + 0.5,
          y: state.groundY + 1,
          z: col.z + 0.5
        };
        advanceCandidate(state);
        break;
      }

      const off = CARDINAL_OFFSETS[state.neighborIndex];
      const nx = col.x + off.dx;
      const nz = col.z + off.dz;
      const gy = state.groundY;

      if (state.neighborDepth === 0) {
        // Check head/feet level at neighbor for lava/water
        const side = getBlockSafe(ctx.dimension, { x: nx, y: gy + 1, z: nz });
        checks++;
        if (!side || isHazardous(side)) {
          advanceCandidate(state);
          continue;
        }
        state.neighborDepth = 1;
      } else if (state.neighborDepth === 1) {
        const level = getBlockSafe(ctx.dimension, { x: nx, y: gy, z: nz });
        checks++;
        if (!level || isHazardous(level)) {
          advanceCandidate(state);
          continue;
        }
        if (level.isSolid) {
          state.neighborIndex++;
          state.neighborDepth = 0;
        } else {
          state.neighborDepth = 2;
        }
      } else if (state.neighborDepth === 2) {
        const drop1 = getBlockSafe(ctx.dimension, { x: nx, y: gy - 1, z: nz });
        checks++;
        if (!drop1 || isHazardous(drop1)) {
          advanceCandidate(state);
          continue;
        }
        if (drop1.isSolid) {
          state.neighborIndex++;
          state.neighborDepth = 0;
        } else {
          state.neighborDepth = 3;
        }
      } else {
        const drop2 = getBlockSafe(ctx.dimension, { x: nx, y: gy - 2, z: nz });
        checks++;
        if (!drop2 || isHazardous(drop2) || !drop2.isSolid) {
          // Drop >= 3 blocks (cliff) or hazardous floor
          advanceCandidate(state);
          continue;
        }
        state.neighborIndex++;
        state.neighborDepth = 0;
      }
    }
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return foundTarget;
}

export default defineSkill({
  id: "wanderExplore",
  category: "movement",
  priority: SkillPriority.IDLE,
  interruptible: true,
  isReflex: false,
  description: "Picks a safe dry surface block 12-28 blocks away (avoiding lava, water, and cliffs) and walks there.",

  canRun(ctx) {
    return isBotValid(ctx?.bot);
  },

  start(ctx, args) {
    const eff = getArgs(ctx, args);
    const state = ctx.skillState;
    const minDist = Number.isFinite(eff.minDist) && eff.minDist > 0 ? eff.minDist : DEFAULT_MIN_DIST;
    const maxDist =
      Number.isFinite(eff.maxDist) && eff.maxDist >= minDist ? eff.maxDist : DEFAULT_MAX_DIST;

    const origin = isBotValid(ctx?.bot) ? floorPos(ctx.bot.location) : { x: 0, y: 64, z: 0 };
    state.baseY = origin.y;
    state.candidates = buildCandidates(origin, minDist, maxDist);
    state.candidateIndex = 0;
    resetEval(state);

    state.phase = "scan";
    state.targetPos = null;
    state.walkStartTick = ctx.tick;
    state.lastNavTick = ctx.tick;
    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = isBotValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    state.stallCount = 0;
    state.repicks = 0;
  },

  tick(ctx) {
    if (!isBotValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;

    if (state.phase === "scan") {
      const target = stepCandidateScan(ctx, state);
      if (target) {
        lookAtPos(ctx, target);
        const nav = navigateTo(ctx, target, 1.0);
        const blocked =
          !nav || (nav.isFullPath === false && (!Array.isArray(nav.path) || nav.path.length === 0));

        if (!blocked) {
          state.targetPos = target;
          state.phase = "walk";
          state.walkStartTick = ctx.tick;
          state.lastNavTick = ctx.tick;
          state.lastProgressTick = ctx.tick;
          state.lastProgressPos = { ...ctx.bot.location };
          state.stallCount = 0;
          return SkillResult.running();
        }
      }

      if (state.candidateIndex >= state.candidates.length) {
        return SkillResult.failed("no_safe_spot");
      }
      return SkillResult.running();
    }

    // Phase: walk to chosen safe surface block
    let botPos;
    try {
      botPos = ctx.bot.location;
    } catch {
      return SkillResult.failed("bot_invalid");
    }

    if (dist(botPos, state.targetPos) <= ARRIVE_RANGE) {
      stopMoving(ctx);
      return SkillResult.success("explored");
    }

    if (ctx.tick - state.walkStartTick >= WALK_TIMEOUT_TICKS) {
      stopMoving(ctx);
      return SkillResult.failed("path_blocked");
    }

    if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      navigateTo(ctx, state.targetPos, 1.0);
      state.lastNavTick = ctx.tick;
    }

    if (ctx.tick - state.lastProgressTick >= STALL_CHECK_TICKS) {
      const moved = state.lastProgressPos ? dist(botPos, state.lastProgressPos) : 0;
      if (moved >= 0.5) {
        state.stallCount = 0;
      } else {
        state.stallCount++;
        if (state.stallCount >= MAX_STALL_COUNT) {
          stopMoving(ctx);
          if (state.repicks < 1 && state.candidateIndex < state.candidates.length) {
            state.repicks++;
            state.targetPos = null;
            state.phase = "scan";
            return SkillResult.running();
          }
          return SkillResult.failed("path_blocked");
        }
        try {
          ctx.bot.jump();
        } catch {}
        navigateTo(ctx, state.targetPos, 1.0);
        state.lastNavTick = ctx.tick;
      }

      state.lastProgressPos = { x: botPos.x, y: botPos.y, z: botPos.z };
      state.lastProgressTick = ctx.tick;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) stopMoving(ctx);
  }
});

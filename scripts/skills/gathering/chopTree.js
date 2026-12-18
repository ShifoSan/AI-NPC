import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  breakBlockAt,
  clampSpeed,
  dist,
  equipBestTool,
  findAdjacentStandablePos,
  floorPos,
  getBlockSafe,
  isEntityValid,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopBreaking,
  stopMoving
} from "../../core/primitives.js";

const DEFAULT_COUNT = 12;
const SCAN_RADIUS = 24;
const MAX_BLOCK_CHECKS = 24;
const MAX_TRUNK_LOGS = 40;
const MAX_CHOP_HEIGHT_ABOVE_BASE = 5;
const REACH_DIST = 4.6;
const APPROACH_RANGE = 3.2;
const MOVE_SPEED = 1.0;
const BREAK_TIMEOUT_TICKS = 110;
const CHOP_APPROACH_TIMEOUT_TICKS = 60;
const SWEEP_RADIUS = 8;
const SWEEP_MAX_TICKS = 100;
const NAV_REFRESH_TICKS = 18;
const STALL_CHECK_TICKS = 25;

const LOG_IDS = new Set([
  "minecraft:oak_log",
  "minecraft:birch_log",
  "minecraft:spruce_log",
  "minecraft:jungle_log",
  "minecraft:acacia_log",
  "minecraft:dark_oak_log",
  "minecraft:log",
  "minecraft:log2"
]);

const HAZARD_IDS = new Set([
  "minecraft:lava",
  "minecraft:flowing_lava",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:magma"
]);

// Vertical passes check eye/trunk height first, then hills and valleys
const DY_PASSES = Object.freeze([1, 3, -1, 5, -3, 7, -5]);

// Expanding square rings (r = 1..24) so closest trees are discovered first
const RING_OFFSETS = (() => {
  const list = [];
  for (let r = 1; r <= SCAN_RADIUS; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        list.push({ dx, dz });
      }
    }
  }
  return list;
})();

// 6 cardinal + 8 diagonal-up offsets to trace straight and angled Acacia/Oak/Dark Oak trunks
const TREE_NEIGHBORS = Object.freeze([
  { dx: 0, dy: -1, dz: 0 },
  { dx: 0, dy: 1, dz: 0 },
  { dx: 1, dy: 0, dz: 0 },
  { dx: -1, dy: 0, dz: 0 },
  { dx: 0, dy: 0, dz: 1 },
  { dx: 0, dy: 0, dz: -1 },
  { dx: 1, dy: 1, dz: 0 },
  { dx: -1, dy: 1, dz: 0 },
  { dx: 0, dy: 1, dz: 1 },
  { dx: 0, dy: 1, dz: -1 },
  { dx: 1, dy: 1, dz: 1 },
  { dx: -1, dy: 1, dz: 1 },
  { dx: 1, dy: 1, dz: -1 },
  { dx: -1, dy: 1, dz: -1 }
]);

function posKey(p) {
  return `${p.x},${p.y},${p.z}`;
}

function isLogBlock(block) {
  return Boolean(block && LOG_IDS.has(block.typeId));
}

function getArgs(ctx, args) {
  return args ?? ctx?.args ?? {};
}

function getEyePos(botPos) {
  return { x: botPos.x, y: botPos.y + 1.62, z: botPos.z };
}

function blockCenter(p) {
  return { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 };
}

function fallbackApproachPos(trunkBase, botPos) {
  const dx = botPos.x - (trunkBase.x + 0.5);
  const dz = botPos.z - (trunkBase.z + 0.5);
  const len = Math.hypot(dx, dz);
  if (len > 0.001) {
    return {
      x: trunkBase.x + 0.5 + (dx / len) * 1.5,
      y: trunkBase.y,
      z: trunkBase.z + 0.5 + (dz / len) * 1.5
    };
  }
  return { x: trunkBase.x + 1.5, y: trunkBase.y, z: trunkBase.z + 0.5 };
}

function stepLogScan(ctx, state) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) return null;

  let checks = 0;
  let found = null;

  while (checks < MAX_BLOCK_CHECKS && state.scanPass < DY_PASSES.length) {
    if (state.scanRingIdx >= RING_OFFSETS.length) {
      state.scanPass++;
      state.scanRingIdx = 0;
      continue;
    }

    const off = RING_OFFSETS[state.scanRingIdx++];
    const p = {
      x: state.scanOrigin.x + off.dx,
      y: state.scanOrigin.y + DY_PASSES[state.scanPass],
      z: state.scanOrigin.z + off.dz
    };

    const key = posKey(p);
    if (state.visitedScanLogs.has(key)) continue;

    const block = getBlockSafe(ctx.dimension, p);
    checks++;

    if (isLogBlock(block)) {
      state.visitedScanLogs.add(key);
      if (!state.failedKeys.has(key)) {
        found = p;
        break;
      }
    }
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return found;
}

function stepTraceTrunk(ctx, state) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) return false;

  let checks = 0;

  while (
    checks < MAX_BLOCK_CHECKS &&
    state.traceQueue.length > 0 &&
    state.tracedLogs.length < MAX_TRUNK_LOGS
  ) {
    const curr = state.traceQueue.shift();
    for (const n of TREE_NEIGHBORS) {
      if (checks >= MAX_BLOCK_CHECKS || state.tracedLogs.length >= MAX_TRUNK_LOGS) {
        // Put back if we ran out of per-tick budget mid-node
        state.traceQueue.unshift(curr);
        break;
      }

      const np = { x: curr.x + n.dx, y: curr.y + n.dy, z: curr.z + n.dz };
      if (
        Math.abs(np.x - state.traceSeed.x) > 4 ||
        Math.abs(np.z - state.traceSeed.z) > 4 ||
        np.y < state.traceSeed.y - 5 ||
        np.y > state.traceSeed.y + 12
      ) {
        continue;
      }

      const key = posKey(np);
      if (state.traceSeen.has(key)) continue;
      state.traceSeen.add(key);

      const block = getBlockSafe(ctx.dimension, np);
      checks++;

      if (isLogBlock(block)) {
        state.visitedScanLogs.add(key);
        state.tracedLogs.push(np);
        state.traceQueue.push(np);
      }
    }
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return state.traceQueue.length === 0 || state.tracedLogs.length >= MAX_TRUNK_LOGS;
}

function pickSafeSweepDrop(ctx, state) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) return null;

  let items;
  try {
    items = ctx.dimension.getEntities({
      type: "minecraft:item",
      location: ctx.bot.location,
      maxDistance: SWEEP_RADIUS
    });
  } catch {
    return null;
  }

  if (!items || items.length === 0) return null;

  const botPos = ctx.bot.location;
  const candidates = [];
  for (const item of items) {
    if (!isEntityValid(item)) continue;
    if (state.skippedDrops.has(item.id)) continue;
    try {
      candidates.push({ item, d: dist(botPos, item.location) });
    } catch {}
  }

  candidates.sort((a, b) => a.d - b.d);

  let checks = 0;
  let picked = null;

  for (const c of candidates) {
    if (checks + 2 > MAX_BLOCK_CHECKS) break;
    let loc;
    try {
      loc = c.item.location;
    } catch {
      continue;
    }
    const atBlock = getBlockSafe(ctx.dimension, loc);
    const belowBlock = getBlockSafe(ctx.dimension, { x: loc.x, y: loc.y - 0.5, z: loc.z });
    checks += 2;

    if (
      (atBlock && HAZARD_IDS.has(atBlock.typeId)) ||
      (belowBlock && HAZARD_IDS.has(belowBlock.typeId))
    ) {
      state.skippedDrops.add(c.item.id);
      continue;
    }

    picked = c.item;
    break;
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return picked;
}

export default defineSkill({
  id: "chopTree",
  category: "gathering",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Incrementally scans for logs within 24 blocks, navigates to trunk, equips best axe, breaks logs bottom-to-top, and sweeps drops.",

  canRun(ctx) {
    return isEntityValid(ctx?.bot);
  },

  start(ctx, args) {
    const eff = getArgs(ctx, args);
    const state = ctx.skillState;

    state.targetCount =
      Number.isFinite(eff.count) && eff.count > 0 ? Math.floor(eff.count) : DEFAULT_COUNT;
    state.gathered = 0;
    state.phase = "scan";

    state.scanOrigin = isEntityValid(ctx?.bot)
      ? floorPos(ctx.bot.location)
      : { x: 0, y: 64, z: 0 };
    state.scanPass = 0;
    state.scanRingIdx = 0;
    state.visitedScanLogs = new Set();
    state.failedKeys = new Set();

    state.traceSeed = null;
    state.traceQueue = [];
    state.traceSeen = new Set();
    state.tracedLogs = [];
    state.trunkLogs = [];
    state.trunkBase = null;
    state.approachPos = null;

    state.breakingPos = null;
    state.breakStartTick = 0;
    state.chopApproachStartTick = null;

    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    state.stallCount = 0;

    state.sweepStartTick = 0;
    state.sweepDrop = null;
    state.sweepStandTicks = 0;
    state.skippedDrops = new Set();
  },

  resume(ctx) {
    const state = ctx.skillState;
    state.breakingPos = null;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    state.stallCount = 0;
    state.chopApproachStartTick = null;
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    let botPos;
    try {
      botPos = ctx.bot.location;
    } catch {
      return SkillResult.failed("bot_invalid");
    }

    // Phase 1: Incremental ring scan for logs
    if (state.phase === "scan") {
      const seed = stepLogScan(ctx, state);
      if (seed) {
        state.traceSeed = seed;
        state.traceQueue = [seed];
        state.traceSeen = new Set([posKey(seed)]);
        state.tracedLogs = [seed];
        state.phase = "trace";
        return SkillResult.running();
      }

      if (state.scanPass >= DY_PASSES.length) {
        if (state.gathered > 0) {
          return SkillResult.failed("no_more_trees");
        }
        return SkillResult.failed("no_trees_found");
      }
      return SkillResult.running();
    }

    // Phase 2: Trace connected trunk logs (<= 24 checks/tick) and sort bottom-to-top
    if (state.phase === "trace") {
      const done = stepTraceTrunk(ctx, state);
      if (!done) return SkillResult.running();

      const logs = state.tracedLogs;
      if (logs.length === 0) {
        state.phase = "scan";
        return SkillResult.running();
      }

      logs.sort((a, b) => {
        if (a.y !== b.y) return a.y - b.y;
        return dist(botPos, blockCenter(a)) - dist(botPos, blockCenter(b));
      });

      const base = logs[0];
      state.trunkBase = base;
      state.approachPos = null;
      state.trunkLogs = logs.filter((p) => p.y <= base.y + MAX_CHOP_HEIGHT_ABOVE_BASE);

      if (state.trunkLogs.length === 0) {
        state.failedKeys.add(posKey(base));
        state.phase = "scan";
        return SkillResult.running();
      }

      state.phase = "approach";
      state.lastNavTick = -999;
      state.lastProgressTick = ctx.tick;
      state.lastProgressPos = { ...botPos };
      state.stallCount = 0;
      return SkillResult.running();
    }

    // Phase 3: Navigate to adjacent standable air position next to trunk base
    if (state.phase === "approach") {
      const base = state.trunkBase;
      const horizDist = Math.hypot(botPos.x - (base.x + 0.5), botPos.z - (base.z + 0.5));
      const vertDist = Math.abs(botPos.y - base.y);

      if (horizDist <= APPROACH_RANGE && vertDist <= 3.5) {
        stopMoving(ctx);
        equipBestTool(ctx.bot, "axe");
        state.phase = "chop";
        state.breakingPos = null;
        state.chopApproachStartTick = null;
        return SkillResult.running();
      }

      if (!state.approachPos) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) {
          return SkillResult.running();
        }
        state.approachPos =
          findAdjacentStandablePos(ctx, base) ?? fallbackApproachPos(base, botPos);
      }

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        const navGoal = state.approachPos;
        const speed = clampSpeed(MOVE_SPEED);
        lookAtPos(ctx, navGoal);
        navigateTo(ctx, navGoal, speed);
        state.lastNavTick = ctx.tick;
      }

      if (ctx.tick - state.lastProgressTick >= STALL_CHECK_TICKS) {
        const moved = state.lastProgressPos ? dist(botPos, state.lastProgressPos) : 0;
        if (moved >= 0.4) {
          state.stallCount = 0;
        } else {
          state.stallCount++;
          if (state.stallCount >= 3) {
            stopMoving(ctx);
            for (const p of state.trunkLogs) state.failedKeys.add(posKey(p));
            state.trunkLogs = [];
            state.approachPos = null;
            state.phase = "scan";
            return SkillResult.running();
          }
          try {
            ctx.bot.jump();
          } catch {}
        }
        state.lastProgressPos = { ...botPos };
        state.lastProgressTick = ctx.tick;
      }

      return SkillResult.running();
    }

    // Phase 4: Chop trunk logs bottom-to-top
    if (state.phase === "chop") {
      if (state.gathered >= state.targetCount || state.trunkLogs.length === 0) {
        stopBreaking(ctx);
        stopMoving(ctx);
        state.breakingPos = null;
        state.chopApproachStartTick = null;
        state.phase = "sweep";
        state.sweepStartTick = ctx.tick;
        state.sweepDrop = null;
        state.sweepStandTicks = 0;
        return SkillResult.running();
      }

      const targetLog = state.trunkLogs[0];
      const block = getBlockSafe(ctx.dimension, targetLog);
      ctx.budget?.consumeScan?.(1);

      if (!isLogBlock(block)) {
        if (state.breakingPos && posKey(state.breakingPos) === posKey(targetLog)) {
          stopBreaking(ctx);
          state.gathered++;
          state.breakingPos = null;
        }
        state.chopApproachStartTick = null;
        state.trunkLogs.shift();
        return SkillResult.running();
      }

      const center = blockCenter(targetLog);
      const reach = dist(getEyePos(botPos), center);

      if (reach > REACH_DIST) {
        if (state.breakingPos) {
          stopBreaking(ctx);
          state.breakingPos = null;
        }
        // Skip log if vertically out of ground reach
        if (targetLog.y - botPos.y > MAX_CHOP_HEIGHT_ABOVE_BASE) {
          state.chopApproachStartTick = null;
          state.trunkLogs.shift();
          return SkillResult.running();
        }
        if (state.chopApproachStartTick === null || state.chopApproachStartTick === undefined) {
          state.chopApproachStartTick = ctx.tick;
        } else if (ctx.tick - state.chopApproachStartTick >= CHOP_APPROACH_TIMEOUT_TICKS) {
          stopMoving(ctx);
          state.failedKeys.add(posKey(targetLog));
          state.chopApproachStartTick = null;
          state.trunkLogs.shift();
          return SkillResult.running();
        }
        moveDirectTo(ctx, { x: center.x, y: botPos.y, z: center.z }, clampSpeed(MOVE_SPEED));
        return SkillResult.running();
      }

      state.chopApproachStartTick = null;
      stopMoving(ctx);
      lookAtPos(ctx, center);

      if (!state.breakingPos || posKey(state.breakingPos) !== posKey(targetLog)) {
        equipBestTool(ctx.bot, "axe");
        state.breakingPos = targetLog;
        state.breakStartTick = ctx.tick;
        breakBlockAt(ctx, targetLog);
      } else if (ctx.tick - state.breakStartTick >= BREAK_TIMEOUT_TICKS) {
        stopBreaking(ctx);
        state.breakingPos = null;
        state.failedKeys.add(posKey(targetLog));
        state.trunkLogs.shift();
      }

      return SkillResult.running();
    }

    // Phase 5: Sweep nearby item drops after tree or target count
    if (state.phase === "sweep") {
      const finishSweep = () => {
        stopMoving(ctx);
        if (state.gathered >= state.targetCount) {
          return SkillResult.success(`chopped ${state.gathered} logs`);
        }
        state.scanOrigin = floorPos(botPos);
        state.scanPass = 0;
        state.scanRingIdx = 0;
        state.phase = "scan";
        return SkillResult.running();
      };

      if (ctx.tick - state.sweepStartTick >= SWEEP_MAX_TICKS) {
        return finishSweep();
      }

      if (!isEntityValid(state.sweepDrop)) {
        state.sweepDrop = pickSafeSweepDrop(ctx, state);
        state.sweepStandTicks = 0;
        state.lastNavTick = -999;
      }

      if (!state.sweepDrop) {
        return finishSweep();
      }

      let dropPos;
      try {
        dropPos = state.sweepDrop.location;
      } catch {
        state.sweepDrop = null;
        return SkillResult.running();
      }

      const d = dist(botPos, dropPos);
      const speed = clampSpeed(MOVE_SPEED);
      if (d <= 1.25) {
        moveDirectTo(ctx, dropPos, speed);
        state.sweepStandTicks++;
        if (state.sweepStandTicks >= 20) {
          state.skippedDrops.add(state.sweepDrop.id);
          state.sweepDrop = null;
        }
      } else if (ctx.tick - state.lastNavTick >= 12) {
        navigateTo(ctx, dropPos, speed);
        state.lastNavTick = ctx.tick;
      }

      return SkillResult.running();
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) {
      stopBreaking(ctx);
      stopMoving(ctx);
    }
  }
});

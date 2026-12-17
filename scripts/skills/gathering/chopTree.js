import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  breakBlockAt,
  dist,
  distSq,
  equipBestTool,
  floorPos,
  getBlockSafe,
  getInventoryCounts,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopBreaking,
  stopMoving
} from "../../core/primitives.js";

const SCAN_RADIUS = 24;
const DEFAULT_COUNT = 12;
const MAX_BLOCK_CHECKS_PER_TICK = 24;
const MAX_TREE_LOGS = 40;
const BREAK_REACH = 4.5;
const BREAK_TIMEOUT_TICKS = 110;
const APPROACH_TIMEOUT_TICKS = 120;
const SWEEP_RADIUS = 8;
const SWEEP_DURATION_TICKS = 70;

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

// Scan trunk-level heights first across all rings, then wider heights
const SCAN_PASSES = [
  [1, 0, 2, -1],
  [3, -2, 4, -3, 5, -4, 6, -5, 7, -6]
];

// 6 cardinal + 8 diagonal/upper offsets to capture straight and acacia/dark_oak trunks
const TREE_NEIGHBORS = [
  { dx: 0, dy: 1, dz: 0 },
  { dx: 0, dy: -1, dz: 0 },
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
];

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

function posKey(p) {
  return `${p.x},${p.y},${p.z}`;
}

function countLogsInInventory(bot) {
  try {
    const { counts } = getInventoryCounts(bot);
    let total = 0;
    for (const [id, amount] of Object.entries(counts)) {
      if (LOG_IDS.has(id)) total += amount;
    }
    return total;
  } catch {
    return 0;
  }
}

function ringOffset(r, idx) {
  const sideLen = 2 * r;
  const side = Math.floor(idx / sideLen);
  const offset = idx % sideLen;
  if (side === 0) return { dx: -r + offset, dz: -r };
  if (side === 1) return { dx: r, dz: -r + offset };
  if (side === 2) return { dx: r - offset, dz: r };
  return { dx: -r, dz: r - offset };
}

function readBlockBudgeted(ctx, pos, tracker) {
  if (tracker.checks >= MAX_BLOCK_CHECKS_PER_TICK) return { ok: false, block: null };
  if (ctx.budget?.canScan?.() === false) return { ok: false, block: null };
  const block = getBlockSafe(ctx.dimension, pos);
  tracker.checks++;
  ctx.budget?.consumeScan?.(1);
  return { ok: true, block };
}

function isLogBlock(block) {
  return Boolean(block && LOG_IDS.has(block.typeId));
}

function isItemInHazard(ctx, itemPos, tracker) {
  const p = floorPos(itemPos);
  const r1 = readBlockBudgeted(ctx, p, tracker);
  if (!r1.ok) return { deferred: true, unsafe: false };
  if (r1.block && HAZARD_IDS.has(r1.block.typeId)) return { deferred: false, unsafe: true };

  const r2 = readBlockBudgeted(ctx, { x: p.x, y: p.y - 1, z: p.z }, tracker);
  if (!r2.ok) return { deferred: true, unsafe: false };
  if (r2.block && HAZARD_IDS.has(r2.block.typeId)) return { deferred: false, unsafe: true };

  return { deferred: false, unsafe: false };
}

function resetScan(ctx, state) {
  state.phase = "scan";
  state.scanOrigin = floorPos(ctx.bot.location);
  state.scanPass = 0;
  state.scanR = 1;
  state.scanPerimIdx = 0;
  state.scanYIdx = 0;
}

function beginTrace(state, seedPos) {
  state.phase = "trace";
  state.traceSeed = seedPos;
  state.traceQueue = [seedPos];
  state.traceVisited = new Set([posKey(seedPos)]);
  state.traceNeighborIdx = 0;
  state.treeLogs = [seedPos];
}

function beginSweep(ctx, state, centerPos) {
  stopBreaking(ctx);
  stopMoving(ctx);
  state.phase = "sweep";
  state.sweepCenter = centerPos ?? { ...ctx.bot.location };
  state.sweepStartTick = ctx.tick;
  state.sweepTarget = null;
  state.sweepSkipped = new Set();
  state.lastNavTick = -999;
}

export default defineSkill({
  id: "chopTree",
  category: "gathering",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Incrementally scans for tree logs within 24 blocks, equips best axe, chops bottom-to-top, and sweeps drops.",

  canRun(ctx) {
    return isEntityValid(ctx?.bot);
  },

  start(ctx, args = {}) {
    const opts = args ?? ctx?.args ?? {};
    const state = ctx.skillState;

    state.targetCount = Math.max(1, Number.isFinite(opts.count) ? Math.floor(opts.count) : DEFAULT_COUNT);
    state.initialLogs = isEntityValid(ctx?.bot) ? countLogsInInventory(ctx.bot) : 0;
    state.brokenCount = 0;
    state.unreachable = new Set();
    state.treeLogs = [];
    state.currentLog = null;
    state.breaking = false;
    state.breakStartTick = 0;
    state.approachStartTick = 0;
    state.lastNavTick = -999;

    if (isEntityValid(ctx?.bot)) {
      resetScan(ctx, state);
    }
  },

  tick(ctx, args = {}) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.phase) {
      const opts = args ?? ctx?.args ?? {};
      state.targetCount = Math.max(1, Number.isFinite(opts.count) ? Math.floor(opts.count) : DEFAULT_COUNT);
      state.initialLogs = countLogsInInventory(ctx.bot);
      state.brokenCount = 0;
      state.unreachable = new Set();
      resetScan(ctx, state);
    }

    const bot = ctx.bot;
    const botPos = bot.location;
    const tracker = { checks: 0 };

    // 1. Incremental ring scan (<= 24 blocks/tick, respecting ctx.budget)
    if (state.phase === "scan") {
      while (state.scanPass < SCAN_PASSES.length) {
        const yList = SCAN_PASSES[state.scanPass];

        while (state.scanR <= SCAN_RADIUS) {
          const perimTotal = 8 * state.scanR;

          while (state.scanPerimIdx < perimTotal) {
            const { dx, dz } = ringOffset(state.scanR, state.scanPerimIdx);

            while (state.scanYIdx < yList.length) {
              const dy = yList[state.scanYIdx];
              const pos = {
                x: state.scanOrigin.x + dx,
                y: state.scanOrigin.y + dy,
                z: state.scanOrigin.z + dz
              };

              if (state.unreachable.has(posKey(pos))) {
                state.scanYIdx++;
                continue;
              }

              const r = readBlockBudgeted(ctx, pos, tracker);
              if (!r.ok) return SkillResult.running();

              state.scanYIdx++;
              if (isLogBlock(r.block)) {
                beginTrace(state, pos);
                return SkillResult.running();
              }
            }

            state.scanYIdx = 0;
            state.scanPerimIdx++;
          }

          state.scanPerimIdx = 0;
          state.scanR++;
        }

        state.scanR = 1;
        state.scanPass++;
      }

      // Scan exhausted
      const gained = Math.max(0, countLogsInInventory(bot) - state.initialLogs);
      if (gained > 0 || state.brokenCount > 0) {
        return SkillResult.success(`chopped ${Math.max(gained, state.brokenCount)} logs`);
      }
      return SkillResult.failed("no_trees_found");
    }

    // 2. Incremental BFS to collect connected trunk logs (<= 24 blocks/tick)
    if (state.phase === "trace") {
      while (state.traceQueue.length > 0 && state.treeLogs.length < MAX_TREE_LOGS) {
        const current = state.traceQueue[0];

        while (state.traceNeighborIdx < TREE_NEIGHBORS.length) {
          const off = TREE_NEIGHBORS[state.traceNeighborIdx];
          const next = {
            x: current.x + off.dx,
            y: current.y + off.dy,
            z: current.z + off.dz
          };
          const key = posKey(next);

          if (
            state.traceVisited.has(key) ||
            Math.abs(next.x - state.traceSeed.x) > 4 ||
            Math.abs(next.z - state.traceSeed.z) > 4 ||
            next.y < state.traceSeed.y - 4 ||
            next.y > state.traceSeed.y + 12
          ) {
            state.traceNeighborIdx++;
            continue;
          }

          const r = readBlockBudgeted(ctx, next, tracker);
          if (!r.ok) return SkillResult.running();

          state.traceVisited.add(key);
          state.traceNeighborIdx++;

          if (isLogBlock(r.block)) {
            state.treeLogs.push(next);
            state.traceQueue.push(next);
            if (state.treeLogs.length >= MAX_TREE_LOGS) break;
          }
        }

        if (state.traceNeighborIdx >= TREE_NEIGHBORS.length) {
          state.traceQueue.shift();
          state.traceNeighborIdx = 0;
        }
      }

      // Sort bottom-to-top, nearest horizontally on ties
      state.treeLogs.sort((a, b) => a.y - b.y || distSq(a, botPos) - distSq(b, botPos));
      state.trunkCenter = {
        x: state.treeLogs[0].x + 0.5,
        y: state.treeLogs[0].y,
        z: state.treeLogs[0].z + 0.5
      };

      equipBestTool(bot, "axe");
      state.phase = "approach";
      state.approachStartTick = ctx.tick;
      state.lastNavTick = -999;
      return SkillResult.running();
    }

    // 3. Navigate near trunk
    if (state.phase === "approach") {
      const baseLog = state.treeLogs[0];
      if (!baseLog) {
        resetScan(ctx, state);
        return SkillResult.running();
      }

      const targetCenter = { x: baseLog.x + 0.5, y: baseLog.y + 0.5, z: baseLog.z + 0.5 };
      const horizDist = Math.hypot(botPos.x - targetCenter.x, botPos.z - targetCenter.z);

      if (horizDist <= 3.0 && Math.abs(botPos.y - baseLog.y) <= 3.5) {
        stopMoving(ctx);
        equipBestTool(bot, "axe");
        state.phase = "chop";
        state.currentLog = null;
        state.breaking = false;
        return SkillResult.running();
      }

      if (ctx.tick - state.approachStartTick >= APPROACH_TIMEOUT_TICKS) {
        stopMoving(ctx);
        for (const log of state.treeLogs) state.unreachable.add(posKey(log));
        state.treeLogs = [];
        resetScan(ctx, state);
        return SkillResult.running();
      }

      if (ctx.tick - state.lastNavTick >= 15) {
        const navGoal = { x: baseLog.x + 0.5, y: baseLog.y, z: baseLog.z + 0.5 };
        lookAtPos(ctx, targetCenter);
        const nav = navigateTo(ctx, navGoal, 1.05);
        if (!nav) {
          moveDirectTo(ctx, navGoal, 1.05);
        }
        state.lastNavTick = ctx.tick;
      }

      return SkillResult.running();
    }

    // 4. Break logs bottom-to-top
    if (state.phase === "chop") {
      const gained = Math.max(0, countLogsInInventory(bot) - state.initialLogs);
      if (gained >= state.targetCount || state.brokenCount >= state.targetCount) {
        beginSweep(ctx, state, state.trunkCenter);
        return SkillResult.running();
      }

      if (!state.currentLog) {
        if (state.treeLogs.length === 0) {
          beginSweep(ctx, state, state.trunkCenter);
          return SkillResult.running();
        }
        state.currentLog = state.treeLogs.shift();
        state.breaking = false;
        state.breakStartTick = ctx.tick;
        state.lastNavTick = -999;
      }

      const logPos = state.currentLog;
      const r = readBlockBudgeted(ctx, logPos, tracker);
      if (!r.ok) return SkillResult.running();

      if (!isLogBlock(r.block)) {
        if (state.breaking) {
          stopBreaking(ctx);
          state.brokenCount++;
        }
        state.currentLog = null;
        state.breaking = false;
        return SkillResult.running();
      }

      const logCenter = { x: logPos.x + 0.5, y: logPos.y + 0.5, z: logPos.z + 0.5 };
      const eyePos = { x: botPos.x, y: botPos.y + 1.62, z: botPos.z };
      const reachDist = dist(eyePos, logCenter);

      // Skip upper canopy logs too high to reach from ground
      if (logPos.y - botPos.y > 4.6) {
        stopBreaking(ctx);
        state.currentLog = null;
        state.breaking = false;
        return SkillResult.running();
      }

      if (reachDist > BREAK_REACH) {
        if (state.breaking) {
          stopBreaking(ctx);
          state.breaking = false;
        }
        if (ctx.tick - state.breakStartTick >= 60) {
          state.unreachable.add(posKey(logPos));
          state.currentLog = null;
          return SkillResult.running();
        }
        if (ctx.tick - state.lastNavTick >= 12) {
          const goal = { x: logPos.x + 0.5, y: botPos.y, z: logPos.z + 0.5 };
          const nav = navigateTo(ctx, goal, 1.0);
          if (!nav) moveDirectTo(ctx, goal, 1.0);
          state.lastNavTick = ctx.tick;
        }
        return SkillResult.running();
      }

      stopMoving(ctx);
      lookAtPos(ctx, logCenter);

      if (!state.breaking) {
        equipBestTool(bot, "axe");
        const started = breakBlockAt(ctx, logPos);
        if (started === false) {
          state.currentLog = null;
          return SkillResult.running();
        }
        state.breaking = true;
        state.breakStartTick = ctx.tick;
        return SkillResult.running();
      }

      if (ctx.tick - state.breakStartTick >= BREAK_TIMEOUT_TICKS) {
        stopBreaking(ctx);
        state.unreachable.add(posKey(logPos));
        state.currentLog = null;
        state.breaking = false;
      }

      return SkillResult.running();
    }

    // 5. Sweep nearby drops before finishing or scanning next tree
    if (state.phase === "sweep") {
      const doneSweeping = () => {
        stopMoving(ctx);
        const gained = Math.max(0, countLogsInInventory(bot) - state.initialLogs);
        if (gained >= state.targetCount || state.brokenCount >= state.targetCount) {
          return SkillResult.success(`gathered ${Math.max(gained, state.brokenCount)} logs`);
        }
        resetScan(ctx, state);
        return SkillResult.running();
      };

      if (ctx.tick - state.sweepStartTick >= SWEEP_DURATION_TICKS) {
        return doneSweeping();
      }

      if (state.sweepTarget && !isEntityValid(state.sweepTarget)) {
        state.sweepTarget = null;
      }

      if (!state.sweepTarget) {
        let items = [];
        try {
          items = ctx.dimension?.getEntities?.({
            location: state.sweepCenter ?? botPos,
            maxDistance: SWEEP_RADIUS,
            type: "minecraft:item"
          }) ?? [];
        } catch {
          items = [];
        }

        const candidates = items
          .filter((e) => isEntityValid(e) && !state.sweepSkipped.has(e.id))
          .sort((a, b) => distSq(botPos, a.location) - distSq(botPos, b.location));

        for (const item of candidates) {
          const check = isItemInHazard(ctx, item.location, tracker);
          if (check.deferred) return SkillResult.running();
          if (check.unsafe) {
            state.sweepSkipped.add(item.id);
            continue;
          }
          state.sweepTarget = item;
          state.sweepTargetStart = ctx.tick;
          state.lastNavTick = -999;
          break;
        }

        if (!state.sweepTarget) {
          return doneSweeping();
        }
      }

      const itemPos = state.sweepTarget.location;
      if (ctx.tick - state.sweepTargetStart >= 35) {
        state.sweepSkipped.add(state.sweepTarget.id);
        state.sweepTarget = null;
        return SkillResult.running();
      }

      if (ctx.tick - state.lastNavTick >= 8) {
        lookAtPos(ctx, itemPos);
        if (dist(botPos, itemPos) <= 3.0) {
          moveDirectTo(ctx, itemPos, 1.05);
        } else {
          const nav = navigateTo(ctx, itemPos, 1.05);
          if (!nav) moveDirectTo(ctx, itemPos, 1.05);
        }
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

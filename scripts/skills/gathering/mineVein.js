import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  breakBlockAt,
  dist,
  distSq,
  equipBestTool,
  floorPos,
  getBlockSafe,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopBreaking,
  stopMoving
} from "../../core/primitives.js";

const SCAN_RADIUS = 20;
const DEFAULT_COUNT = 16;
const MAX_BLOCK_CHECKS_PER_TICK = 24;
const BREAK_REACH = 4.2;
const BREAK_TIMEOUT_TICKS = 140;
const APPROACH_TIMEOUT_TICKS = 110;
const SWEEP_RADIUS = 6;
const SWEEP_DURATION_TICKS = 45;

const RESOURCE_CONFIG = Object.freeze({
  stone: {
    blocks: new Set([
      "minecraft:stone",
      "minecraft:cobblestone",
      "minecraft:deepslate",
      "minecraft:cobbled_deepslate"
    ]),
    tool: "pickaxe",
    minTier: 1
  },
  coal: {
    blocks: new Set(["minecraft:coal_ore", "minecraft:deepslate_coal_ore"]),
    tool: "pickaxe",
    minTier: 1
  },
  iron: {
    blocks: new Set(["minecraft:iron_ore", "minecraft:deepslate_iron_ore"]),
    tool: "pickaxe",
    minTier: 2
  },
  copper: {
    blocks: new Set(["minecraft:copper_ore", "minecraft:deepslate_copper_ore"]),
    tool: "pickaxe",
    minTier: 2
  },
  sand: {
    blocks: new Set(["minecraft:sand", "minecraft:red_sand"]),
    tool: "shovel",
    minTier: 0
  },
  dirt: {
    blocks: new Set([
      "minecraft:dirt",
      "minecraft:grass_block",
      "minecraft:coarse_dirt",
      "minecraft:rooted_dirt"
    ]),
    tool: "shovel",
    minTier: 0
  }
});

const TIER_RANK = Object.freeze({
  netherite: 5,
  diamond: 4,
  iron: 3,
  stone: 2,
  golden: 1,
  wooden: 1
});

const LAVA_IDS = new Set(["minecraft:lava", "minecraft:flowing_lava"]);
const ITEM_HAZARD_IDS = new Set([
  "minecraft:lava",
  "minecraft:flowing_lava",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:magma"
]);

const CARDINALS_3D = [
  { dx: 1, dy: 0, dz: 0 },
  { dx: -1, dy: 0, dz: 0 },
  { dx: 0, dy: 1, dz: 0 },
  { dx: 0, dy: -1, dz: 0 },
  { dx: 0, dy: 0, dz: 1 },
  { dx: 0, dy: 0, dz: -1 }
];

const SCAN_PASSES = [
  [0, 1, -1, 2, -2],
  [3, -3, 4, -4, 5, -5, 6, -6]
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

function normalizeResource(raw) {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  return RESOURCE_CONFIG[key] ? key : null;
}

function getToolTierRank(toolId) {
  if (!toolId) return 0;
  for (const [tier, rank] of Object.entries(TIER_RANK)) {
    if (toolId.startsWith(`minecraft:${tier}_`)) return rank;
  }
  return 0;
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

function isLavaAdjacent(ctx, pos, tracker) {
  // Reserve 6 reads for all face neighbors so result is atomic within budget
  if (tracker.checks + 6 > MAX_BLOCK_CHECKS_PER_TICK) {
    return { deferred: true, unsafe: false };
  }
  for (const off of CARDINALS_3D) {
    const r = readBlockBudgeted(
      ctx,
      { x: pos.x + off.dx, y: pos.y + off.dy, z: pos.z + off.dz },
      tracker
    );
    if (!r.ok) return { deferred: true, unsafe: false };
    if (!r.block || LAVA_IDS.has(r.block.typeId)) {
      return { deferred: false, unsafe: true };
    }
  }
  return { deferred: false, unsafe: false };
}

function isItemInHazard(ctx, itemPos, tracker) {
  const p = floorPos(itemPos);
  const r1 = readBlockBudgeted(ctx, p, tracker);
  if (!r1.ok) return { deferred: true, unsafe: false };
  if (r1.block && ITEM_HAZARD_IDS.has(r1.block.typeId)) return { deferred: false, unsafe: true };

  const r2 = readBlockBudgeted(ctx, { x: p.x, y: p.y - 1, z: p.z }, tracker);
  if (!r2.ok) return { deferred: true, unsafe: false };
  if (r2.block && ITEM_HAZARD_IDS.has(r2.block.typeId)) return { deferred: false, unsafe: true };

  return { deferred: false, unsafe: false };
}

function initScan(ctx, state) {
  state.phase = "scan";
  state.scanOrigin = floorPos(ctx.bot.location);
  state.scanPass = 0;
  state.scanR = 1;
  state.scanPerimIdx = 0;
  state.scanYIdx = 0;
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
  id: "mineVein",
  category: "gathering",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Scans within 20 blocks for stone/coal/iron/copper/sand/dirt, equips best pickaxe/shovel, and mines safely avoiding lava.",

  canRun(ctx, args = {}) {
    if (!isEntityValid(ctx?.bot)) return false;
    const opts = args ?? ctx?.args ?? {};
    return normalizeResource(opts.resource) !== null;
  },

  start(ctx, args = {}) {
    const opts = args ?? ctx?.args ?? {};
    const state = ctx.skillState;

    state.resource = normalizeResource(opts.resource);
    state.targetCount = Math.max(1, Number.isFinite(opts.count) ? Math.floor(opts.count) : DEFAULT_COUNT);
    state.minedCount = 0;
    state.skipped = new Set();
    state.veinQueue = [];
    state.queuedKeys = new Set();
    state.currentPos = null;
    state.breaking = false;
    state.lavaVerified = false;
    state.expandPos = null;
    state.expandIdx = 0;
    state.lastMinedPos = null;
    state.lastNavTick = -999;

    if (isEntityValid(ctx?.bot) && state.resource) {
      initScan(ctx, state);
    }
  },

  tick(ctx, args = {}) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.resource) {
      const opts = args ?? ctx?.args ?? {};
      state.resource = normalizeResource(opts.resource);
      if (!state.resource) return SkillResult.failed("invalid_resource");
      state.targetCount = Math.max(1, Number.isFinite(opts.count) ? Math.floor(opts.count) : DEFAULT_COUNT);
      state.minedCount = 0;
      state.skipped = new Set();
      state.veinQueue = [];
      state.queuedKeys = new Set();
      initScan(ctx, state);
    }

    const config = RESOURCE_CONFIG[state.resource];
    const bot = ctx.bot;
    const botPos = bot.location;
    const tracker = { checks: 0 };

    // Verify tool requirement before mining
    const equippedId = equipBestTool(bot, config.tool);
    if (getToolTierRank(equippedId) < config.minTier) {
      stopBreaking(ctx);
      stopMoving(ctx);
      return SkillResult.failed("insufficient_tool");
    }

    // 1. Expand adjacent vein blocks after breaking a block
    if (state.expandPos) {
      while (state.expandIdx < CARDINALS_3D.length) {
        const off = CARDINALS_3D[state.expandIdx];
        const next = {
          x: state.expandPos.x + off.dx,
          y: state.expandPos.y + off.dy,
          z: state.expandPos.z + off.dz
        };
        const key = posKey(next);

        if (state.skipped.has(key) || state.queuedKeys.has(key)) {
          state.expandIdx++;
          continue;
        }

        const r = readBlockBudgeted(ctx, next, tracker);
        if (!r.ok) return SkillResult.running();

        state.expandIdx++;
        if (r.block && config.blocks.has(r.block.typeId)) {
          state.veinQueue.push(next);
          state.queuedKeys.add(key);
        }
      }
      state.expandPos = null;
      state.expandIdx = 0;
    }

    // 2. Incremental scan within 20 blocks (<= 24 blocks/tick, respecting ctx.budget)
    if (state.phase === "scan") {
      if (state.veinQueue.length > 0) {
        state.phase = "mine";
        return SkillResult.running();
      }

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
              const key = posKey(pos);

              if (state.skipped.has(key) || state.queuedKeys.has(key)) {
                state.scanYIdx++;
                continue;
              }

              const r = readBlockBudgeted(ctx, pos, tracker);
              if (!r.ok) return SkillResult.running();

              state.scanYIdx++;
              if (r.block && config.blocks.has(r.block.typeId)) {
                state.veinQueue.push(pos);
                state.queuedKeys.add(key);
                state.phase = "mine";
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

      if (state.minedCount > 0) {
        beginSweep(ctx, state, state.lastMinedPos);
        return SkillResult.running();
      }
      return SkillResult.failed("resource_not_found");
    }

    // 3. Approach & mine queued vein blocks safely
    if (state.phase === "mine") {
      if (state.minedCount >= state.targetCount) {
        beginSweep(ctx, state, state.lastMinedPos);
        return SkillResult.running();
      }

      if (!state.currentPos) {
        if (state.veinQueue.length === 0) {
          state.phase = "scan";
          return SkillResult.running();
        }
        state.veinQueue.sort((a, b) => distSq(a, botPos) - distSq(b, botPos));
        state.currentPos = state.veinQueue.shift();
        state.breaking = false;
        state.lavaVerified = false;
        state.stepStartTick = ctx.tick;
        state.lastNavTick = -999;
      }

      const target = state.currentPos;
      const key = posKey(target);

      const r = readBlockBudgeted(ctx, target, tracker);
      if (!r.ok) return SkillResult.running();

      if (!r.block || !config.blocks.has(r.block.typeId)) {
        if (state.breaking) {
          stopBreaking(ctx);
          state.minedCount++;
          state.lastMinedPos = { x: target.x + 0.5, y: target.y + 0.5, z: target.z + 0.5 };
          state.expandPos = target;
          state.expandIdx = 0;
        }
        state.currentPos = null;
        state.breaking = false;
        return SkillResult.running();
      }

      // Skip any block adjacent to lava
      if (!state.lavaVerified) {
        const lavaCheck = isLavaAdjacent(ctx, target, tracker);
        if (lavaCheck.deferred) return SkillResult.running();
        if (lavaCheck.unsafe) {
          stopBreaking(ctx);
          state.skipped.add(key);
          state.currentPos = null;
          state.breaking = false;
          return SkillResult.running();
        }
        state.lavaVerified = true;
      }

      const center = { x: target.x + 0.5, y: target.y + 0.5, z: target.z + 0.5 };
      const eyePos = { x: botPos.x, y: botPos.y + 1.62, z: botPos.z };
      const reachDist = dist(eyePos, center);

      if (reachDist > BREAK_REACH) {
        if (state.breaking) {
          stopBreaking(ctx);
          state.breaking = false;
        }

        if (ctx.tick - state.stepStartTick >= APPROACH_TIMEOUT_TICKS) {
          stopMoving(ctx);
          state.skipped.add(key);
          state.currentPos = null;
          return SkillResult.running();
        }

        if (ctx.tick - state.lastNavTick >= 14) {
          const navPos = { x: target.x + 0.5, y: target.y, z: target.z + 0.5 };
          lookAtPos(ctx, center);
          const nav = navigateTo(ctx, navPos, 1.0);
          if (!nav) moveDirectTo(ctx, navPos, 1.0);
          state.lastNavTick = ctx.tick;
        }
        return SkillResult.running();
      }

      stopMoving(ctx);
      lookAtPos(ctx, center);

      if (!state.breaking) {
        const started = breakBlockAt(ctx, target);
        if (started === false) {
          state.skipped.add(key);
          state.currentPos = null;
          return SkillResult.running();
        }
        state.breaking = true;
        state.stepStartTick = ctx.tick;
        return SkillResult.running();
      }

      if (ctx.tick - state.stepStartTick >= BREAK_TIMEOUT_TICKS) {
        stopBreaking(ctx);
        state.skipped.add(key);
        state.currentPos = null;
        state.breaking = false;
      }

      return SkillResult.running();
    }

    // 4. Sweep nearby mined drops before returning success
    if (state.phase === "sweep") {
      if (ctx.tick - state.sweepStartTick >= SWEEP_DURATION_TICKS) {
        stopMoving(ctx);
        return SkillResult.success(`mined ${state.minedCount} ${state.resource}`);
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
          stopMoving(ctx);
          return SkillResult.success(`mined ${state.minedCount} ${state.resource}`);
        }
      }

      const itemPos = state.sweepTarget.location;
      if (ctx.tick - state.sweepTargetStart >= 25) {
        state.sweepSkipped.add(state.sweepTarget.id);
        state.sweepTarget = null;
        return SkillResult.running();
      }

      if (ctx.tick - state.lastNavTick >= 8) {
        lookAtPos(ctx, itemPos);
        if (dist(botPos, itemPos) <= 3.0) {
          moveDirectTo(ctx, itemPos, 1.0);
        } else {
          const nav = navigateTo(ctx, itemPos, 1.0);
          if (!nav) moveDirectTo(ctx, itemPos, 1.0);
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

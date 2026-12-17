import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  breakBlockAt,
  dist,
  equipBestTool,
  floorPos,
  getBlockSafe,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopBreaking,
  stopMoving
} from "../../core/primitives.js";

const DEFAULT_COUNT = 16;
const SCAN_RADIUS = 20;
const MAX_BLOCK_CHECKS = 24;
const REACH_DIST = 4.6;
const APPROACH_RANGE = 3.5;
const BREAK_TIMEOUT_TICKS = 140;
const NAV_REFRESH_TICKS = 18;
const STALL_CHECK_TICKS = 25;

const RESOURCES = Object.freeze({
  stone: {
    blocks: new Set([
      "minecraft:stone",
      "minecraft:cobblestone",
      "minecraft:deepslate",
      "minecraft:cobbled_deepslate"
    ]),
    tool: "pickaxe",
    requireTool: true,
    minTier: 0
  },
  coal: {
    blocks: new Set(["minecraft:coal_ore", "minecraft:deepslate_coal_ore"]),
    tool: "pickaxe",
    requireTool: true,
    minTier: 0
  },
  iron: {
    blocks: new Set(["minecraft:iron_ore", "minecraft:deepslate_iron_ore"]),
    tool: "pickaxe",
    requireTool: true,
    minTier: 1
  },
  copper: {
    blocks: new Set(["minecraft:copper_ore", "minecraft:deepslate_copper_ore"]),
    tool: "pickaxe",
    requireTool: true,
    minTier: 1
  },
  sand: {
    blocks: new Set(["minecraft:sand", "minecraft:red_sand"]),
    tool: "shovel",
    requireTool: false,
    minTier: 0
  },
  dirt: {
    blocks: new Set([
      "minecraft:dirt",
      "minecraft:grass_block",
      "minecraft:coarse_dirt",
      "minecraft:rooted_dirt",
      "minecraft:podzol"
    ]),
    tool: "shovel",
    requireTool: false,
    minTier: 0
  }
});

const TIER_RANK = Object.freeze({
  wooden: 0,
  golden: 0,
  stone: 1,
  iron: 2,
  diamond: 3,
  netherite: 4
});

const LAVA_IDS = new Set(["minecraft:lava", "minecraft:flowing_lava"]);

const NEIGHBORS_6 = Object.freeze([
  { dx: 1, dy: 0, dz: 0 },
  { dx: -1, dy: 0, dz: 0 },
  { dx: 0, dy: 1, dz: 0 },
  { dx: 0, dy: -1, dz: 0 },
  { dx: 0, dy: 0, dz: 1 },
  { dx: 0, dy: 0, dz: -1 }
]);

const DY_PASSES = Object.freeze([
  0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, -7, 7, -8, 8
]);

const RING_OFFSETS = (() => {
  const list = [{ dx: 0, dz: 0 }];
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

function posKey(p) {
  return `${p.x},${p.y},${p.z}`;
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

function getArgs(ctx, args) {
  return args ?? ctx?.args ?? {};
}

function getEyePos(botPos) {
  return { x: botPos.x, y: botPos.y + 1.62, z: botPos.z };
}

function blockCenter(p) {
  return { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 };
}

function getToolTierRank(itemId) {
  if (!itemId) return -1;
  const bare = itemId.replace(/^minecraft:/, "");
  const tier = bare.split("_")[0];
  return TIER_RANK[tier] ?? -1;
}

function ensureResourceTool(bot, spec) {
  const equipped = equipBestTool(bot, spec.tool);
  if (!equipped) {
    return spec.requireTool ? { ok: false, reason: `no_${spec.tool}` } : { ok: true };
  }
  if (spec.requireTool && getToolTierRank(equipped) < spec.minTier) {
    return { ok: false, reason: "pickaxe_tier_too_low" };
  }
  return { ok: true };
}

function isBlockUnderFeet(botPos, blockPos) {
  const feet = floorPos(botPos);
  return blockPos.x === feet.x && blockPos.z === feet.z && blockPos.y === feet.y - 1;
}

function checkLavaAdjacent(ctx, pos) {
  let checks = 0;
  for (const n of NEIGHBORS_6) {
    const neighbor = getBlockSafe(ctx.dimension, {
      x: pos.x + n.dx,
      y: pos.y + n.dy,
      z: pos.z + n.dz
    });
    checks++;
    if (!neighbor || LAVA_IDS.has(neighbor.typeId)) {
      return { unsafe: true, checks };
    }
  }
  return { unsafe: false, checks };
}

function stepResourceScan(ctx, state) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) return null;

  const spec = RESOURCES[state.resource];
  let checks = 0;
  let found = null;

  // Reserve room for 6-neighbor lava check when a match is found
  while (checks + 7 <= MAX_BLOCK_CHECKS && state.scanPass < DY_PASSES.length) {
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
    if (state.skippedKeys.has(key)) continue;

    const block = getBlockSafe(ctx.dimension, p);
    checks++;

    if (!block || !spec.blocks.has(block.typeId)) continue;

    if (isBlockUnderFeet(ctx.bot.location, p)) {
      state.skippedKeys.add(key);
      continue;
    }

    const lavaCheck = checkLavaAdjacent(ctx, p);
    checks += lavaCheck.checks;
    if (lavaCheck.unsafe) {
      state.skippedKeys.add(key);
      continue;
    }

    found = p;
    break;
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return found;
}

function stepTraceVein(ctx, state) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) return false;

  const spec = RESOURCES[state.resource];
  const remaining = Math.max(1, state.targetCount - state.mined);
  let checks = 0;

  while (
    checks + 7 <= MAX_BLOCK_CHECKS &&
    state.traceQueue.length > 0 &&
    state.veinBlocks.length < remaining
  ) {
    const curr = state.traceQueue.shift();

    for (const n of NEIGHBORS_6) {
      if (checks + 7 > MAX_BLOCK_CHECKS || state.veinBlocks.length >= remaining) {
        state.traceQueue.unshift(curr);
        break;
      }

      const np = { x: curr.x + n.dx, y: curr.y + n.dy, z: curr.z + n.dz };
      const key = posKey(np);
      if (state.traceSeen.has(key) || state.skippedKeys.has(key)) continue;
      state.traceSeen.add(key);

      if (dist(state.scanOrigin, np) > SCAN_RADIUS) continue;

      const block = getBlockSafe(ctx.dimension, np);
      checks++;

      if (!block || !spec.blocks.has(block.typeId)) continue;

      const lavaCheck = checkLavaAdjacent(ctx, np);
      checks += lavaCheck.checks;
      if (lavaCheck.unsafe) {
        state.skippedKeys.add(key);
        continue;
      }

      state.veinBlocks.push(np);
      state.traceQueue.push(np);
    }
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return state.traceQueue.length === 0 || state.veinBlocks.length >= remaining;
}

export default defineSkill({
  id: "mineVein",
  category: "gathering",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Scans within 20 blocks for stone/coal/iron/copper/sand/dirt, equips best tool, and mines safely while skipping blocks adjacent to lava.",

  canRun(ctx, args) {
    if (!isBotValid(ctx?.bot)) return false;
    const eff = getArgs(ctx, args);
    const res = typeof eff.resource === "string" ? eff.resource.toLowerCase() : "";
    return Boolean(RESOURCES[res]);
  },

  start(ctx, args) {
    const eff = getArgs(ctx, args);
    const state = ctx.skillState;

    const resource = typeof eff.resource === "string" ? eff.resource.toLowerCase() : "";
    state.resource = RESOURCES[resource] ? resource : null;
    state.targetCount =
      Number.isFinite(eff.count) && eff.count > 0 ? Math.floor(eff.count) : DEFAULT_COUNT;
    state.mined = 0;
    state.phase = "scan";

    state.scanOrigin = isBotValid(ctx?.bot)
      ? floorPos(ctx.bot.location)
      : { x: 0, y: 64, z: 0 };
    state.scanPass = 0;
    state.scanRingIdx = 0;
    state.skippedKeys = new Set();

    state.traceQueue = [];
    state.traceSeen = new Set();
    state.veinBlocks = [];

    state.breakingPos = null;
    state.breakStartTick = 0;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = isBotValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    state.stallCount = 0;
  },

  tick(ctx) {
    if (!isBotValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.resource) return SkillResult.failed("invalid_resource");

    const spec = RESOURCES[state.resource];
    const toolStatus = ensureResourceTool(ctx.bot, spec);
    if (!toolStatus.ok) {
      stopBreaking(ctx);
      stopMoving(ctx);
      return SkillResult.failed(toolStatus.reason);
    }

    let botPos;
    try {
      botPos = ctx.bot.location;
    } catch {
      return SkillResult.failed("bot_invalid");
    }

    if (state.mined >= state.targetCount) {
      stopBreaking(ctx);
      stopMoving(ctx);
      return SkillResult.success(`mined ${state.mined} ${state.resource}`);
    }

    // Phase 1: Incremental scan within 20 blocks
    if (state.phase === "scan") {
      const seed = stepResourceScan(ctx, state);
      if (seed) {
        state.traceQueue = [seed];
        state.traceSeen = new Set([posKey(seed)]);
        state.veinBlocks = [seed];
        state.phase = "trace";
        return SkillResult.running();
      }

      if (state.scanPass >= DY_PASSES.length) {
        return state.mined > 0
          ? SkillResult.failed(`insufficient_${state.resource}`)
          : SkillResult.failed(`no_${state.resource}_found`);
      }
      return SkillResult.running();
    }

    // Phase 2: Trace connected safe vein blocks (<= 24 checks/tick)
    if (state.phase === "trace") {
      const done = stepTraceVein(ctx, state);
      if (!done) return SkillResult.running();

      if (state.veinBlocks.length === 0) {
        state.phase = "scan";
        return SkillResult.running();
      }

      state.veinBlocks.sort(
        (a, b) => dist(botPos, blockCenter(a)) - dist(botPos, blockCenter(b))
      );
      state.phase = "mine";
      state.breakingPos = null;
      state.lastNavTick = -999;
      state.lastProgressTick = ctx.tick;
      state.lastProgressPos = { ...botPos };
      state.stallCount = 0;
      return SkillResult.running();
    }

    // Phase 3: Approach and mine each safe block in the vein
    if (state.veinBlocks.length === 0) {
      stopBreaking(ctx);
      state.breakingPos = null;
      state.phase = "scan";
      return SkillResult.running();
    }

    const target = state.veinBlocks[0];
    const targetKey = posKey(target);

    if (ctx.budget?.canScan && !ctx.budget.canScan()) {
      return SkillResult.running();
    }

    const block = getBlockSafe(ctx.dimension, target);
    ctx.budget?.consumeScan?.(1);

    if (!block || !spec.blocks.has(block.typeId)) {
      if (state.breakingPos && posKey(state.breakingPos) === targetKey) {
        stopBreaking(ctx);
        state.mined++;
        state.breakingPos = null;
      }
      state.skippedKeys.add(targetKey);
      state.veinBlocks.shift();

      if (state.mined >= state.targetCount) {
        stopMoving(ctx);
        return SkillResult.success(`mined ${state.mined} ${state.resource}`);
      }
      return SkillResult.running();
    }

    if (isBlockUnderFeet(botPos, target)) {
      stopBreaking(ctx);
      state.breakingPos = null;
      state.skippedKeys.add(targetKey);
      state.veinBlocks.shift();
      return SkillResult.running();
    }

    const center = blockCenter(target);
    const reach = dist(getEyePos(botPos), center);

    if (reach > REACH_DIST) {
      if (state.breakingPos) {
        stopBreaking(ctx);
        state.breakingPos = null;
      }

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        const nav = navigateTo(ctx, center, 1.0);
        if (!nav && reach <= APPROACH_RANGE + 3) {
          moveDirectTo(ctx, center, 1.0);
        }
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
            state.skippedKeys.add(targetKey);
            state.veinBlocks.shift();
            state.stallCount = 0;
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

    // Re-check lava adjacency right before starting to break
    if (!state.breakingPos || posKey(state.breakingPos) !== targetKey) {
      const lavaCheck = checkLavaAdjacent(ctx, target);
      ctx.budget?.consumeScan?.(lavaCheck.checks);
      if (lavaCheck.unsafe) {
        state.skippedKeys.add(targetKey);
        state.veinBlocks.shift();
        return SkillResult.running();
      }

      stopMoving(ctx);
      lookAtPos(ctx, center);
      state.breakingPos = target;
      state.breakStartTick = ctx.tick;
      breakBlockAt(ctx, target);
      return SkillResult.running();
    }

    lookAtPos(ctx, center);
    if (ctx.tick - state.breakStartTick >= BREAK_TIMEOUT_TICKS) {
      stopBreaking(ctx);
      state.breakingPos = null;
      state.skippedKeys.add(targetKey);
      state.veinBlocks.shift();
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

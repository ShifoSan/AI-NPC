import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  breakBlockAt,
  dist,
  equipBestTool,
  findAdjacentStandablePos,
  floorPos,
  getBlockSafe,
  hasLineOfSight,
  isEntityValid,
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
const BREAK_TIMEOUT_TICKS = 140;
const NAV_REFRESH_TICKS = 18;
const STALL_CHECK_TICKS = 25;
const SWEEP_RADIUS = 6;
const SWEEP_MAX_TICKS = 60;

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

const DROP_HAZARD_IDS = new Set([
  "minecraft:lava",
  "minecraft:flowing_lava",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:magma"
]);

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

function getArgs(ctx, args) {
  return args ?? ctx?.args ?? {};
}

function getEyePos(botPos) {
  return { x: botPos.x, y: botPos.y + 1.62, z: botPos.z };
}

function blockCenter(p) {
  return { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 };
}

function isBlockSolid(block) {
  if (!block) return true;
  if (typeof block.isSolid === "boolean") return block.isSolid;
  return !block.isAir && !block.isLiquid;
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

// Single 6-neighbor pass: fails unsafe on lava/unloaded and checks for at least one non-solid, non-liquid face
function checkExposedAndSafe(ctx, pos) {
  let checks = 0;
  let exposed = false;
  for (const n of NEIGHBORS_6) {
    const neighbor = getBlockSafe(ctx.dimension, {
      x: pos.x + n.dx,
      y: pos.y + n.dy,
      z: pos.z + n.dz
    });
    checks++;
    if (!neighbor || LAVA_IDS.has(neighbor.typeId)) {
      return { unsafe: true, exposed: false, checks };
    }
    if (!isBlockSolid(neighbor) && !neighbor.isLiquid) {
      exposed = true;
    }
  }
  return { unsafe: false, exposed, checks };
}

function stepResourceScan(ctx, state) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) return null;

  const spec = RESOURCES[state.resource];
  let checks = 0;
  let found = null;

  // Reserve room for 6-neighbor exposed/lava check when a match is found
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

    const check = checkExposedAndSafe(ctx, p);
    checks += check.checks;
    if (check.unsafe) {
      state.skippedKeys.add(key);
      continue;
    }
    if (!check.exposed) {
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

      const check = checkExposedAndSafe(ctx, np);
      checks += check.checks;
      if (check.unsafe) {
        state.skippedKeys.add(key);
        continue;
      }
      if (!check.exposed) {
        continue;
      }

      state.veinBlocks.push(np);
      state.traceQueue.push(np);
    }
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return state.traceQueue.length === 0 || state.veinBlocks.length >= remaining;
}

function pickSafeSweepDrop(ctx, state) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) {
    return { waiting: true, entity: null };
  }

  let items;
  try {
    items = ctx.dimension.getEntities({
      type: "minecraft:item",
      location: ctx.bot.location,
      maxDistance: SWEEP_RADIUS
    });
  } catch {
    return { waiting: false, entity: null };
  }

  if (!items || items.length === 0) return { waiting: false, entity: null };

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
      (atBlock && DROP_HAZARD_IDS.has(atBlock.typeId)) ||
      (belowBlock && DROP_HAZARD_IDS.has(belowBlock.typeId))
    ) {
      state.skippedDrops.add(c.item.id);
      continue;
    }

    picked = c.item;
    break;
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return { waiting: false, entity: picked };
}

function beginSweep(ctx, state) {
  stopBreaking(ctx);
  stopMoving(ctx);
  state.breakingPos = null;
  state.approachPos = null;
  state.approachTargetKey = null;
  state.phase = "sweep";
  state.sweepStartTick = ctx.tick;
  state.sweepDrop = null;
  state.sweepStandTicks = 0;
  state.lastNavTick = -999;
}

export default defineSkill({
  id: "mineVein",
  category: "gathering",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Scans within 20 blocks for exposed stone/coal/iron/copper/sand/dirt, equips best tool, mines safely avoiding lava, and sweeps drops.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx?.bot)) return false;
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

    state.toolOk = true;
    state.toolFailReason = null;
    if (isEntityValid(ctx?.bot) && state.resource) {
      const toolStatus = ensureResourceTool(ctx.bot, RESOURCES[state.resource]);
      state.toolOk = toolStatus.ok;
      state.toolFailReason = toolStatus.reason ?? null;
    }

    state.scanOrigin = isEntityValid(ctx?.bot)
      ? floorPos(ctx.bot.location)
      : { x: 0, y: 64, z: 0 };
    state.scanPass = 0;
    state.scanRingIdx = 0;
    state.skippedKeys = new Set();

    state.traceQueue = [];
    state.traceSeen = new Set();
    state.veinBlocks = [];

    state.approachPos = null;
    state.approachTargetKey = null;
    state.breakingPos = null;
    state.breakStartTick = 0;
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
    state.approachPos = null;
    state.approachTargetKey = null;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    state.stallCount = 0;

    if (isEntityValid(ctx?.bot) && state.resource && RESOURCES[state.resource]) {
      const toolStatus = ensureResourceTool(ctx.bot, RESOURCES[state.resource]);
      state.toolOk = toolStatus.ok;
      state.toolFailReason = toolStatus.reason ?? null;
    }
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.resource) return SkillResult.failed("invalid_resource");

    if (!state.toolOk) {
      stopBreaking(ctx);
      stopMoving(ctx);
      return SkillResult.failed(state.toolFailReason ?? "insufficient_tool");
    }

    const spec = RESOURCES[state.resource];

    let botPos;
    try {
      botPos = ctx.bot.location;
    } catch {
      return SkillResult.failed("bot_invalid");
    }

    // Phase 1: Incremental scan within 20 blocks
    if (state.phase === "scan") {
      if (state.mined >= state.targetCount) {
        beginSweep(ctx, state);
        return SkillResult.running();
      }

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

    // Phase 2: Trace connected safe exposed vein blocks (<= 24 checks/tick)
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
      state.approachPos = null;
      state.approachTargetKey = null;
      state.lastNavTick = -999;
      state.lastProgressTick = ctx.tick;
      state.lastProgressPos = { ...botPos };
      state.stallCount = 0;
      return SkillResult.running();
    }

    // Phase 4: Bounded drop sweep after finishing a vein or reaching targetCount
    if (state.phase === "sweep") {
      const finishSweep = () => {
        stopMoving(ctx);
        if (state.mined >= state.targetCount) {
          return SkillResult.success(`mined ${state.mined} ${state.resource}`);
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
        state.sweepDrop = null;
        const nextDrop = pickSafeSweepDrop(ctx, state);
        if (nextDrop.waiting) return SkillResult.running();
        state.sweepDrop = nextDrop.entity;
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
      if (d <= 1.25) {
        moveDirectTo(ctx, dropPos, 1.0);
        state.sweepStandTicks++;
        if (state.sweepStandTicks >= 20) {
          state.skippedDrops.add(state.sweepDrop.id);
          state.sweepDrop = null;
        }
      } else if (ctx.tick - state.lastNavTick >= 12) {
        navigateTo(ctx, dropPos, 1.0);
        state.lastNavTick = ctx.tick;
      }

      return SkillResult.running();
    }

    // Phase 3: Approach and mine each safe block in the vein
    if (state.mined >= state.targetCount || state.veinBlocks.length === 0) {
      beginSweep(ctx, state);
      return SkillResult.running();
    }

    const advanceVeinTarget = () => {
      state.veinBlocks.shift();
      state.approachPos = null;
      state.approachTargetKey = null;
      state.lastNavTick = -999;
      state.lastProgressTick = ctx.tick;
      state.lastProgressPos = { ...botPos };
      state.stallCount = 0;
    };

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
      advanceVeinTarget();

      if (state.mined >= state.targetCount || state.veinBlocks.length === 0) {
        beginSweep(ctx, state);
      }
      return SkillResult.running();
    }

    if (isBlockUnderFeet(botPos, target)) {
      stopBreaking(ctx);
      state.breakingPos = null;
      state.skippedKeys.add(targetKey);
      advanceVeinTarget();
      return SkillResult.running();
    }

    const center = blockCenter(target);
    const reach = dist(getEyePos(botPos), center);

    const ensureApproachPos = (maxChecks) => {
      if (state.approachTargetKey === targetKey) return true;
      if (ctx.budget?.canScan && !ctx.budget.canScan()) return false;
      state.approachPos = findAdjacentStandablePos(ctx, target, maxChecks);
      state.approachTargetKey = targetKey;
      return true;
    };

    const stepApproachMove = () => {
      const navGoal = state.approachPos ?? center;
      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        navigateTo(ctx, navGoal, 1.0);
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
            advanceVeinTarget();
            return;
          }
          try {
            ctx.bot.jump();
          } catch {}
        }
        state.lastProgressPos = { ...botPos };
        state.lastProgressTick = ctx.tick;
      }
    };

    if (reach > REACH_DIST) {
      if (state.breakingPos) {
        stopBreaking(ctx);
        state.breakingPos = null;
        state.lastNavTick = -999;
        state.lastProgressTick = ctx.tick;
        state.lastProgressPos = { ...botPos };
        state.stallCount = 0;
      }

      if (!ensureApproachPos(21)) return SkillResult.running();
      stepApproachMove();
      return SkillResult.running();
    }

    // Starting to break a new block: verify LOS, re-check lava/safety, and equip tool once
    if (!state.breakingPos || posKey(state.breakingPos) !== targetKey) {
      if (ctx.budget?.canScan && !ctx.budget.canScan()) {
        return SkillResult.running();
      }

      if (!hasLineOfSight(ctx, center, 8)) {
        if (!ensureApproachPos(15)) return SkillResult.running();
        stepApproachMove();
        return SkillResult.running();
      }

      const safeCheck = checkExposedAndSafe(ctx, target);
      ctx.budget?.consumeScan?.(safeCheck.checks);
      if (safeCheck.unsafe) {
        state.skippedKeys.add(targetKey);
        advanceVeinTarget();
        return SkillResult.running();
      }

      const toolStatus = ensureResourceTool(ctx.bot, spec);
      state.toolOk = toolStatus.ok;
      state.toolFailReason = toolStatus.reason ?? null;
      if (!toolStatus.ok) {
        stopBreaking(ctx);
        stopMoving(ctx);
        return SkillResult.failed(toolStatus.reason);
      }

      stopMoving(ctx);
      lookAtPos(ctx, center);
      state.breakingPos = target;
      state.breakStartTick = ctx.tick;
      state.stallCount = 0;
      breakBlockAt(ctx, target);
      return SkillResult.running();
    }

    lookAtPos(ctx, center);
    if (ctx.tick - state.breakStartTick >= BREAK_TIMEOUT_TICKS) {
      stopBreaking(ctx);
      state.breakingPos = null;
      state.skippedKeys.add(targetKey);
      advanceVeinTarget();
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

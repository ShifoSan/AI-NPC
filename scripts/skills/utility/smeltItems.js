import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  consumeItems,
  dist,
  floorPos,
  getBlockSafe,
  getInventoryCounts,
  giveOrAddItem,
  lookAtPos,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const SMELT_MAP = {
  "minecraft:raw_iron": "minecraft:iron_ingot",
  "minecraft:raw_copper": "minecraft:copper_ingot",
  "minecraft:raw_gold": "minecraft:gold_ingot",
  "minecraft:beef": "minecraft:cooked_beef",
  "minecraft:porkchop": "minecraft:cooked_porkchop",
  "minecraft:chicken": "minecraft:cooked_chicken",
  "minecraft:mutton": "minecraft:cooked_mutton",
  "minecraft:rabbit": "minecraft:cooked_rabbit",
  "minecraft:cod": "minecraft:cooked_cod",
  "minecraft:salmon": "minecraft:cooked_salmon",
  "minecraft:potato": "minecraft:baked_potato"
};

const FUEL_CHARGES = [
  { id: "minecraft:coal", ops: 8 },
  { id: "minecraft:charcoal", ops: 8 },
  { id: "minecraft:oak_planks", ops: 1.5 },
  { id: "minecraft:spruce_planks", ops: 1.5 },
  { id: "minecraft:birch_planks", ops: 1.5 },
  { id: "minecraft:jungle_planks", ops: 1.5 },
  { id: "minecraft:acacia_planks", ops: 1.5 },
  { id: "minecraft:dark_oak_planks", ops: 1.5 },
  { id: "minecraft:mangrove_planks", ops: 1.5 },
  { id: "minecraft:cherry_planks", ops: 1.5 },
  { id: "minecraft:pale_oak_planks", ops: 1.5 },
  { id: "minecraft:bamboo_planks", ops: 1.5 },
  { id: "minecraft:planks", ops: 1.5 }
];

const TICKS_PER_ITEM = 40;
const WORKSTATION_RANGE = 4;
const SCAN_RADIUS = 16;
const SCAN_Y_RANGE = 4;
const MAX_BLOCKS_PER_TICK = 20;
const NAV_TIMEOUT_TICKS = 240;

function normalizeItemId(raw) {
  if (!raw || typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return clean.includes(":") ? clean : `minecraft:${clean}`;
}

function pickSmeltable(counts, requestedItem) {
  if (requestedItem) {
    const id = normalizeItemId(requestedItem);
    return id && SMELT_MAP[id] && (counts[id] ?? 0) > 0 ? id : null;
  }
  for (const id of Object.keys(SMELT_MAP)) {
    if ((counts[id] ?? 0) > 0) return id;
  }
  return null;
}

function pickFuel(counts) {
  for (const entry of FUEL_CHARGES) {
    if ((counts[entry.id] ?? 0) > 0) return entry;
  }
  return null;
}

function isFurnaceBlock(block) {
  return (
    block?.typeId === "minecraft:furnace" ||
    block?.typeId === "minecraft:lit_furnace" ||
    block?.typeId === "minecraft:blast_furnace" ||
    block?.typeId === "minecraft:lit_blast_furnace" ||
    block?.typeId === "minecraft:smoker" ||
    block?.typeId === "minecraft:lit_smoker"
  );
}

function buildScanOffsets(radius, yRange) {
  const offsets = [];
  for (let dy = -yRange; dy <= yRange; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (dx * dx + dz * dz <= radius * radius) {
          offsets.push({ dx, dy, dz, d2: dx * dx + dy * dy + dz * dz });
        }
      }
    }
  }
  offsets.sort((a, b) => a.d2 - b.d2);
  return offsets;
}

const FURNACE_OFFSETS = buildScanOffsets(SCAN_RADIUS, SCAN_Y_RANGE);

export default defineSkill({
  id: "smeltItems",
  category: "utility",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  description: "Smelts raw ores or meat at a nearby furnace using coal, charcoal, or planks.",

  canRun(ctx, args) {
    const { counts } = getInventoryCounts(ctx.bot);
    return Boolean(pickSmeltable(counts, args?.item) && pickFuel(counts));
  },

  start(ctx, args) {
    const { counts } = getInventoryCounts(ctx.bot);
    const inputId = pickSmeltable(counts, args?.item);
    const maxAvail = inputId ? (counts[inputId] ?? 0) : 0;
    const requested = Number(args?.count) || Math.min(maxAvail, 16);

    ctx.skillState = {
      inputId,
      outputId: inputId ? SMELT_MAP[inputId] : null,
      targetCount: Math.max(1, Math.min(requested, maxAvail || 1)),
      smelted: 0,
      fuelCharge: 0,
      inProgress: false,
      finishTick: 0,
      phase: "find_furnace",
      scanOrigin: floorPos(ctx.bot.location),
      scanCursor: 0,
      furnacePos: null,
      lastNavTick: -999,
      navStartTick: ctx.tick
    };
  },

  tick(ctx) {
    const s = ctx.skillState;
    if (!s.inputId || !s.outputId) return SkillResult.failed("no_smeltable_items");

    // Step 1: Locate furnace (check memory first, then incremental scan <= 20/tick)
    if (s.phase === "find_furnace") {
      if (ctx.memory?.furnacePos) {
        const memBlock = getBlockSafe(ctx.dimension, ctx.memory.furnacePos);
        if (isFurnaceBlock(memBlock)) {
          s.furnacePos = floorPos(ctx.memory.furnacePos);
          s.navStartTick = ctx.tick;
          s.phase = "move";
          return SkillResult.running();
        }
      }

      let checked = 0;
      while (s.scanCursor < FURNACE_OFFSETS.length && checked < MAX_BLOCKS_PER_TICK) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) break;
        const off = FURNACE_OFFSETS[s.scanCursor++];
        const pos = {
          x: s.scanOrigin.x + off.dx,
          y: s.scanOrigin.y + off.dy,
          z: s.scanOrigin.z + off.dz
        };
        checked++;
        ctx.budget?.consumeScan?.(1);

        const block = getBlockSafe(ctx.dimension, pos);
        if (isFurnaceBlock(block)) {
          s.furnacePos = pos;
          s.navStartTick = ctx.tick;
          s.phase = "move";
          return SkillResult.running();
        }
      }

      if (s.scanCursor < FURNACE_OFFSETS.length) return SkillResult.running();
      return SkillResult.failed("no_furnace");
    }

    // Verify furnace still exists
    const furnaceBlock = getBlockSafe(ctx.dimension, s.furnacePos);
    if (!isFurnaceBlock(furnaceBlock)) {
      stopMoving(ctx);
      return s.smelted > 0
        ? SkillResult.success(`smelted_${s.smelted}_${s.outputId}`)
        : SkillResult.failed("furnace_missing");
    }

    // Step 2: Walk within 4 blocks
    if (s.phase === "move") {
      if (dist(ctx.bot.location, s.furnacePos) <= WORKSTATION_RANGE) {
        stopMoving(ctx);
        lookAtPos(ctx, s.furnacePos);
        s.phase = "smelt";
        return SkillResult.running();
      }

      if (ctx.tick - s.navStartTick > NAV_TIMEOUT_TICKS) {
        stopMoving(ctx);
        return SkillResult.failed("nav_timeout");
      }

      if (ctx.tick - s.lastNavTick >= 15) {
        navigateTo(ctx, s.furnacePos, 1.0);
        s.lastNavTick = ctx.tick;
      }
      return SkillResult.running();
    }

    // Step 3: Smelt items at 40 ticks/item
    lookAtPos(ctx, s.furnacePos);

    if (s.inProgress) {
      if (ctx.tick < s.finishTick) return SkillResult.running();

      s.inProgress = false;
      const added = giveOrAddItem(ctx.bot, s.outputId, 1);
      if (!added) return SkillResult.failed("inventory_full");

      s.smelted++;
      if (s.smelted >= s.targetCount) {
        return SkillResult.success(`smelted_${s.smelted}_${s.outputId}`);
      }
    }

    // Queue next item
    const { counts } = getInventoryCounts(ctx.bot);
    if ((counts[s.inputId] ?? 0) <= 0) {
      return s.smelted > 0
        ? SkillResult.success(`smelted_${s.smelted}_${s.outputId}`)
        : SkillResult.failed("no_smeltable_items");
    }

    if (s.fuelCharge < 1) {
      const fuel = pickFuel(counts);
      if (!fuel || !consumeItems(ctx.bot, fuel.id, 1)) {
        return s.smelted > 0
          ? SkillResult.success(`smelted_${s.smelted}_${s.outputId}`)
          : SkillResult.failed("no_fuel");
      }
      s.fuelCharge += fuel.ops;
    }

    if (!consumeItems(ctx.bot, s.inputId, 1)) {
      return s.smelted > 0
        ? SkillResult.success(`smelted_${s.smelted}_${s.outputId}`)
        : SkillResult.failed("consume_failed");
    }

    s.fuelCharge -= 1;
    s.inProgress = true;
    s.finishTick = ctx.tick + TICKS_PER_ITEM;
    return SkillResult.running();
  },

  stop(ctx) {
    stopMoving(ctx);
  }
});

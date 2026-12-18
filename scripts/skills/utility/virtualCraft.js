import { ItemStack } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  consumeItems,
  dist,
  findAdjacentStandablePos,
  floorPos,
  getBlockSafe,
  getContainer,
  getInventoryCounts,
  giveOrAddItem,
  isEntityValid,
  lookAtPos,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const LOG_IDS = [
  "minecraft:oak_log",
  "minecraft:spruce_log",
  "minecraft:birch_log",
  "minecraft:jungle_log",
  "minecraft:acacia_log",
  "minecraft:dark_oak_log",
  "minecraft:mangrove_log",
  "minecraft:cherry_log",
  "minecraft:pale_oak_log"
];

const PLANKS_IDS = [
  "minecraft:oak_planks",
  "minecraft:spruce_planks",
  "minecraft:birch_planks",
  "minecraft:jungle_planks",
  "minecraft:acacia_planks",
  "minecraft:dark_oak_planks",
  "minecraft:mangrove_planks",
  "minecraft:cherry_planks",
  "minecraft:pale_oak_planks",
  "minecraft:bamboo_planks",
  "minecraft:crimson_planks",
  "minecraft:warped_planks",
  "minecraft:planks"
];

const COBBLE_IDS = [
  "minecraft:cobblestone",
  "minecraft:cobbled_deepslate",
  "minecraft:blackstone"
];

const COAL_IDS = ["minecraft:coal", "minecraft:charcoal"];

const RECIPES = {
  planks: {
    output: "minecraft:oak_planks",
    outputCount: 4,
    needsTable: false,
    ingredients: [{ anyOf: LOG_IDS, count: 1 }]
  },
  stick: {
    output: "minecraft:stick",
    outputCount: 4,
    needsTable: false,
    ingredients: [{ anyOf: PLANKS_IDS, count: 2 }]
  },
  crafting_table: {
    output: "minecraft:crafting_table",
    outputCount: 1,
    needsTable: false,
    ingredients: [{ anyOf: PLANKS_IDS, count: 4 }]
  },
  torch: {
    output: "minecraft:torch",
    outputCount: 4,
    needsTable: false,
    ingredients: [
      { id: "minecraft:stick", count: 1 },
      { anyOf: COAL_IDS, count: 1 }
    ]
  },
  furnace: {
    output: "minecraft:furnace",
    outputCount: 1,
    needsTable: true,
    ingredients: [{ anyOf: COBBLE_IDS, count: 8 }]
  },
  chest: {
    output: "minecraft:chest",
    outputCount: 1,
    needsTable: true,
    ingredients: [{ anyOf: PLANKS_IDS, count: 8 }]
  },
  bread: {
    output: "minecraft:bread",
    outputCount: 1,
    needsTable: true,
    ingredients: [{ id: "minecraft:wheat", count: 3 }]
  },
  shield: {
    output: "minecraft:shield",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: PLANKS_IDS, count: 6 },
      { id: "minecraft:iron_ingot", count: 1 }
    ]
  },
  wooden_pickaxe: {
    output: "minecraft:wooden_pickaxe",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: PLANKS_IDS, count: 3 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  wooden_axe: {
    output: "minecraft:wooden_axe",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: PLANKS_IDS, count: 3 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  wooden_shovel: {
    output: "minecraft:wooden_shovel",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: PLANKS_IDS, count: 1 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  wooden_hoe: {
    output: "minecraft:wooden_hoe",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: PLANKS_IDS, count: 2 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  wooden_sword: {
    output: "minecraft:wooden_sword",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: PLANKS_IDS, count: 2 },
      { id: "minecraft:stick", count: 1 }
    ]
  },
  stone_pickaxe: {
    output: "minecraft:stone_pickaxe",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: COBBLE_IDS, count: 3 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  stone_axe: {
    output: "minecraft:stone_axe",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: COBBLE_IDS, count: 3 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  stone_shovel: {
    output: "minecraft:stone_shovel",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: COBBLE_IDS, count: 1 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  stone_hoe: {
    output: "minecraft:stone_hoe",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: COBBLE_IDS, count: 2 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  stone_sword: {
    output: "minecraft:stone_sword",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { anyOf: COBBLE_IDS, count: 2 },
      { id: "minecraft:stick", count: 1 }
    ]
  },
  iron_pickaxe: {
    output: "minecraft:iron_pickaxe",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { id: "minecraft:iron_ingot", count: 3 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  iron_axe: {
    output: "minecraft:iron_axe",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { id: "minecraft:iron_ingot", count: 3 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  iron_shovel: {
    output: "minecraft:iron_shovel",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { id: "minecraft:iron_ingot", count: 1 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  iron_hoe: {
    output: "minecraft:iron_hoe",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { id: "minecraft:iron_ingot", count: 2 },
      { id: "minecraft:stick", count: 2 }
    ]
  },
  iron_sword: {
    output: "minecraft:iron_sword",
    outputCount: 1,
    needsTable: true,
    ingredients: [
      { id: "minecraft:iron_ingot", count: 2 },
      { id: "minecraft:stick", count: 1 }
    ]
  },
  iron_helmet: {
    output: "minecraft:iron_helmet",
    outputCount: 1,
    needsTable: true,
    ingredients: [{ id: "minecraft:iron_ingot", count: 5 }]
  },
  iron_chestplate: {
    output: "minecraft:iron_chestplate",
    outputCount: 1,
    needsTable: true,
    ingredients: [{ id: "minecraft:iron_ingot", count: 8 }]
  },
  iron_leggings: {
    output: "minecraft:iron_leggings",
    outputCount: 1,
    needsTable: true,
    ingredients: [{ id: "minecraft:iron_ingot", count: 7 }]
  },
  iron_boots: {
    output: "minecraft:iron_boots",
    outputCount: 1,
    needsTable: true,
    ingredients: [{ id: "minecraft:iron_ingot", count: 4 }]
  }
};

const ALIASES = {
  oak_planks: "planks",
  sticks: "stick",
  torches: "torch"
};

const SCAN_RADIUS = 8;
const SCAN_Y_RANGE = 3;
const MAX_BLOCKS_PER_TICK = 20;
const WORKSTATION_RANGE = 4;
const NAV_TIMEOUT_TICKS = 220;

function resolveRecipeKey(rawItem) {
  if (!rawItem || typeof rawItem !== "string") return null;
  const clean = rawItem.trim().toLowerCase().replace(/^minecraft:/, "");
  const key = ALIASES[clean] ?? clean;
  return RECIPES[key] ? key : null;
}

function sameBlockPos(a, b) {
  if (!a || !b) return false;
  const fa = floorPos(a);
  const fb = floorPos(b);
  return fa.x === fb.x && fa.y === fb.y && fa.z === fb.z;
}

function countGroup(counts, ids) {
  let total = 0;
  for (const id of ids) total += counts[id] ?? 0;
  return total;
}

function hasIngredients(counts, ingredients) {
  for (const req of ingredients) {
    const have = req.anyOf ? countGroup(counts, req.anyOf) : (counts[req.id] ?? 0);
    if (have < req.count) return false;
  }
  return true;
}

function hasSpaceForCraftOutput(bot, recipe) {
  const container = getContainer(bot);
  if (!container) return false;

  let emptySlots = 0;
  let outputRoom = 0;
  const slotItems = [];

  for (let i = 0; i < container.size; i++) {
    const item = container.getItem(i);
    if (!item) {
      emptySlots++;
      continue;
    }
    slotItems.push({ typeId: item.typeId, amount: item.amount });
    if (item.typeId === recipe.output) {
      const maxAmt = typeof item.maxAmount === "number" ? item.maxAmount : 64;
      if (item.amount < maxAmt) {
        outputRoom += maxAmt - item.amount;
      }
    }
  }

  if (emptySlots >= 1) return true;
  if (outputRoom >= recipe.outputCount) return true;

  // Check if consuming ingredients completely empties at least one slot
  for (const req of recipe.ingredients) {
    let remaining = req.count;
    const ids = req.anyOf ? req.anyOf : [req.id];
    for (const id of ids) {
      if (remaining <= 0) break;
      for (const slot of slotItems) {
        if (remaining <= 0) break;
        if (slot.typeId !== id || slot.amount <= 0) continue;
        const take = Math.min(slot.amount, remaining);
        slot.amount -= take;
        remaining -= take;
        if (slot.amount === 0) return true;
      }
    }
  }

  return false;
}

function consumeIngredient(bot, req) {
  if (!req.anyOf) return consumeItems(bot, req.id, req.count);
  const { counts } = getInventoryCounts(bot);
  if (countGroup(counts, req.anyOf) < req.count) return false;

  let remaining = req.count;
  for (const id of req.anyOf) {
    if (remaining <= 0) break;
    const avail = counts[id] ?? 0;
    if (avail <= 0) continue;
    const take = Math.min(avail, remaining);
    if (consumeItems(bot, id, take)) remaining -= take;
  }
  return remaining === 0;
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

const TABLE_OFFSETS = buildScanOffsets(SCAN_RADIUS, SCAN_Y_RANGE);

function tryPlaceCraftingTable(ctx) {
  const base = floorPos(ctx.bot.location);
  const candidates = [
    { x: base.x + 1, y: base.y, z: base.z },
    { x: base.x - 1, y: base.y, z: base.z },
    { x: base.x, y: base.y, z: base.z + 1 },
    { x: base.x, y: base.y, z: base.z - 1 }
  ];
  let checks = 0;
  for (const pos of candidates) {
    const target = getBlockSafe(ctx.dimension, pos);
    const below = getBlockSafe(ctx.dimension, { x: pos.x, y: pos.y - 1, z: pos.z });
    checks += 2;
    if (!target || !below) continue;
    if (target.isAir && !below.isAir && !below.isLiquid) {
      try {
        target.setType("minecraft:crafting_table");
        ctx.budget?.consumeScan?.(checks);
        return pos;
      } catch {}
    }
  }
  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return null;
}

export default defineSkill({
  id: "virtualCraft",
  category: "utility",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  description: "Crafts tools, armor, workstations, and essentials near a crafting table.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx.bot)) return false;
    const key = resolveRecipeKey(args?.item);
    if (!key) return false;
    const { counts } = getInventoryCounts(ctx.bot);
    return hasIngredients(counts, RECIPES[key].ingredients);
  },

  start(ctx, args) {
    const key = resolveRecipeKey(args?.item);
    ctx.skillState = {
      recipeKey: key,
      targetCrafts: Math.max(1, Math.min(64, Number(args?.count) || 1)),
      crafted: 0,
      phase: "init",
      scanOrigin: floorPos(ctx.bot.location),
      scanCursor: 0,
      tablePos: null,
      approachPos: null,
      approachChecked: false,
      lastNavTick: -999,
      navStartTick: ctx.tick
    };
  },

  resume(ctx) {
    const s = ctx.skillState;
    if (!s) return;
    s.lastNavTick = -999;
    s.navStartTick = ctx.tick;
    s.approachPos = null;
    s.approachChecked = false;
  },

  tick(ctx) {
    if (!isEntityValid(ctx.bot)) return SkillResult.failed("bot_invalid");
    const s = ctx.skillState;
    const recipe = s.recipeKey ? RECIPES[s.recipeKey] : null;
    if (!recipe) return SkillResult.failed("unknown_recipe");

    const { counts } = getInventoryCounts(ctx.bot);
    if (s.crafted === 0 && !hasIngredients(counts, recipe.ingredients)) {
      return SkillResult.failed("missing_ingredients");
    }

    if (s.phase === "init") {
      s.phase = recipe.needsTable ? "scan_table" : "craft";
    }

    // Incremental scan for nearby crafting_table (<= 20 blocks/tick)
    if (s.phase === "scan_table") {
      let checked = 0;
      if (ctx.memory?.tablePos) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) return SkillResult.running();
        const memBlock = getBlockSafe(ctx.dimension, ctx.memory.tablePos);
        checked++;
        ctx.budget?.consumeScan?.(1);
        if (memBlock?.typeId === "minecraft:crafting_table") {
          s.tablePos = floorPos(ctx.memory.tablePos);
          s.approachPos = null;
          s.approachChecked = false;
          s.navStartTick = ctx.tick;
          s.phase = "move_to_table";
          return SkillResult.running();
        }
        ctx.memory.tablePos = null;
      }

      while (s.scanCursor < TABLE_OFFSETS.length && checked < MAX_BLOCKS_PER_TICK) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) break;
        const off = TABLE_OFFSETS[s.scanCursor++];
        const pos = {
          x: s.scanOrigin.x + off.dx,
          y: s.scanOrigin.y + off.dy,
          z: s.scanOrigin.z + off.dz
        };
        checked++;
        ctx.budget?.consumeScan?.(1);

        const block = getBlockSafe(ctx.dimension, pos);
        if (block?.typeId === "minecraft:crafting_table") {
          s.tablePos = pos;
          s.approachPos = null;
          s.approachChecked = false;
          if (ctx.memory) ctx.memory.tablePos = { ...pos };
          s.navStartTick = ctx.tick;
          s.phase = "move_to_table";
          return SkillResult.running();
        }
      }

      if (s.scanCursor < TABLE_OFFSETS.length || checked > 0) {
        return SkillResult.running();
      }

      if (ctx.budget?.canScan && !ctx.budget.canScan()) {
        return SkillResult.running();
      }

      // No crafting table nearby: use inventory table or craft one from planks
      const inv = getInventoryCounts(ctx.bot).counts;
      const hasTableItem = (inv["minecraft:crafting_table"] ?? 0) > 0;
      const plankNeedForRecipe = recipe.ingredients
        .filter((i) => i.anyOf === PLANKS_IDS)
        .reduce((sum, i) => sum + i.count, 0);

      if (!hasTableItem) {
        if (countGroup(inv, PLANKS_IDS) < plankNeedForRecipe + 4) {
          return SkillResult.failed("no_crafting_table");
        }
        if (!consumeIngredient(ctx.bot, { anyOf: PLANKS_IDS, count: 4 })) {
          return SkillResult.failed("no_crafting_table");
        }
        if (!giveOrAddItem(ctx.bot, "minecraft:crafting_table", 1)) {
          try {
            ctx.dimension.spawnItem(new ItemStack("minecraft:crafting_table", 1), {
              x: ctx.bot.location.x,
              y: ctx.bot.location.y + 0.5,
              z: ctx.bot.location.z
            });
          } catch {}
          return SkillResult.failed("cannot_place_table");
        }
      }

      const placed = tryPlaceCraftingTable(ctx);
      if (!placed) {
        return SkillResult.failed("cannot_place_table");
      }

      consumeItems(ctx.bot, "minecraft:crafting_table", 1);
      s.tablePos = placed;
      if (ctx.memory) ctx.memory.tablePos = { ...placed };
      s.phase = "craft";
      return SkillResult.running();
    }

    if (s.phase === "move_to_table") {
      const tableBlock = getBlockSafe(ctx.dimension, s.tablePos);
      if (tableBlock?.typeId !== "minecraft:crafting_table") {
        if (ctx.memory && sameBlockPos(ctx.memory.tablePos, s.tablePos)) {
          ctx.memory.tablePos = null;
        }
        stopMoving(ctx);
        return SkillResult.failed("table_missing");
      }

      const d = dist(ctx.bot.location, s.tablePos);
      if (d <= WORKSTATION_RANGE) {
        stopMoving(ctx);
        lookAtPos(ctx, s.tablePos);
        s.phase = "craft";
        return SkillResult.running();
      }

      if (!s.approachChecked) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) return SkillResult.running();
        s.approachPos = findAdjacentStandablePos(ctx, s.tablePos, 18);
        s.approachChecked = true;
      }

      if (ctx.tick - s.navStartTick > NAV_TIMEOUT_TICKS) {
        stopMoving(ctx);
        return SkillResult.failed("nav_timeout");
      }

      if (ctx.tick - s.lastNavTick >= 15) {
        navigateTo(ctx, s.approachPos ?? s.tablePos, 1.0);
        s.lastNavTick = ctx.tick;
      }
      return SkillResult.running();
    }

    // Craft phase: execute 1 batch per tick
    if (s.tablePos) lookAtPos(ctx, s.tablePos);
    const liveCounts = getInventoryCounts(ctx.bot).counts;
    if (!hasIngredients(liveCounts, recipe.ingredients)) {
      return s.crafted > 0
        ? SkillResult.success(`crafted_${s.crafted * recipe.outputCount}_${s.recipeKey}`)
        : SkillResult.failed("missing_ingredients");
    }

    if (!hasSpaceForCraftOutput(ctx.bot, recipe)) {
      return s.crafted > 0
        ? SkillResult.success(`crafted_${s.crafted * recipe.outputCount}_${s.recipeKey}`)
        : SkillResult.failed("inventory_full");
    }

    for (const req of recipe.ingredients) {
      if (!consumeIngredient(ctx.bot, req)) {
        return s.crafted > 0
          ? SkillResult.success(`crafted_${s.crafted * recipe.outputCount}_${s.recipeKey}`)
          : SkillResult.failed("consume_failed");
      }
    }

    const added = giveOrAddItem(ctx.bot, recipe.output, recipe.outputCount);
    if (!added) {
      try {
        ctx.dimension.spawnItem(new ItemStack(recipe.output, recipe.outputCount), {
          x: ctx.bot.location.x,
          y: ctx.bot.location.y + 0.5,
          z: ctx.bot.location.z
        });
      } catch {
        return s.crafted > 0
          ? SkillResult.success(`crafted_${s.crafted * recipe.outputCount}_${s.recipeKey}`)
          : SkillResult.failed("inventory_full");
      }
    }

    s.crafted++;
    if (s.crafted >= s.targetCrafts) {
      return SkillResult.success(`crafted_${s.crafted * recipe.outputCount}_${s.recipeKey}`);
    }
    return SkillResult.running();
  },

  stop(ctx) {
    stopMoving(ctx);
  }
});

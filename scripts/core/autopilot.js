import { world } from "@minecraft/server";
import { dist, getInventoryCounts } from "./primitives.js";

export const AUTOPILOT_DEFAULTS = Object.freeze({
  NEARLY_FULL_EMPTY_SLOTS: 4,
  NEAR_BED_DIST: 32,
  LOW_FOOD_THRESHOLD: 4,
  HUNT_COUNT: 3,
  NIGHT_START_TICK: 12542,
  DAWN_TICK: 23460
});

const LOG_IDS = Object.freeze([
  "minecraft:oak_log",
  "minecraft:spruce_log",
  "minecraft:birch_log",
  "minecraft:jungle_log",
  "minecraft:acacia_log",
  "minecraft:dark_oak_log",
  "minecraft:mangrove_log",
  "minecraft:cherry_log",
  "minecraft:pale_oak_log"
]);

const PLANKS_IDS = Object.freeze([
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
]);

const COBBLE_IDS = Object.freeze([
  "minecraft:cobblestone",
  "minecraft:cobbled_deepslate",
  "minecraft:blackstone"
]);

const ESSENTIAL_TOOLS = Object.freeze([
  { suffix: "pickaxe", headReq: 3, sticksReq: 2 },
  { suffix: "axe", headReq: 3, sticksReq: 2 },
  { suffix: "sword", headReq: 2, sticksReq: 1 }
]);

// Safe edible vanilla foods (excludes poisonous/teleporting items)
const FOOD_IDS = new Set([
  "minecraft:enchanted_golden_apple",
  "minecraft:golden_apple",
  "minecraft:golden_carrot",
  "minecraft:cooked_beef",
  "minecraft:cooked_porkchop",
  "minecraft:cooked_mutton",
  "minecraft:cooked_salmon",
  "minecraft:cooked_chicken",
  "minecraft:cooked_rabbit",
  "minecraft:cooked_cod",
  "minecraft:rabbit_stew",
  "minecraft:mushroom_stew",
  "minecraft:beetroot_soup",
  "minecraft:pumpkin_pie",
  "minecraft:bread",
  "minecraft:baked_potato",
  "minecraft:honey_bottle",
  "minecraft:apple",
  "minecraft:carrot",
  "minecraft:sweet_berries",
  "minecraft:glow_berries",
  "minecraft:melon_slice",
  "minecraft:cookie",
  "minecraft:beetroot",
  "minecraft:beef",
  "minecraft:porkchop",
  "minecraft:potato",
  "minecraft:mutton",
  "minecraft:dried_kelp",
  "minecraft:salmon",
  "minecraft:cod",
  "minecraft:rabbit",
  "minecraft:chicken"
]);

function isValidPos(pos) {
  return Boolean(
    pos &&
      typeof pos.x === "number" &&
      typeof pos.y === "number" &&
      typeof pos.z === "number" &&
      Number.isFinite(pos.x) &&
      Number.isFinite(pos.y) &&
      Number.isFinite(pos.z)
  );
}

function getBotLocation(ctx) {
  try {
    const loc = ctx?.bot?.location;
    return isValidPos(loc) ? loc : null;
  } catch {
    return null;
  }
}

function readInventory(ctx) {
  if (ctx?.bot) {
    try {
      const container = ctx.bot.getComponent?.("minecraft:inventory")?.container;
      if (container) return getInventoryCounts(ctx.bot);
    } catch {}
  }
  return {
    counts: ctx?.sensors?.inventoryCounts ?? {},
    emptySlots: ctx?.sensors?.emptySlots ?? 36
  };
}

function countGroup(counts, ids) {
  let total = 0;
  for (const id of ids) {
    total += counts[id] ?? 0;
  }
  return total;
}

function hasToolWithSuffix(counts, suffix) {
  const ending = `_${suffix}`;
  for (const [id, amount] of Object.entries(counts)) {
    if (amount > 0 && id.endsWith(ending)) return true;
  }
  return false;
}

export function isNightTime(timeOfDayOverride = null) {
  let t = timeOfDayOverride;
  if (typeof t !== "number") {
    try {
      t = world.getTimeOfDay();
    } catch {
      return false;
    }
  }
  return t >= AUTOPILOT_DEFAULTS.NIGHT_START_TICK && t < AUTOPILOT_DEFAULTS.DAWN_TICK;
}

export function countFoodItems(counts) {
  if (!counts || typeof counts !== "object") return 0;
  let total = 0;
  for (const [id, amount] of Object.entries(counts)) {
    if (amount > 0 && FOOD_IDS.has(id)) {
      total += amount;
    }
  }
  return total;
}

/**
 * Picks the next virtualCraft recipe item (or prerequisite planks/stick/crafting_table)
 * needed to craft a missing pickaxe, axe, or sword using best available tier.
 */
export function findMissingToolCraft(counts, memory = null) {
  if (!counts || typeof counts !== "object") return null;

  const iron = counts["minecraft:iron_ingot"] ?? 0;
  const cobble = countGroup(counts, COBBLE_IDS);
  const planks = countGroup(counts, PLANKS_IDS);
  const logs = countGroup(counts, LOG_IDS);
  const sticks = counts["minecraft:stick"] ?? 0;
  const potentialPlanks = planks + logs * 4;
  const hasTableAccess =
    isValidPos(memory?.tablePos) || (counts["minecraft:crafting_table"] ?? 0) > 0;

  for (const { suffix, headReq, sticksReq } of ESSENTIAL_TOOLS) {
    if (hasToolWithSuffix(counts, suffix)) continue;

    const extraSticks = Math.max(0, sticksReq - sticks);
    const planksForSticks = extraSticks > 0 ? Math.ceil(extraSticks / 4) * 2 : 0;

    if (!hasTableAccess) {
      const tablePlanks = 4;
      const canCraftIron =
        iron >= headReq && potentialPlanks >= tablePlanks + planksForSticks;
      const canCraftStone =
        cobble >= headReq && potentialPlanks >= tablePlanks + planksForSticks;
      const canCraftWood =
        potentialPlanks >= tablePlanks + headReq + planksForSticks;

      if (canCraftIron || canCraftStone || canCraftWood) {
        if (planks >= 4) return "crafting_table";
        if (logs >= 1) return "planks";
      }
      continue;
    }

    // Best tier first: iron -> stone -> wooden
    if (iron >= headReq && potentialPlanks >= planksForSticks) {
      if (sticks >= sticksReq) return `iron_${suffix}`;
      if (planks >= 2) return "stick";
      if (logs >= 1) return "planks";
    }

    if (cobble >= headReq && potentialPlanks >= planksForSticks) {
      if (sticks >= sticksReq) return `stone_${suffix}`;
      if (planks >= 2) return "stick";
      if (logs >= 1) return "planks";
    }

    if (potentialPlanks >= headReq + planksForSticks) {
      if (planks >= headReq && sticks >= sticksReq) return `wooden_${suffix}`;
      if (sticks < sticksReq && planks >= 2) return "stick";
      if (logs >= 1) return "planks";
    }
  }

  return null;
}

/**
 * Deterministic 0-token decision layer evaluated before waking the AI brain.
 * Returns { skillId, args, reason } or null to escalate to Stage 1 (decisions.js).
 */
export function evaluateAutopilot(ctx, options = {}) {
  if (!ctx) return null;

  const blocked = options.blockedSkills;
  const isBlocked = (skillId) => {
    if (!blocked) return false;
    if (typeof blocked === "function") return Boolean(blocked(skillId));
    if (typeof blocked.has === "function") return blocked.has(skillId);
    return false;
  };

  const nearlyFullSlots =
    options.nearlyFullEmptySlots ?? AUTOPILOT_DEFAULTS.NEARLY_FULL_EMPTY_SLOTS;
  const nearBedDist = options.nearBedDist ?? AUTOPILOT_DEFAULTS.NEAR_BED_DIST;
  const lowFoodThreshold = options.lowFoodThreshold ?? AUTOPILOT_DEFAULTS.LOW_FOOD_THRESHOLD;
  const isIdle = options.isIdle ?? !ctx.activeSkill;

  const { counts, emptySlots } = readInventory(ctx);

  // 1. Pockets nearly full -> deposit to known chest, else drop clutter
  if (emptySlots <= nearlyFullSlots) {
    if (!isBlocked("chestInteract") && isValidPos(ctx.memory?.chestPos)) {
      return {
        skillId: "chestInteract",
        args: { mode: "deposit" },
        reason: "pockets_nearly_full"
      };
    }
    if (!isBlocked("trashCleanup")) {
      return {
        skillId: "trashCleanup",
        args: {},
        reason: "pockets_nearly_full_cleanup"
      };
    }
  }

  // 2. Nighttime + near bedPos -> sleepInBed
  if (
    !isBlocked("sleepInBed") &&
    isNightTime(options.timeOfDay) &&
    isValidPos(ctx.memory?.bedPos)
  ) {
    const botPos = getBotLocation(ctx);
    if (botPos && dist(botPos, ctx.memory.bedPos) <= nearBedDist) {
      return {
        skillId: "sleepInBed",
        args: {},
        reason: "night_near_bed"
      };
    }
  }

  // 3. Missing pickaxe/axe/sword + materials in inventory -> virtualCraft
  if (!isBlocked("virtualCraft")) {
    const craftItem = findMissingToolCraft(counts, ctx.memory);
    if (craftItem) {
      return {
        skillId: "virtualCraft",
        args: { item: craftItem, count: 1 },
        reason: `craft_${craftItem}`
      };
    }
  }

  // 4. Low food count + idle + daytime -> huntAnimal
  if (
    !isBlocked("huntAnimal") &&
    isIdle &&
    !isNightTime(options.timeOfDay) &&
    countFoodItems(counts) < lowFoodThreshold
  ) {
    return {
      skillId: "huntAnimal",
      args: { count: AUTOPILOT_DEFAULTS.HUNT_COUNT },
      reason: "low_food_idle"
    };
  }

  // 5. Escalate to Stage 1 (decisions.js)
  return null;
}

export default evaluateAutopilot;

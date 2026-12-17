import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import { getContainer, getHealth, selectItemMatching } from "../core/primitives.js";

const EAT_DURATION_TICKS = 34;

// Higher score = preferred vanilla food (excludes poisonous/teleporting items)
const FOOD_VALUES = Object.freeze({
  "minecraft:enchanted_golden_apple": 100,
  "minecraft:golden_apple": 95,
  "minecraft:golden_carrot": 90,
  "minecraft:cooked_beef": 85,
  "minecraft:cooked_porkchop": 85,
  "minecraft:cooked_mutton": 80,
  "minecraft:cooked_salmon": 78,
  "minecraft:cooked_chicken": 72,
  "minecraft:cooked_rabbit": 70,
  "minecraft:cooked_cod": 68,
  "minecraft:rabbit_stew": 66,
  "minecraft:mushroom_stew": 64,
  "minecraft:beetroot_soup": 62,
  "minecraft:pumpkin_pie": 60,
  "minecraft:bread": 58,
  "minecraft:baked_potato": 56,
  "minecraft:honey_bottle": 52,
  "minecraft:apple": 45,
  "minecraft:carrot": 40,
  "minecraft:sweet_berries": 32,
  "minecraft:glow_berries": 32,
  "minecraft:melon_slice": 30,
  "minecraft:cookie": 28,
  "minecraft:beetroot": 25,
  "minecraft:beef": 24,
  "minecraft:porkchop": 24,
  "minecraft:potato": 22,
  "minecraft:mutton": 22,
  "minecraft:dried_kelp": 20,
  "minecraft:salmon": 20,
  "minecraft:cod": 18,
  "minecraft:rabbit": 18,
  "minecraft:chicken": 15
});

const ALWAYS_EDIBLE = new Set([
  "minecraft:enchanted_golden_apple",
  "minecraft:golden_apple",
  "minecraft:honey_bottle"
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

function findBestFoodId(sensors, bot, onlyAlwaysEdible = false) {
  let bestId = null;
  let bestScore = -1;

  const counts = sensors?.inventoryCounts;
  if (counts && typeof counts === "object") {
    for (const [typeId, count] of Object.entries(counts)) {
      if (count <= 0) continue;
      if (onlyAlwaysEdible && !ALWAYS_EDIBLE.has(typeId)) continue;
      const score = FOOD_VALUES[typeId];
      if (score !== undefined && score > bestScore) {
        bestScore = score;
        bestId = typeId;
      }
    }
    if (bestId) return bestId;
  }

  try {
    const container = getContainer(bot);
    if (!container) return null;
    for (let i = 0; i < container.size; i++) {
      const item = container.getItem(i);
      if (!item) continue;
      if (onlyAlwaysEdible && !ALWAYS_EDIBLE.has(item.typeId)) continue;
      const score = FOOD_VALUES[item.typeId];
      if (score !== undefined && score > bestScore) {
        bestScore = score;
        bestId = item.typeId;
      }
    }
  } catch {
    return null;
  }

  return bestId;
}

function getSlotAmount(bot, slot, typeId) {
  try {
    const container = getContainer(bot);
    const item = container?.getItem(slot);
    if (!item || item.typeId !== typeId) return 0;
    return item.amount;
  } catch {
    return 0;
  }
}

function stopUsingSafe(bot) {
  try {
    bot.stopUsingItem();
  } catch {}
}

export default defineSkill({
  id: "autoEat",
  category: "reflex",
  priority: SkillPriority.REFLEX_HIGH,
  interruptible: true,
  isReflex: true,
  description: "Eats highest-value vanilla food when health drops below 70%.",

  canRun(ctx) {
    if (!isBotValid(ctx?.bot)) return false;
    const hp = ctx.sensors?.hp ?? getHealth(ctx.bot).current;
    const maxHp = ctx.sensors?.maxHp ?? getHealth(ctx.bot).max;
    if (!(maxHp > 0) || hp >= maxHp * 0.7) return false;
    return findBestFoodId(ctx.sensors, ctx.bot) !== null;
  },

  start(ctx) {
    const state = ctx.skillState;
    state.foodId = findBestFoodId(ctx.sensors, ctx.bot);
    state.slot = -1;
    state.startTick = ctx.tick;
    state.using = false;
    state.initialAmount = 0;

    if (!state.foodId) return;

    try {
      ctx.bot.isSprinting = false;
    } catch {}

    state.slot = selectItemMatching(ctx.bot, (id) => id === state.foodId);
    if (state.slot === -1) return;

    state.initialAmount = getSlotAmount(ctx.bot, state.slot, state.foodId);

    try {
      const started = ctx.bot.useItemInSlot(state.slot);
      if (started !== false) {
        state.using = true;
        state.startTick = ctx.tick;
      } else {
        // Fallback to always-edible items (e.g., golden apple) if hunger is full
        const fallbackId = findBestFoodId(ctx.sensors, ctx.bot, true);
        if (fallbackId && fallbackId !== state.foodId) {
          const fallbackSlot = selectItemMatching(ctx.bot, (id) => id === fallbackId);
          if (fallbackSlot !== -1 && ctx.bot.useItemInSlot(fallbackSlot) !== false) {
            state.foodId = fallbackId;
            state.slot = fallbackSlot;
            state.initialAmount = getSlotAmount(ctx.bot, fallbackSlot, fallbackId);
            state.using = true;
            state.startTick = ctx.tick;
          }
        }
      }
    } catch {
      state.using = false;
    }
  },

  tick(ctx) {
    if (!isBotValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.foodId || state.slot === -1) {
      return SkillResult.failed("no_food");
    }

    if (!state.using) {
      return SkillResult.failed("cannot_eat");
    }

    try {
      ctx.bot.isSprinting = false;
      ctx.bot.selectedSlotIndex = state.slot;
    } catch {}

    const elapsed = ctx.tick - state.startTick;
    const currentAmount = getSlotAmount(ctx.bot, state.slot, state.foodId);

    // Item stack decreased after realistic eating time -> finished consuming
    if (elapsed >= 20 && currentAmount < state.initialAmount) {
      stopUsingSafe(ctx.bot);
      state.using = false;
      return SkillResult.success(`ate ${state.foodId}`);
    }

    if (elapsed >= EAT_DURATION_TICKS) {
      stopUsingSafe(ctx.bot);
      state.using = false;
      return SkillResult.success(`ate ${state.foodId}`);
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) stopUsingSafe(ctx.bot);
    if (ctx?.skillState) ctx.skillState.using = false;
  }
});

import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import {
  getContainer,
  getHealth,
  getHunger,
  isEntityValid,
  selectItemMatching
} from "../core/primitives.js";

const EAT_DURATION_TICKS = 34;
const CRITICAL_HP_RATIO = 0.35;
const LOW_HP_RATIO = 0.7;
const HUNGER_EAT_THRESHOLD = 16;
const SUCCESS_COOLDOWN_TICKS = 60;
const FAIL_COOLDOWN_TICKS = 40;
const MAX_COOLDOWN_ENTRIES = 64;

// Higher score = preferred regular vanilla food (excludes golden apples & poisonous/teleporting items)
const REGULAR_FOOD_VALUES = Object.freeze({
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

// Conserved for critical HP (<= 35%) or when zero regular food exists while hungry
const EMERGENCY_FOOD_VALUES = Object.freeze({
  "minecraft:enchanted_golden_apple": 100,
  "minecraft:golden_apple": 95,
  "minecraft:honey_bottle": 52
});

const ALWAYS_EDIBLE = new Set([
  "minecraft:enchanted_golden_apple",
  "minecraft:golden_apple",
  "minecraft:honey_bottle"
]);

const cooldownUntilByBot = new Map();

function getBotKey(ctx) {
  return ctx?.id ?? ctx?.bot?.id ?? "default";
}

function setCooldown(ctx, durationTicks) {
  const botKey = getBotKey(ctx);
  if (!cooldownUntilByBot.has(botKey) && cooldownUntilByBot.size >= MAX_COOLDOWN_ENTRIES) {
    const oldestKey = cooldownUntilByBot.keys().next().value;
    cooldownUntilByBot.delete(oldestKey);
  }
  cooldownUntilByBot.set(botKey, (ctx?.tick ?? 0) + durationTicks);
}

function readVitals(ctx) {
  let hp = ctx.sensors?.hp;
  let maxHp = ctx.sensors?.maxHp;
  if (typeof hp !== "number" || typeof maxHp !== "number") {
    const h = getHealth(ctx.bot);
    if (typeof hp !== "number") hp = h.current;
    if (typeof maxHp !== "number") maxHp = h.max;
  }
  const hunger = ctx.sensors?.hunger ?? getHunger(ctx.bot).current;
  return { hp, maxHp, hunger };
}

function findBestInTable(sensors, bot, valueTable, predicate = null) {
  let bestId = null;
  let bestScore = -1;

  const container = getContainer(bot);
  if (container) {
    try {
      for (let i = 0; i < container.size; i++) {
        const item = container.getItem(i);
        if (!item) continue;
        if (predicate && !predicate(item.typeId)) continue;
        const score = valueTable[item.typeId];
        if (score !== undefined && score > bestScore) {
          bestScore = score;
          bestId = item.typeId;
        }
      }
      return bestId;
    } catch {
      return null;
    }
  }

  const counts = sensors?.inventoryCounts;
  if (counts && typeof counts === "object") {
    for (const [typeId, count] of Object.entries(counts)) {
      if (count <= 0) continue;
      if (predicate && !predicate(typeId)) continue;
      const score = valueTable[typeId];
      if (score !== undefined && score > bestScore) {
        bestScore = score;
        bestId = typeId;
      }
    }
  }

  return bestId;
}

function findFallbackEmergencyFood(sensors, bot) {
  // Prefer honey bottle over golden apples when falling back purely for hunger
  const honey = findBestInTable(sensors, bot, EMERGENCY_FOOD_VALUES, (id) => id === "minecraft:honey_bottle");
  if (honey) return honey;
  return findBestInTable(sensors, bot, EMERGENCY_FOOD_VALUES);
}

function chooseFoodId(ctx, hp, maxHp, hunger) {
  const isCritical = hp <= maxHp * CRITICAL_HP_RATIO;
  const isLowHp = hp < maxHp * LOW_HP_RATIO;

  if (isCritical) {
    const emergencyId = findBestInTable(ctx.sensors, ctx.bot, EMERGENCY_FOOD_VALUES, (id) =>
      ALWAYS_EDIBLE.has(id)
    );
    if (emergencyId) return emergencyId;
    if (hunger < 20) {
      return findBestInTable(ctx.sensors, ctx.bot, REGULAR_FOOD_VALUES);
    }
    return null;
  }

  if (hunger <= HUNGER_EAT_THRESHOLD || (isLowHp && hunger < 20)) {
    const regularId = findBestInTable(ctx.sensors, ctx.bot, REGULAR_FOOD_VALUES);
    if (regularId) return regularId;
    if (hunger < 20) {
      return findFallbackEmergencyFood(ctx.sensors, ctx.bot);
    }
  }

  return null;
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
  description: "Eats regular food when hungry or injured, conserving golden apples for critical HP.",

  canRun(ctx) {
    if (!isEntityValid(ctx?.bot)) return false;

    const botKey = getBotKey(ctx);
    if (ctx.tick < (cooldownUntilByBot.get(botKey) ?? -1)) return false;

    const { hp, maxHp, hunger } = readVitals(ctx);
    if (!(maxHp > 0)) return false;

    return chooseFoodId(ctx, hp, maxHp, hunger) !== null;
  },

  start(ctx) {
    const state = ctx.skillState;
    const { hp, maxHp, hunger } = readVitals(ctx);
    const isCritical = maxHp > 0 && hp <= maxHp * CRITICAL_HP_RATIO;

    state.foodId = maxHp > 0 ? chooseFoodId(ctx, hp, maxHp, hunger) : null;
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
    if (state.initialAmount <= 0) return;

    try {
      const started = ctx.bot.useItemInSlot(state.slot);
      if (started !== false) {
        state.using = true;
        state.startTick = ctx.tick;
      } else if (isCritical) {
        // Only fall back to always-edible emergency items when HP is critical
        const fallbackId = findBestInTable(ctx.sensors, ctx.bot, EMERGENCY_FOOD_VALUES, (id) =>
          ALWAYS_EDIBLE.has(id)
        );
        if (fallbackId && fallbackId !== state.foodId) {
          const fallbackSlot = selectItemMatching(ctx.bot, (id) => id === fallbackId);
          if (fallbackSlot !== -1 && ctx.bot.useItemInSlot(fallbackSlot) !== false) {
            state.foodId = fallbackId;
            state.slot = fallbackSlot;
            state.initialAmount = getSlotAmount(ctx.bot, fallbackSlot, fallbackId);
            state.using = state.initialAmount > 0;
            state.startTick = ctx.tick;
          }
        }
      }
    } catch {
      state.using = false;
    }
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.foodId || state.slot === -1) {
      setCooldown(ctx, FAIL_COOLDOWN_TICKS);
      return SkillResult.failed("no_food");
    }

    if (!state.using) {
      setCooldown(ctx, FAIL_COOLDOWN_TICKS);
      return SkillResult.failed("cannot_eat");
    }

    try {
      ctx.bot.isSprinting = false;
      ctx.bot.selectedSlotIndex = state.slot;
    } catch {}

    const elapsed = ctx.tick - state.startTick;
    const currentAmount = getSlotAmount(ctx.bot, state.slot, state.foodId);

    // Verified consumption: item stack decreased (or honey bottle turned into glass bottle)
    if (elapsed >= 1 && currentAmount < state.initialAmount) {
      stopUsingSafe(ctx.bot);
      state.using = false;
      setCooldown(ctx, SUCCESS_COOLDOWN_TICKS);
      return SkillResult.success(`ate ${state.foodId}`);
    }

    if (elapsed >= EAT_DURATION_TICKS) {
      stopUsingSafe(ctx.bot);
      state.using = false;
      setCooldown(ctx, FAIL_COOLDOWN_TICKS);
      return SkillResult.failed("did_not_consume");
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) stopUsingSafe(ctx.bot);
    if (ctx?.skillState) ctx.skillState.using = false;
  }
});

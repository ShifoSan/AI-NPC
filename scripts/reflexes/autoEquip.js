import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import { EquipmentSlot, equipArmorSlot, getContainer } from "../core/primitives.js";

const CHECK_INTERVAL_TICKS = 40;
const SHIELD_ID = "minecraft:shield";

const ARMOR_SLOTS = [
  EquipmentSlot.Head,
  EquipmentSlot.Chest,
  EquipmentSlot.Legs,
  EquipmentSlot.Feet
];

const ARMOR_SCORES = Object.freeze({
  [EquipmentSlot.Head]: Object.freeze({
    "minecraft:leather_helmet": 10,
    "minecraft:golden_helmet": 20,
    "minecraft:chainmail_helmet": 30,
    "minecraft:turtle_helmet": 35,
    "minecraft:iron_helmet": 40,
    "minecraft:diamond_helmet": 50,
    "minecraft:netherite_helmet": 60
  }),
  [EquipmentSlot.Chest]: Object.freeze({
    "minecraft:leather_chestplate": 10,
    "minecraft:golden_chestplate": 20,
    "minecraft:chainmail_chestplate": 30,
    "minecraft:iron_chestplate": 40,
    "minecraft:diamond_chestplate": 50,
    "minecraft:netherite_chestplate": 60
  }),
  [EquipmentSlot.Legs]: Object.freeze({
    "minecraft:leather_leggings": 10,
    "minecraft:golden_leggings": 20,
    "minecraft:chainmail_leggings": 30,
    "minecraft:iron_leggings": 40,
    "minecraft:diamond_leggings": 50,
    "minecraft:netherite_leggings": 60
  }),
  [EquipmentSlot.Feet]: Object.freeze({
    "minecraft:leather_boots": 10,
    "minecraft:golden_boots": 20,
    "minecraft:chainmail_boots": 30,
    "minecraft:iron_boots": 40,
    "minecraft:diamond_boots": 50,
    "minecraft:netherite_boots": 60
  })
});

const lastCheckByBot = new Map();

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

function getArmorScore(slotName, typeId) {
  if (!typeId) return 0;
  return ARMOR_SCORES[slotName]?.[typeId] ?? 0;
}

function findBestUpgrades(bot) {
  const upgrades = [];
  let container;
  let equippable;

  try {
    container = getContainer(bot);
    equippable = bot.getComponent("minecraft:equippable");
  } catch {
    return upgrades;
  }
  if (!container || !equippable) return upgrades;

  for (const slotName of ARMOR_SLOTS) {
    let currentScore = 0;
    try {
      const current = equippable.getEquipment(slotName);
      currentScore = getArmorScore(slotName, current?.typeId);
    } catch {
      continue;
    }

    let bestSlotIndex = -1;
    let bestScore = currentScore;

    for (let i = 0; i < container.size; i++) {
      const item = container.getItem(i);
      if (!item) continue;
      const score = getArmorScore(slotName, item.typeId);
      if (score > bestScore) {
        bestScore = score;
        bestSlotIndex = i;
      }
    }

    if (bestSlotIndex !== -1) {
      upgrades.push({ slotName, itemSlotIndex: bestSlotIndex });
    }
  }

  // Equip shield into offhand only if offhand is empty
  try {
    const offhand = equippable.getEquipment(EquipmentSlot.Offhand);
    if (!offhand) {
      for (let i = 0; i < container.size; i++) {
        const item = container.getItem(i);
        if (item?.typeId === SHIELD_ID) {
          upgrades.push({ slotName: EquipmentSlot.Offhand, itemSlotIndex: i });
          break;
        }
      }
    }
  } catch {}

  return upgrades;
}

export default defineSkill({
  id: "autoEquip",
  category: "reflex",
  priority: SkillPriority.REFLEX_NORMAL,
  interruptible: true,
  isReflex: true,
  description: "Checks inventory every 40 ticks to equip strictly better armor and an offhand shield.",

  canRun(ctx) {
    if (!isBotValid(ctx?.bot)) return false;

    const botKey = ctx.id ?? ctx.bot.id ?? "default";
    const lastCheck = lastCheckByBot.get(botKey) ?? -CHECK_INTERVAL_TICKS;
    if (ctx.tick >= lastCheck && ctx.tick - lastCheck < CHECK_INTERVAL_TICKS) {
      return false;
    }

    if (lastCheckByBot.size > 64) lastCheckByBot.clear();
    lastCheckByBot.set(botKey, ctx.tick);

    return findBestUpgrades(ctx.bot).length > 0;
  },

  start(ctx) {
    ctx.skillState.equipped = [];
  },

  tick(ctx) {
    if (!isBotValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const upgrades = findBestUpgrades(ctx.bot);
    if (upgrades.length === 0) {
      return SkillResult.failed("no_upgrades");
    }

    const equipped = [];
    for (const { slotName, itemSlotIndex } of upgrades) {
      try {
        if (equipArmorSlot(ctx.bot, slotName, itemSlotIndex)) {
          equipped.push(slotName);
        }
      } catch {}
    }

    if (equipped.length === 0) {
      return SkillResult.failed("equip_failed");
    }

    return SkillResult.success(`equipped ${equipped.join(",")}`);
  },

  stop() {}
});

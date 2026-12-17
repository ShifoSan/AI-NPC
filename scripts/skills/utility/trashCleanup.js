import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  getContainer,
  getInventoryCounts,
  stopMoving
} from "../../core/primitives.js";

const LOW_SLOT_THRESHOLD = 4;
const TARGET_EMPTY_SLOTS = 6;

const PROTECTED_SUFFIXES = [
  "_pickaxe",
  "_axe",
  "_shovel",
  "_hoe",
  "_sword",
  "_helmet",
  "_chestplate",
  "_leggings",
  "_boots",
  "_ore",
  "_ingot",
  "_log",
  "_planks",
  "_wood",
  "_bed"
];

const PROTECTED_PREFIXES = ["minecraft:raw_", "minecraft:cooked_"];

const PROTECTED_EXACT = new Set([
  "minecraft:bow",
  "minecraft:crossbow",
  "minecraft:shield",
  "minecraft:arrow",
  "minecraft:stick",
  "minecraft:crafting_table",
  "minecraft:furnace",
  "minecraft:chest",
  "minecraft:torch",
  "minecraft:coal",
  "minecraft:charcoal",
  "minecraft:diamond",
  "minecraft:emerald",
  "minecraft:redstone",
  "minecraft:lapis_lazuli",
  "minecraft:iron_nugget",
  "minecraft:gold_nugget",
  "minecraft:bread",
  "minecraft:apple",
  "minecraft:golden_apple",
  "minecraft:carrot",
  "minecraft:golden_carrot",
  "minecraft:potato",
  "minecraft:baked_potato",
  "minecraft:beef",
  "minecraft:porkchop",
  "minecraft:chicken",
  "minecraft:mutton",
  "minecraft:rabbit",
  "minecraft:cod",
  "minecraft:salmon",
  "minecraft:melon_slice",
  "minecraft:sweet_berries",
  "minecraft:wheat",
  "minecraft:water_bucket",
  "minecraft:totem_of_undying"
];

const PROTECTED_SET = new Set(PROTECTED_EXACT);

// Clutter items and max amount to retain in inventory (0 = drop all)
const CLUTTER_KEEP_LIMITS = {
  "minecraft:rotten_flesh": 0,
  "minecraft:wheat_seeds": 0,
  "minecraft:pumpkin_seeds": 0,
  "minecraft:melon_seeds": 0,
  "minecraft:beetroot_seeds": 0,
  "minecraft:torchflower_seeds": 0,
  "minecraft:poisonous_potato": 0,
  "minecraft:spider_eye": 0,
  "minecraft:gravel": 0,
  "minecraft:flint": 0,
  "minecraft:coarse_dirt": 0,
  "minecraft:deadbush": 0,
  "minecraft:short_grass": 0,
  "minecraft:tallgrass": 0,
  "minecraft:fern": 0,
  "minecraft:poppy": 0,
  "minecraft:dandelion": 0,
  "minecraft:yellow_flower": 0,
  "minecraft:red_flower": 0,
  "minecraft:andesite": 0,
  "minecraft:diorite": 0,
  "minecraft:granite": 0,
  "minecraft:tuff": 0,
  "minecraft:netherrack": 0,
  "minecraft:dirt": 32,
  "minecraft:sand": 16,
  "minecraft:cobblestone": 64
};

function isProtectedItem(typeId) {
  if (PROTECTED_SET.has(typeId)) return true;
  for (const prefix of PROTECTED_PREFIXES) {
    if (typeId.startsWith(prefix)) return true;
  }
  for (const suffix of PROTECTED_SUFFIXES) {
    if (typeId.endsWith(suffix)) return true;
  }
  return false;
}

function findNextTrashSlot(container) {
  const seen = {};
  for (let i = 0; i < container.size; i++) {
    const item = container.getItem(i);
    if (!item || isProtectedItem(item.typeId)) continue;
    if (!(item.typeId in CLUTTER_KEEP_LIMITS)) continue;

    const keepLimit = CLUTTER_KEEP_LIMITS[item.typeId];
    const prior = seen[item.typeId] ?? 0;
    seen[item.typeId] = prior + item.amount;

    if (prior >= keepLimit) return i;
  }
  return -1;
}

export default defineSkill({
  id: "trashCleanup",
  category: "utility",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  description: "Drops low-value clutter when inventory has 4 or fewer empty slots.",

  canRun(ctx) {
    if ((ctx.sensors?.emptySlots ?? 36) <= LOW_SLOT_THRESHOLD) return true;
    return getInventoryCounts(ctx.bot).emptySlots <= LOW_SLOT_THRESHOLD;
  },

  start(ctx) {
    stopMoving(ctx);
    ctx.skillState = {
      droppedStacks: 0,
      attemptsOnSlot: 0,
      lastSlot: -1
    };
  },

  tick(ctx) {
    const s = ctx.skillState;
    const container = getContainer(ctx.bot);
    if (!container) return SkillResult.failed("no_container");

    const { emptySlots } = getInventoryCounts(ctx.bot);
    if (s.droppedStacks === 0 && emptySlots > LOW_SLOT_THRESHOLD) {
      return SkillResult.success("inventory_has_space");
    }
    if (s.droppedStacks > 0 && emptySlots >= TARGET_EMPTY_SLOTS) {
      return SkillResult.success(`dropped_${s.droppedStacks}_clutter_stacks`);
    }

    const slot = findNextTrashSlot(container);
    if (slot === -1) {
      return s.droppedStacks > 0
        ? SkillResult.success(`dropped_${s.droppedStacks}_clutter_stacks`)
        : SkillResult.failed("no_trash_to_drop");
    }

    const itemBefore = container.getItem(slot);
    if (!itemBefore) return SkillResult.running();

    // Move to hotbar slot 0 if in main inventory, then drop
    let hotbarSlot = slot;
    if (slot >= 9) {
      container.swapItems(slot, 0, container);
      hotbarSlot = 0;
    }

    try {
      ctx.bot.selectedSlotIndex = hotbarSlot;
      ctx.bot.dropSelectedItem();
    } catch {
      return SkillResult.failed("drop_failed");
    }

    // Fallback if dropSelectedItem only dropped 1 item from a large stack
    const itemAfter = container.getItem(hotbarSlot);
    if (itemAfter && itemAfter.typeId === itemBefore.typeId) {
      if (s.lastSlot === hotbarSlot) {
        s.attemptsOnSlot++;
      } else {
        s.lastSlot = hotbarSlot;
        s.attemptsOnSlot = 1;
      }

      if (s.attemptsOnSlot >= 2) {
        try {
          const dropPos = {
            x: ctx.bot.location.x,
            y: ctx.bot.location.y + 1,
            z: ctx.bot.location.z
          };
          ctx.dimension.spawnItem(itemAfter, dropPos);
          container.setItem(hotbarSlot, undefined);
          s.droppedStacks++;
          s.attemptsOnSlot = 0;
        } catch {}
      }
    } else {
      s.droppedStacks++;
      s.attemptsOnSlot = 0;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    stopMoving(ctx);
  }
});

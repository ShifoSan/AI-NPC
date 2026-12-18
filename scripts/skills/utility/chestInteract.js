import { ItemStack } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  findAdjacentStandablePos,
  floorPos,
  getBlockSafe,
  getContainer,
  isEntityValid,
  lookAtPos,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const SCAN_RADIUS = 10;
const SCAN_Y_RANGE = 3;
const MAX_BLOCKS_PER_TICK = 20;
const INTERACT_RANGE = 3.5;
const NAV_TIMEOUT_TICKS = 240;

const ESSENTIAL_SUFFIXES = [
  "_pickaxe",
  "_axe",
  "_shovel",
  "_hoe",
  "_sword",
  "_helmet",
  "_chestplate",
  "_leggings",
  "_boots"
];

const ESSENTIAL_EXACT = new Set([
  "minecraft:bow",
  "minecraft:crossbow",
  "minecraft:shield",
  "minecraft:arrow",
  "minecraft:totem_of_undying",
  "minecraft:water_bucket"
]);

const KEEP_CAPS = {
  "minecraft:torch": 16,
  "minecraft:cooked_beef": 16,
  "minecraft:cooked_porkchop": 16,
  "minecraft:cooked_chicken": 16,
  "minecraft:cooked_mutton": 16,
  "minecraft:cooked_cod": 16,
  "minecraft:cooked_salmon": 16,
  "minecraft:bread": 16,
  "minecraft:baked_potato": 16,
  "minecraft:apple": 16,
  "minecraft:golden_apple": 8,
  "minecraft:cobblestone": 32,
  "minecraft:oak_planks": 16
};

function normalizeItemId(raw) {
  if (!raw || typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return clean.includes(":") ? clean : `minecraft:${clean}`;
}

function isEssentialItem(typeId) {
  if (ESSENTIAL_EXACT.has(typeId)) return true;
  for (const suffix of ESSENTIAL_SUFFIXES) {
    if (typeId.endsWith(suffix)) return true;
  }
  return false;
}

function isChestBlock(block) {
  return (
    block?.typeId === "minecraft:chest" ||
    block?.typeId === "minecraft:trapped_chest" ||
    block?.typeId === "minecraft:barrel"
  );
}

function sameBlockPos(a, b) {
  if (!a || !b) return false;
  const fa = floorPos(a);
  const fb = floorPos(b);
  return fa.x === fb.x && fa.y === fb.y && fa.z === fb.z;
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

const CHEST_OFFSETS = buildScanOffsets(SCAN_RADIUS, SCAN_Y_RANGE);

function transferSlot(srcContainer, dstContainer, slotIndex, amount) {
  const item = srcContainer.getItem(slotIndex);
  if (!item || amount <= 0) return 0;

  const take = Math.min(item.amount, amount);
  const stack =
    typeof item.clone === "function"
      ? item.clone()
      : new ItemStack(item.typeId, take);
  stack.amount = take;

  const leftover = dstContainer.addItem(stack);
  const moved = take - (leftover?.amount ?? 0);
  if (moved <= 0) return 0;

  if (moved >= item.amount) {
    srcContainer.setItem(slotIndex, undefined);
  } else {
    item.amount -= moved;
    srcContainer.setItem(slotIndex, item);
  }
  return moved;
}

function depositSurplus(botContainer, chestContainer, filterItem, maxCount) {
  const kept = {};
  let totalMoved = 0;
  let remainingLimit = maxCount ?? Infinity;

  for (let i = 0; i < botContainer.size && remainingLimit > 0; i++) {
    const item = botContainer.getItem(i);
    if (!item) continue;

    if (filterItem) {
      if (item.typeId !== filterItem) continue;
      const moved = transferSlot(botContainer, chestContainer, i, remainingLimit);
      totalMoved += moved;
      remainingLimit -= moved;
      continue;
    }

    if (isEssentialItem(item.typeId)) continue;

    const cap = KEEP_CAPS[item.typeId] ?? 0;
    const alreadyKept = kept[item.typeId] ?? 0;
    const keepHere = Math.max(0, Math.min(item.amount, cap - alreadyKept));
    kept[item.typeId] = alreadyKept + keepHere;

    const surplus = item.amount - keepHere;
    if (surplus <= 0) continue;

    const moved = transferSlot(botContainer, chestContainer, i, Math.min(surplus, remainingLimit));
    totalMoved += moved;
    remainingLimit -= moved;
  }
  return totalMoved;
}

function withdrawItems(botContainer, chestContainer, targetId, targetCount) {
  let remaining = targetCount;
  let totalMoved = 0;
  let foundAny = false;

  for (let i = 0; i < chestContainer.size && remaining > 0; i++) {
    const item = chestContainer.getItem(i);
    if (!item || item.typeId !== targetId) continue;
    foundAny = true;

    const moved = transferSlot(chestContainer, botContainer, i, remaining);
    totalMoved += moved;
    remaining -= moved;
    if (moved === 0) break;
  }
  return { totalMoved, foundAny };
}

export default defineSkill({
  id: "chestInteract",
  category: "utility",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  description: "Deposits surplus items into or withdraws requested items from a home or nearby chest.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx.bot)) return false;
    const mode = args?.mode ?? "deposit";
    if (mode === "withdraw" && !args?.item) return false;
    return true;
  },

  start(ctx, args) {
    const mode = args?.mode === "withdraw" ? "withdraw" : "deposit";
    ctx.skillState = {
      mode,
      item: normalizeItemId(args?.item),
      count: args?.count ? Math.max(1, Number(args.count)) : null,
      phase: "find_chest",
      chestPos: null,
      approachPos: null,
      approachChecked: false,
      scanOrigin: floorPos(ctx.bot.location),
      scanCursor: 0,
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
    if (s.mode === "withdraw" && !s.item) {
      return SkillResult.failed("no_item_specified");
    }

    // Step 1: Check memory.chestPos, then incremental scan <= 20 blocks/tick
    if (s.phase === "find_chest") {
      let checked = 0;
      if (ctx.memory?.chestPos) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) return SkillResult.running();
        const memBlock = getBlockSafe(ctx.dimension, ctx.memory.chestPos);
        checked++;
        ctx.budget?.consumeScan?.(1);
        if (isChestBlock(memBlock)) {
          s.chestPos = floorPos(ctx.memory.chestPos);
          s.approachPos = null;
          s.approachChecked = false;
          s.navStartTick = ctx.tick;
          s.phase = "move";
          return SkillResult.running();
        }
        ctx.memory.chestPos = null;
      }

      while (s.scanCursor < CHEST_OFFSETS.length && checked < MAX_BLOCKS_PER_TICK) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) break;
        const off = CHEST_OFFSETS[s.scanCursor++];
        const pos = {
          x: s.scanOrigin.x + off.dx,
          y: s.scanOrigin.y + off.dy,
          z: s.scanOrigin.z + off.dz
        };
        checked++;
        ctx.budget?.consumeScan?.(1);

        const block = getBlockSafe(ctx.dimension, pos);
        if (isChestBlock(block)) {
          s.chestPos = pos;
          s.approachPos = null;
          s.approachChecked = false;
          if (ctx.memory) ctx.memory.chestPos = { ...pos };
          s.navStartTick = ctx.tick;
          s.phase = "move";
          return SkillResult.running();
        }
      }

      if (s.scanCursor < CHEST_OFFSETS.length) return SkillResult.running();
      return SkillResult.failed("no_chest");
    }

    // Step 2: Walk to chest
    if (s.phase === "move") {
      const chestBlock = getBlockSafe(ctx.dimension, s.chestPos);
      if (!isChestBlock(chestBlock)) {
        if (ctx.memory && sameBlockPos(ctx.memory.chestPos, s.chestPos)) {
          ctx.memory.chestPos = null;
        }
        stopMoving(ctx);
        return SkillResult.failed("chest_missing");
      }

      if (dist(ctx.bot.location, s.chestPos) <= INTERACT_RANGE) {
        stopMoving(ctx);
        lookAtPos(ctx, s.chestPos);
        s.phase = "transfer";
        return SkillResult.running();
      }

      if (!s.approachChecked) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) return SkillResult.running();
        s.approachPos = findAdjacentStandablePos(ctx, s.chestPos, 18);
        s.approachChecked = true;
      }

      if (ctx.tick - s.navStartTick > NAV_TIMEOUT_TICKS) {
        stopMoving(ctx);
        return SkillResult.failed("nav_timeout");
      }

      if (ctx.tick - s.lastNavTick >= 15) {
        navigateTo(ctx, s.approachPos ?? s.chestPos, 1.0);
        s.lastNavTick = ctx.tick;
      }
      return SkillResult.running();
    }

    // Step 3: Access container and transfer
    const chestBlock = getBlockSafe(ctx.dimension, s.chestPos);
    if (!isChestBlock(chestBlock)) {
      if (ctx.memory && sameBlockPos(ctx.memory.chestPos, s.chestPos)) {
        ctx.memory.chestPos = null;
      }
      return SkillResult.failed("chest_missing");
    }

    const chestContainer = chestBlock.getComponent("minecraft:inventory")?.container ?? null;
    const botContainer = getContainer(ctx.bot);
    if (!chestContainer || !botContainer) return SkillResult.failed("no_container");

    if (s.mode === "deposit") {
      const moved = depositSurplus(botContainer, chestContainer, s.item, s.count);
      if (moved === 0) return SkillResult.failed("nothing_deposited");
      return SkillResult.success(`deposited_${moved}_items`);
    }

    const { totalMoved, foundAny } = withdrawItems(
      botContainer,
      chestContainer,
      s.item,
      s.count ?? 1
    );
    if (totalMoved === 0) {
      return SkillResult.failed(foundAny ? "inventory_full" : "item_not_in_chest");
    }
    return SkillResult.success(`withdrew_${totalMoved}_${s.item}`);
  },

  stop(ctx) {
    stopMoving(ctx);
  }
});

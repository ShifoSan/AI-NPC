import { EquipmentSlot, ItemStack, system } from "@minecraft/server";

const WARN_THROTTLE_TICKS = 100;
const lastWarnTick = new Map();

export function clampSpeed(speed = 1.0) {
  if (typeof speed !== "number" || !Number.isFinite(speed)) return 1.0;
  return Math.max(0.05, Math.min(1.0, speed));
}

function warnThrottled(key, err) {
  try {
    const tick = typeof system?.currentTick === "number" ? system.currentTick : 0;
    const prev = lastWarnTick.get(key);
    if (prev !== undefined && tick >= prev && tick - prev < WARN_THROTTLE_TICKS) return;
    lastWarnTick.set(key, tick);
    const msg = err?.message ?? String(err);
    console.warn(`[AI-NPC][primitives:${key}] ${msg}`);
  } catch {}
}

export function distSq(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

export function dist(a, b) {
  return Math.sqrt(distSq(a, b));
}

export function floorPos(pos) {
  return {
    x: Math.floor(pos.x),
    y: Math.floor(pos.y),
    z: Math.floor(pos.z)
  };
}

/**
 * Translates world Vector3 to GameTest-local Vector3 when spawned via GameTest.
 */
function toSimPos(ctx, worldPos, isBlock = false) {
  if (!ctx.test) return worldPos;
  if (isBlock && typeof ctx.test.relativeBlockLocation === "function") {
    return ctx.test.relativeBlockLocation(floorPos(worldPos));
  }
  if (typeof ctx.test.relativeLocation === "function") {
    return ctx.test.relativeLocation(worldPos);
  }
  return worldPos;
}

function isBlockSolid(block) {
  if (!block) return false;
  if (typeof block.isSolid === "boolean") return block.isSolid;
  return !block.isAir && !block.isLiquid;
}

/**
 * Checks 1 block ahead along the horizontal vector to worldPos at feet height.
 * Jumps if that block is solid and the two blocks above it are non-solid.
 */
function tryStepUpLedge(ctx, worldPos) {
  try {
    const bot = ctx?.bot;
    if (!bot || !worldPos || bot.isOnGround === false) return false;
    const botPos = bot.location;
    const dimension = ctx.dimension ?? bot.dimension;
    if (!botPos || !dimension) return false;

    const dx = worldPos.x - botPos.x;
    const dz = worldPos.z - botPos.z;
    const horizDist = Math.hypot(dx, dz);
    if (horizDist < 0.05) return false;

    const checkX = Math.floor(botPos.x + dx / horizDist);
    const checkY = Math.floor(botPos.y);
    const checkZ = Math.floor(botPos.z + dz / horizDist);

    const ahead = getBlockSafe(dimension, { x: checkX, y: checkY, z: checkZ });
    if (!isBlockSolid(ahead)) return false;

    const above1 = getBlockSafe(dimension, { x: checkX, y: checkY + 1, z: checkZ });
    const above2 = getBlockSafe(dimension, { x: checkX, y: checkY + 2, z: checkZ });
    if (above1 && above2 && !isBlockSolid(above1) && !isBlockSolid(above2)) {
      bot.jump();
      return true;
    }
    return false;
  } catch (err) {
    warnThrottled("ledgeJump", err);
    return false;
  }
}

function isNavResultUsable(nav) {
  if (!nav) return false;
  if (nav.isFullPath === false && (!Array.isArray(nav.path) || nav.path.length === 0)) {
    return false;
  }
  return true;
}

export function steerToward(ctx, worldPos, speed = 1.0) {
  if (!ctx?.bot || !worldPos) return;
  const clamped = clampSpeed(speed);
  lookAtPos(ctx, worldPos);
  try {
    ctx.bot.moveRelative(0, 1, clamped);
  } catch (err) {
    warnThrottled("steerToward", err);
  }
  tryStepUpLedge(ctx, worldPos);
}

export function moveDirectTo(ctx, worldPos, speed = 1.0) {
  if (!ctx?.bot || !worldPos) return;
  const clamped = clampSpeed(speed);
  try {
    ctx.bot.moveToLocation(toSimPos(ctx, worldPos, false), {
      speed: clamped,
      faceTarget: true
    });
    tryStepUpLedge(ctx, worldPos);
  } catch (err) {
    warnThrottled("moveDirectTo", err);
    steerToward(ctx, worldPos, clamped);
  }
}

export function navigateTo(ctx, worldPos, speed = 1.0) {
  if (!ctx?.bot || !worldPos) return null;
  const clamped = clampSpeed(speed);

  if (ctx.bot.isOnGround === false) {
    moveDirectTo(ctx, worldPos, clamped);
    return null;
  }

  try {
    const nav = ctx.bot.navigateToLocation(toSimPos(ctx, worldPos, false), clamped);
    if (!isNavResultUsable(nav)) {
      moveDirectTo(ctx, worldPos, clamped);
      return null;
    }
    return nav;
  } catch (err) {
    warnThrottled("navigateTo", err);
    moveDirectTo(ctx, worldPos, clamped);
    return null;
  }
}

export function navigateToEntity(ctx, entity, speed = 1.0) {
  if (!ctx?.bot || !isEntityValid(entity)) return null;
  const clamped = clampSpeed(speed);

  let entityPos = null;
  try {
    entityPos = entity.location ?? null;
  } catch {
    return null;
  }

  if (ctx.bot.isOnGround !== false) {
    try {
      const nav = ctx.bot.navigateToEntity(entity, clamped);
      if (isNavResultUsable(nav)) return nav;
    } catch (err) {
      warnThrottled("navigateToEntity", err);
    }
  }

  return entityPos ? navigateTo(ctx, entityPos, clamped) : null;
}

export function stopMoving(ctx) {
  try {
    ctx.bot.stopMoving();
  } catch (err) {
    warnThrottled("stopMoving", err);
  }
}

export function lookAtPos(ctx, worldPos) {
  try {
    ctx.bot.lookAtLocation(toSimPos(ctx, worldPos, false));
  } catch (err) {
    warnThrottled("lookAtPos", err);
  }
}

export function isEntityValid(entity) {
  if (!entity) return false;
  try {
    if (typeof entity.isValid === "function") return entity.isValid();
    if (typeof entity.isValid === "boolean") return entity.isValid;
    return Boolean(entity.location);
  } catch {
    return false;
  }
}

export function lookAtEntity(ctx, entity) {
  try {
    if (isEntityValid(entity)) ctx.bot.lookAtEntity(entity);
  } catch (err) {
    warnThrottled("lookAtEntity", err);
  }
}

export function breakBlockAt(ctx, worldBlockPos) {
  try {
    return ctx.bot.breakBlock(toSimPos(ctx, worldBlockPos, true));
  } catch (err) {
    warnThrottled("breakBlockAt", err);
    return false;
  }
}

export function stopBreaking(ctx) {
  try {
    ctx.bot.stopBreakingBlock();
  } catch (err) {
    warnThrottled("stopBreaking", err);
  }
}

export function interactBlockAt(ctx, worldBlockPos) {
  try {
    return ctx.bot.interactWithBlock(toSimPos(ctx, worldBlockPos, true));
  } catch (err) {
    warnThrottled("interactBlockAt", err);
    return false;
  }
}

export function getBlockSafe(dimension, worldBlockPos) {
  try {
    return dimension.getBlock(floorPos(worldBlockPos)) ?? null;
  } catch {
    return null;
  }
}

export function getContainer(bot) {
  return bot.getComponent("minecraft:inventory")?.container ?? null;
}

export function getHealth(bot) {
  const comp = bot.getComponent("minecraft:health");
  return {
    current: comp?.currentValue ?? 20,
    max: comp?.effectiveMax ?? 20
  };
}

export function getInventoryCounts(bot) {
  const container = getContainer(bot);
  const counts = {};
  let emptySlots = 0;
  if (!container) return { counts, emptySlots };

  for (let i = 0; i < container.size; i++) {
    const item = container.getItem(i);
    if (!item) {
      emptySlots++;
      continue;
    }
    counts[item.typeId] = (counts[item.typeId] ?? 0) + item.amount;
  }
  return { counts, emptySlots };
}

/**
 * Finds the first slot matching a predicate and swaps it into hotbar slot 0 if needed.
 * Returns the selected hotbar index (0..8) or -1 if not found.
 */
export function selectItemMatching(bot, predicate) {
  const container = getContainer(bot);
  if (!container) return -1;

  for (let i = 0; i < container.size; i++) {
    const item = container.getItem(i);
    if (!item || !predicate(item.typeId, item)) continue;

    if (i < 9) {
      bot.selectedSlotIndex = i;
      return i;
    }
    container.swapItems(i, 0, container);
    bot.selectedSlotIndex = 0;
    return 0;
  }
  return -1;
}

const TOOL_TIERS = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];

export function equipBestTool(bot, suffix) {
  for (const tier of TOOL_TIERS) {
    const targetId = `minecraft:${tier}_${suffix}`;
    const slot = selectItemMatching(bot, (id) => id === targetId);
    if (slot !== -1) return targetId;
  }
  return null;
}

export function consumeItems(bot, typeId, amount) {
  const container = getContainer(bot);
  if (!container) return false;

  let remaining = amount;
  const slots = [];
  for (let i = 0; i < container.size && remaining > 0; i++) {
    const item = container.getItem(i);
    if (!item || item.typeId !== typeId) continue;
    const take = Math.min(item.amount, remaining);
    slots.push({ i, item, take });
    remaining -= take;
  }
  if (remaining > 0) return false;

  for (const { i, item, take } of slots) {
    if (item.amount <= take) {
      container.setItem(i, undefined);
    } else {
      item.amount -= take;
      container.setItem(i, item);
    }
  }
  return true;
}

export function giveOrAddItem(bot, typeId, amount = 1) {
  const container = getContainer(bot);
  if (!container) return false;
  const stack = new ItemStack(typeId, amount);
  const leftover = container.addItem(stack);
  return !leftover;
}

export function equipArmorSlot(bot, slotName, itemSlotIndex) {
  const container = getContainer(bot);
  const equippable = bot.getComponent("minecraft:equippable");
  if (!container || !equippable) return false;

  const item = container.getItem(itemSlotIndex);
  if (!item) return false;

  const prev = equippable.getEquipment(slotName);
  equippable.setEquipment(slotName, item);
  container.setItem(itemSlotIndex, prev);
  return true;
}

export { EquipmentSlot };

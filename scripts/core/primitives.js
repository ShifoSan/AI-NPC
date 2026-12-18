import { EquipmentSlot, ItemStack, system } from "@minecraft/server";

const WARN_THROTTLE_TICKS = 100;
const lastWarnTick = new Map();

const HAZARD_BLOCK_IDS = new Set([
  "minecraft:lava",
  "minecraft:flowing_lava",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:magma",
  "minecraft:cactus",
  "minecraft:sweet_berry_bush",
  "minecraft:wither_rose"
]);

export const WEAPON_PRIORITY = Object.freeze([
  "minecraft:netherite_sword",
  "minecraft:diamond_sword",
  "minecraft:netherite_axe",
  "minecraft:iron_sword",
  "minecraft:diamond_axe",
  "minecraft:stone_sword",
  "minecraft:iron_axe",
  "minecraft:golden_sword",
  "minecraft:wooden_sword",
  "minecraft:stone_axe",
  "minecraft:golden_axe",
  "minecraft:wooden_axe"
]);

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

function isPassableDry(block) {
  return Boolean(
    block &&
    !isBlockSolid(block) &&
    !block.isLiquid &&
    !HAZARD_BLOCK_IDS.has(block.typeId)
  );
}

function isSafeSolidGround(block) {
  return Boolean(
    block &&
    isBlockSolid(block) &&
    !block.isLiquid &&
    !HAZARD_BLOCK_IDS.has(block.typeId)
  );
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

export function isNavEmpty(nav) {
  if (!nav) return true;
  if (Array.isArray(nav.path) && nav.path.length === 0) return true;
  if (nav.isFullPath === false && !Array.isArray(nav.path)) return true;
  return false;
}

function isNavResultUsable(nav) {
  return !isNavEmpty(nav);
}

function markMoving(ctx, moving) {
  if (!ctx) return;
  ctx.isMoving = Boolean(moving);
  if (moving === true) {
    ctx.lastMoveCmdTick =
      typeof ctx.tick === "number"
        ? ctx.tick
        : (typeof system?.currentTick === "number" ? system.currentTick : 0);
  }
}

export function steerToward(ctx, worldPos, speed = 1.0) {
  if (!ctx?.bot || !worldPos) return;
  const clamped = clampSpeed(speed);
  lookAtPos(ctx, worldPos);
  try {
    ctx.bot.moveRelative(0, 1, clamped);
    markMoving(ctx, true);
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
    markMoving(ctx, true);
    tryStepUpLedge(ctx, worldPos);
  } catch (err) {
    warnThrottled("moveDirectTo", err);
    steerToward(ctx, worldPos, clamped);
  }
}

export function navigateTo(ctx, worldPos, speed = 1.0, options = {}) {
  if (!ctx?.bot || !worldPos) return null;
  const clamped = clampSpeed(speed);
  const fallbackDirect = options?.fallbackDirect !== false;

  if (ctx.bot.isOnGround === false) {
    if (fallbackDirect) {
      moveDirectTo(ctx, worldPos, clamped);
    }
    return null;
  }

  try {
    const nav = ctx.bot.navigateToLocation(toSimPos(ctx, worldPos, false), clamped);
    if (isNavEmpty(nav)) {
      if (fallbackDirect) {
        moveDirectTo(ctx, worldPos, clamped);
      }
      return null;
    }
    markMoving(ctx, true);
    return nav;
  } catch (err) {
    warnThrottled("navigateTo", err);
    if (fallbackDirect) {
      moveDirectTo(ctx, worldPos, clamped);
    }
    return null;
  }
}

export function navigateToEntity(ctx, entity, speed = 1.0, options = {}) {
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
      if (isNavResultUsable(nav)) {
        markMoving(ctx, true);
        return nav;
      }
    } catch (err) {
      warnThrottled("navigateToEntity", err);
    }
  }

  return entityPos ? navigateTo(ctx, entityPos, clamped, options) : null;
}

export function stopMoving(ctx) {
  try {
    ctx?.bot?.stopMoving?.();
  } catch (err) {
    warnThrottled("stopMoving", err);
  } finally {
    markMoving(ctx, false);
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

export function isEntityAlive(entity) {
  if (!isEntityValid(entity)) return false;
  try {
    const comp = entity.getComponent?.("minecraft:health");
    if (comp && comp.currentValue <= 0) return false;
    return true;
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

export function findAdjacentStandablePos(ctx, worldBlockPos, maxChecks = 24) {
  if (!ctx?.bot || !worldBlockPos) return null;
  if (
    !Number.isFinite(worldBlockPos.x) ||
    !Number.isFinite(worldBlockPos.y) ||
    !Number.isFinite(worldBlockPos.z)
  ) {
    return null;
  }

  let dimension = null;
  let botPos = null;
  try {
    dimension = ctx.dimension ?? ctx.bot.dimension ?? null;
    botPos = ctx.bot.location ?? null;
  } catch {
    return null;
  }
  if (!dimension || !botPos) return null;

  const limit = Math.max(3, Math.min(24, Math.floor(Number.isFinite(maxChecks) ? maxChecks : 24)));
  const base = floorPos(worldBlockPos);
  const cols = [
    { x: base.x + 1, z: base.z },
    { x: base.x - 1, z: base.z },
    { x: base.x, z: base.z + 1 },
    { x: base.x, z: base.z - 1 }
  ].sort((a, b) => {
    const da = (a.x + 0.5 - botPos.x) ** 2 + (a.z + 0.5 - botPos.z) ** 2;
    const db = (b.x + 0.5 - botPos.x) ** 2 + (b.z + 0.5 - botPos.z) ** 2;
    return da - db;
  });

  let checks = 0;
  for (const dy of [0, 1, -1]) {
    const ny = base.y + dy;
    for (const col of cols) {
      if (checks + 3 > limit) break;

      const feet = getBlockSafe(dimension, { x: col.x, y: ny, z: col.z });
      checks++;
      if (!isPassableDry(feet)) continue;

      const ground = getBlockSafe(dimension, { x: col.x, y: ny - 1, z: col.z });
      checks++;
      if (!isSafeSolidGround(ground)) continue;

      const head = getBlockSafe(dimension, { x: col.x, y: ny + 1, z: col.z });
      checks++;
      if (!isPassableDry(head)) continue;

      if (checks > 0) ctx.budget?.consumeScan?.(checks);
      return { x: col.x + 0.5, y: ny, z: col.z + 0.5 };
    }
    if (checks + 3 > limit) break;
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return null;
}

export function findSurfaceY(dimension, x, approxY, z, maxDelta = 4) {
  if (
    !dimension ||
    typeof x !== "number" || !Number.isFinite(x) ||
    typeof approxY !== "number" || !Number.isFinite(approxY) ||
    typeof z !== "number" || !Number.isFinite(z)
  ) {
    return { y: null, checks: 0 };
  }

  const bx = Math.floor(x);
  const baseY = Math.floor(approxY);
  const bz = Math.floor(z);
  const delta = Math.max(0, Math.min(8, Math.floor(Number.isFinite(maxDelta) ? maxDelta : 4)));

  const offsets = [0];
  for (let d = 1; d <= delta; d++) {
    offsets.push(d, -d);
  }

  const blockCache = new Map();
  let checks = 0;
  const readAtY = (y) => {
    if (blockCache.has(y)) return blockCache.get(y);
    const block = getBlockSafe(dimension, { x: bx, y, z: bz });
    checks++;
    blockCache.set(y, block);
    return block;
  };

  for (const dy of offsets) {
    const y = baseY + dy;

    const ground = readAtY(y - 1);
    if (!isSafeSolidGround(ground)) continue;

    const feet = readAtY(y);
    if (!isPassableDry(feet)) continue;

    const head = readAtY(y + 1);
    if (!isPassableDry(head)) continue;

    return { y, checks };
  }

  return { y: null, checks };
}

export function hasLineOfSight(ctx, targetPosOrEntity, maxChecks = 8) {
  if (!ctx?.bot || !targetPosOrEntity || typeof targetPosOrEntity !== "object") {
    return false;
  }

  let dimension = null;
  let botPos = null;
  try {
    dimension = ctx.dimension ?? ctx.bot.dimension ?? null;
    botPos = ctx.bot.location ?? null;
  } catch {
    return false;
  }
  if (
    !dimension ||
    !botPos ||
    !Number.isFinite(botPos.x) ||
    !Number.isFinite(botPos.y) ||
    !Number.isFinite(botPos.z)
  ) {
    return false;
  }

  const start = { x: botPos.x, y: botPos.y + 1.62, z: botPos.z };
  let end = null;

  if ("location" in targetPosOrEntity) {
    if (!isEntityValid(targetPosOrEntity)) return false;
    try {
      const loc = targetPosOrEntity.location;
      if (!loc || !Number.isFinite(loc.x) || !Number.isFinite(loc.y) || !Number.isFinite(loc.z)) {
        return false;
      }
      end = { x: loc.x, y: loc.y + 0.9, z: loc.z };
    } catch {
      return false;
    }
  } else if (
    Number.isFinite(targetPosOrEntity.x) &&
    Number.isFinite(targetPosOrEntity.y) &&
    Number.isFinite(targetPosOrEntity.z)
  ) {
    end = {
      x: targetPosOrEntity.x,
      y: targetPosOrEntity.y,
      z: targetPosOrEntity.z
    };
  } else {
    return false;
  }

  const d = dist(start, end);
  if (!Number.isFinite(d)) return false;
  if (d < 0.8) return true;

  const budget = Math.max(1, Math.min(24, Math.floor(Number.isFinite(maxChecks) ? maxChecks : 8)));
  const steps = Math.min(budget, Math.max(1, Math.ceil(d * 2)));

  const blockKey = (p) => `${p.x},${p.y},${p.z}`;
  const startKey = blockKey(floorPos(start));
  const endKey = blockKey(floorPos(end));
  let lastKey = "";
  let checks = 0;

  for (let i = 1; i <= steps; i++) {
    const t = i / (steps + 1);
    const p = floorPos({
      x: start.x + (end.x - start.x) * t,
      y: start.y + (end.y - start.y) * t,
      z: start.z + (end.z - start.z) * t
    });
    const key = blockKey(p);
    if (key === startKey || key === endKey || key === lastKey) continue;
    lastKey = key;

    const block = getBlockSafe(dimension, p);
    checks++;
    if (!block || isBlockSolid(block)) {
      ctx.budget?.consumeScan?.(checks);
      return false;
    }
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return true;
}

export function getContainer(bot) {
  if (!bot) return null;
  try {
    return bot.getComponent?.("minecraft:inventory")?.container ?? null;
  } catch {
    return null;
  }
}

export function getHealth(bot) {
  try {
    const comp = bot?.getComponent?.("minecraft:health");
    return {
      current: comp?.currentValue ?? 20,
      max: comp?.effectiveMax ?? 20
    };
  } catch {
    return { current: 20, max: 20 };
  }
}

export function getHunger(bot) {
  try {
    const comp = bot?.getComponent?.("minecraft:player.hunger");
    return {
      current: comp?.currentValue ?? 20,
      max: comp?.effectiveMax ?? 20
    };
  } catch {
    return { current: 20, max: 20 };
  }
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

export function equipBestWeapon(bot) {
  if (!bot) return { weaponId: null, slot: -1 };
  try {
    for (const weaponId of WEAPON_PRIORITY) {
      const slot = selectItemMatching(bot, (id) => id === weaponId);
      if (slot !== -1) return { weaponId, slot };
    }
  } catch (err) {
    warnThrottled("equipBestWeapon", err);
  }
  return { weaponId: null, slot: -1 };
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

export function dropItemExact(ctx, typeId, count, options = {}) {
  if (!ctx?.bot || typeof typeId !== "string" || typeId.length === 0) return 0;
  const targetCount = Math.floor(Number(count));
  if (!Number.isFinite(targetCount) || targetCount <= 0) return 0;

  let dimension = null;
  let botPos = null;
  try {
    dimension = ctx.dimension ?? ctx.bot.dimension ?? null;
    botPos = ctx.bot.location ?? null;
  } catch {
    return 0;
  }
  if (!dimension || !botPos) return 0;

  const container = getContainer(ctx.bot);
  if (!container) return 0;

  let rawDx = 0;
  let rawDz = 0;
  if (
    options?.targetPos &&
    Number.isFinite(options.targetPos.x) &&
    Number.isFinite(options.targetPos.z)
  ) {
    rawDx = options.targetPos.x - botPos.x;
    rawDz = options.targetPos.z - botPos.z;
  } else {
    try {
      const view = ctx.bot.getViewDirection?.();
      if (view && Number.isFinite(view.x) && Number.isFinite(view.z)) {
        rawDx = view.x;
        rawDz = view.z;
      }
    } catch {}
  }

  const horizLen = Math.hypot(rawDx, rawDz);
  const dx = horizLen >= 0.001 ? rawDx / horizLen : 1;
  const dz = horizLen >= 0.001 ? rawDz / horizLen : 0;

  const throwDist = Number.isFinite(options?.throwDist)
    ? Math.max(0.5, Math.min(4.0, options.throwDist))
    : 2.0;

  const candidates = [throwDist, Math.max(0.8, throwDist * 0.6), 0.8];
  let spawnPos = {
    x: botPos.x + dx * 0.8,
    y: botPos.y + 0.6,
    z: botPos.z + dz * 0.8
  };

  let probeChecks = 0;
  for (const d of candidates) {
    const pos = {
      x: botPos.x + dx * d,
      y: botPos.y + 0.6,
      z: botPos.z + dz * d
    };
    const block = getBlockSafe(dimension, pos);
    probeChecks++;
    if (block && !isBlockSolid(block)) {
      spawnPos = pos;
      break;
    }
  }
  if (probeChecks > 0) ctx.budget?.consumeScan?.(probeChecks);

  let remaining = targetCount;
  let dropped = 0;
  for (let i = 0; i < container.size && remaining > 0; i++) {
    const item = container.getItem(i);
    if (!item || item.typeId !== typeId) continue;

    const take = Math.min(item.amount, remaining);
    if (take <= 0) continue;

    let spawned = false;
    try {
      const stack =
        typeof item.clone === "function"
          ? item.clone()
          : new ItemStack(item.typeId, take);
      stack.amount = take;
      dimension.spawnItem(stack, spawnPos);
      spawned = true;
    } catch (err) {
      warnThrottled("dropItemExact", err);
    }

    if (!spawned) break;

    try {
      if (item.amount <= take) {
        container.setItem(i, undefined);
      } else {
        item.amount -= take;
        container.setItem(i, item);
      }
      dropped += take;
      remaining -= take;
    } catch (err) {
      warnThrottled("dropItemExact", err);
      break;
    }
  }

  return dropped;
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

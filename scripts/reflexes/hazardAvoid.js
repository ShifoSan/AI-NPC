import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import {
  dist,
  floorPos,
  getBlockSafe,
  lookAtPos,
  moveDirectTo,
  stopMoving
} from "../core/primitives.js";

const MAX_BLOCK_CHECKS_PER_TICK = 24;
const CREEPER_DANGER_DIST = 5;
const CREEPER_SAFE_DIST = 9;
const MAX_HAZARD_TICKS = 100;

// Precomputed offsets for lava proximity scan (radius 3, closest first)
const LAVA_OFFSETS = (() => {
  const list = [];
  for (let r = 1; r <= 3; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (const dy of [0, -1, 1]) {
          list.push({ dx, dy, dz });
        }
      }
    }
  }
  return list;
})();

// Precomputed horizontal offsets for dry-shore search (rings 1..6, closest first)
const DRY_OFFSETS = (() => {
  const list = [];
  for (let r = 1; r <= 6; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (const dy of [0, 1, -1]) {
          list.push({ dx, dy, dz });
        }
      }
    }
  }
  return list;
})();

function isEntityValid(entity) {
  if (!entity) return false;
  try {
    if (typeof entity.isValid === "function") return entity.isValid();
    if (typeof entity.isValid === "boolean") return entity.isValid;
    return Boolean(entity.location);
  } catch {
    return false;
  }
}

function isLavaBlock(block) {
  if (!block) return false;
  const id = block.typeId ?? "";
  return id === "minecraft:lava" || id === "minecraft:flowing_lava";
}

function isWaterBlock(block) {
  if (!block) return false;
  const id = block.typeId ?? "";
  return id === "minecraft:water" || id === "minecraft:flowing_water";
}

function isPassableDry(block) {
  if (!block) return false;
  if (isWaterBlock(block) || isLavaBlock(block)) return false;
  return Boolean(block.isAir || (!block.isSolid && !block.isLiquid));
}

function isCreeperHissing(creeper) {
  try {
    if (typeof creeper.hasComponent === "function" && creeper.hasComponent("minecraft:is_ignited")) {
      return true;
    }
    if (creeper.getComponent?.("minecraft:is_ignited")) {
      return true;
    }
  } catch {}
  return false;
}

function findDangerousCreeper(ctx) {
  if (!isEntityValid(ctx?.bot)) return null;
  const botPos = ctx.bot.location;

  const nearest = ctx.sensors?.nearestHostile;
  if (isEntityValid(nearest) && nearest.typeId === "minecraft:creeper") {
    const d = dist(botPos, nearest.location);
    if (d < CREEPER_DANGER_DIST) {
      return { entity: nearest, distance: d, hissing: isCreeperHissing(nearest) };
    }
  }

  try {
    const creepers = ctx.dimension?.getEntities?.({
      location: botPos,
      maxDistance: CREEPER_DANGER_DIST,
      type: "minecraft:creeper"
    });
    if (!creepers || creepers.length === 0) return null;

    let best = null;
    for (const c of creepers) {
      if (!isEntityValid(c)) continue;
      const d = dist(botPos, c.location);
      if (d >= CREEPER_DANGER_DIST) continue;
      const hissing = isCreeperHissing(c);
      if (!best || (hissing && !best.hissing) || (hissing === best.hissing && d < best.distance)) {
        best = { entity: c, distance: d, hissing };
      }
    }
    return best;
  } catch {
    return null;
  }
}

function computeAwayTarget(fromPos, threatPos, distance) {
  let dx = fromPos.x - threatPos.x;
  let dz = fromPos.z - threatPos.z;
  const len = Math.hypot(dx, dz);
  if (len < 0.001) {
    dx = 1;
    dz = 0;
  } else {
    dx /= len;
    dz /= len;
  }
  return {
    x: fromPos.x + dx * distance,
    y: fromPos.y,
    z: fromPos.z + dz * distance
  };
}

function scanLavaEscapeVector(ctx, state) {
  const origin = floorPos(ctx.bot.location);
  let cursor = state.lavaCursor ?? 0;
  let checks = 0;

  while (checks < MAX_BLOCK_CHECKS_PER_TICK && cursor < LAVA_OFFSETS.length) {
    const off = LAVA_OFFSETS[cursor++];
    const pos = { x: origin.x + off.dx, y: origin.y + off.dy, z: origin.z + off.dz };
    const block = getBlockSafe(ctx.dimension, pos);
    checks++;

    if (isLavaBlock(block)) {
      state.lavaSumX = (state.lavaSumX ?? 0) + (origin.x - pos.x);
      state.lavaSumZ = (state.lavaSumZ ?? 0) + (origin.z - pos.z);
      state.lavaFound = (state.lavaFound ?? 0) + 1;
    }
  }

  ctx.budget?.consumeScan?.(checks);
  state.lavaCursor = cursor >= LAVA_OFFSETS.length ? 0 : cursor;

  if ((state.lavaFound ?? 0) > 0) {
    const len = Math.hypot(state.lavaSumX, state.lavaSumZ);
    if (len > 0.001) {
      return {
        x: ctx.bot.location.x + (state.lavaSumX / len) * 8,
        y: ctx.bot.location.y,
        z: ctx.bot.location.z + (state.lavaSumZ / len) * 8
      };
    }
  }

  // Fallback away from view direction while scan warms up
  try {
    const view = ctx.bot.getViewDirection();
    const len = Math.hypot(view.x, view.z) || 1;
    return {
      x: ctx.bot.location.x - (view.x / len) * 6,
      y: ctx.bot.location.y,
      z: ctx.bot.location.z - (view.z / len) * 6
    };
  } catch {
    return { x: ctx.bot.location.x + 6, y: ctx.bot.location.y, z: ctx.bot.location.z };
  }
}

function scanNearestDryBlock(ctx, state) {
  const origin = floorPos(ctx.bot.location);
  let cursor = state.dryCursor ?? 0;
  let checks = 0;

  // Each candidate reads up to 3 blocks (ground, feet, head) -> cap total reads <= 24
  while (checks + 3 <= MAX_BLOCK_CHECKS_PER_TICK && cursor < DRY_OFFSETS.length) {
    const off = DRY_OFFSETS[cursor++];
    const gx = origin.x + off.dx;
    const gy = origin.y + off.dy;
    const gz = origin.z + off.dz;

    const ground = getBlockSafe(ctx.dimension, { x: gx, y: gy, z: gz });
    checks++;
    if (!ground || !ground.isSolid || isWaterBlock(ground) || isLavaBlock(ground)) continue;

    const feet = getBlockSafe(ctx.dimension, { x: gx, y: gy + 1, z: gz });
    checks++;
    if (!isPassableDry(feet)) continue;

    const head = getBlockSafe(ctx.dimension, { x: gx, y: gy + 2, z: gz });
    checks++;
    if (!isPassableDry(head)) continue;

    ctx.budget?.consumeScan?.(checks);
    state.dryCursor = cursor;
    return { x: gx + 0.5, y: gy + 1, z: gz + 0.5 };
  }

  ctx.budget?.consumeScan?.(checks);
  state.dryCursor = cursor;
  return null;
}

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

export default defineSkill({
  id: "hazardAvoid",
  category: "reflex",
  priority: SkillPriority.REFLEX_CRITICAL,
  interruptible: true,
  isReflex: true,
  description: "Escapes water to nearest dry block and sprints away from lava or nearby creepers.",

  canRun(ctx) {
    if (!isEntityValid(ctx?.bot)) return false;
    if (ctx.sensors?.isInWater || ctx.sensors?.nearLava) return true;
    return findDangerousCreeper(ctx) !== null;
  },

  start(ctx) {
    const state = ctx.skillState;
    state.startTick = ctx.tick;
    state.mode = null;
    state.creeper = null;
    state.dryTarget = null;
    state.dryCursor = 0;
    state.lavaCursor = 0;
    state.lavaSumX = 0;
    state.lavaSumZ = 0;
    state.lavaFound = 0;
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    const bot = ctx.bot;
    const botPos = bot.location;

    if (ctx.tick - state.startTick > MAX_HAZARD_TICKS) {
      return SkillResult.failed("hazard_timeout");
    }

    // Priority 1: Hissing / close creeper (< 5 blocks)
    const creeperInfo = findDangerousCreeper(ctx);
    if (creeperInfo) {
      state.mode = "creeper";
      state.creeper = creeperInfo.entity;
    }

    if (state.mode === "creeper") {
      if (!isEntityValid(state.creeper)) {
        return SkillResult.success("creeper_gone");
      }
      const d = dist(botPos, state.creeper.location);
      if (d >= CREEPER_SAFE_DIST) {
        return SkillResult.success("evaded_creeper");
      }
      const awayPos = computeAwayTarget(botPos, state.creeper.location, 10);
      setSprintingSafe(bot, true);
      lookAtPos(ctx, awayPos);
      moveDirectTo(ctx, awayPos, 1.3);
      if (ctx.tick % 10 === 0) {
        try {
          bot.jump();
        } catch {}
      }
      return SkillResult.running();
    }

    // Priority 2: Lava proximity
    if (ctx.sensors?.nearLava) {
      state.mode = "lava";
      const awayPos = scanLavaEscapeVector(ctx, state);
      setSprintingSafe(bot, true);
      lookAtPos(ctx, awayPos);
      moveDirectTo(ctx, awayPos, 1.3);
      return SkillResult.running();
    }
    if (state.mode === "lava") {
      return SkillResult.success("escaped_lava");
    }

    // Priority 3: In water -> jump to surface & move toward nearest dry block
    if (ctx.sensors?.isInWater) {
      state.mode = "water";
      setSprintingSafe(bot, false);
      try {
        bot.jump();
      } catch {}

      if (!state.dryTarget && state.dryCursor < DRY_OFFSETS.length) {
        state.dryTarget = scanNearestDryBlock(ctx, state);
      }

      if (state.dryTarget) {
        lookAtPos(ctx, state.dryTarget);
        moveDirectTo(ctx, state.dryTarget, 1.0);
        if (dist(botPos, state.dryTarget) < 1.2) {
          state.dryTarget = null;
          state.dryCursor = 0;
        }
        return SkillResult.running();
      }

      if (state.dryCursor >= DRY_OFFSETS.length) {
        return SkillResult.failed("no_dry_block");
      }

      return SkillResult.running();
    }

    return SkillResult.success("hazard_cleared");
  },

  stop(ctx) {
    if (ctx?.bot) setSprintingSafe(ctx.bot, false);
    if (ctx?.bot) stopMoving(ctx);
  }
});

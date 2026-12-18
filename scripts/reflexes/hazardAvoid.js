import { defineSkill, SkillPriority, SkillResult } from "../core/contracts.js";
import {
  dist,
  findSurfaceY,
  floorPos,
  getBlockSafe,
  isEntityValid,
  lookAtPos,
  moveDirectTo,
  stopMoving
} from "../core/primitives.js";

const MAX_BLOCK_CHECKS_PER_TICK = 24;
const CREEPER_DANGER_DIST = 5;
const CREEPER_SAFE_DIST = 9;
const MAX_HAZARD_TICKS = 100;
const MOVE_SPEED = 1.0;
const DRY_RESCAN_INTERVAL_TICKS = 25;

const FIRE_HAZARD_IDS = new Set([
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:magma"
]);

const CARDINALS = Object.freeze([
  { dx: 1, dz: 0 },
  { dx: -1, dz: 0 },
  { dx: 0, dz: 1 },
  { dx: 0, dz: -1 }
]);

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

// Precomputed offsets for water extinguish search (radius 10, closest first)
const WATER_OFFSETS = (() => {
  const list = [];
  for (let r = 1; r <= 10; r++) {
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

// Precomputed offsets for dry-shore search (rings 1..6, includes dy=+2 for submerged bots)
const DRY_OFFSETS = (() => {
  const list = [];
  for (let r = 1; r <= 6; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (const dy of [0, 1, 2, -1]) {
          list.push({ dx, dy, dz });
        }
      }
    }
  }
  return list;
})();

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

function isFireHazardBlock(block) {
  if (!block) return false;
  return FIRE_HAZARD_IDS.has(block.typeId);
}

function isPassableDry(block) {
  if (!block) return false;
  if (isWaterBlock(block) || isLavaBlock(block) || isFireHazardBlock(block)) return false;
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

function getHorizontalViewDir(bot) {
  try {
    const view = bot.getViewDirection();
    const len = Math.hypot(view.x, view.z);
    if (len > 0.001) {
      return { x: view.x / len, z: view.z / len };
    }
  } catch {}
  return { x: 1, z: 0 };
}

function scanLavaEscapeTarget(ctx, state) {
  const botPos = ctx.bot.location;
  const origin = floorPos(botPos);
  let cursor = state.lavaCursor ?? 0;

  // Reserve room for up to 2 findSurfaceY(..., 2) validations (max 7 reads each -> 14 reads)
  const scanBudget = MAX_BLOCK_CHECKS_PER_TICK - 14;
  let checks = 0;

  while (checks < scanBudget && cursor < LAVA_OFFSETS.length) {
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

  let escapeDir = null;
  if ((state.lavaFound ?? 0) > 0) {
    const len = Math.hypot(state.lavaSumX, state.lavaSumZ);
    if (len > 0.001) {
      escapeDir = { x: state.lavaSumX / len, z: state.lavaSumZ / len };
      state.lastLavaDir = escapeDir;
    }
  } else if (state.lastLavaDir) {
    escapeDir = state.lastLavaDir;
  }

  // Wrap cursor and clear accumulators so stale lava vectors never leak across sweeps
  if (cursor >= LAVA_OFFSETS.length) {
    if ((state.lavaFound ?? 0) === 0) {
      state.lastLavaDir = null;
    }
    state.lavaCursor = 0;
    state.lavaSumX = 0;
    state.lavaSumZ = 0;
    state.lavaFound = 0;
  } else {
    state.lavaCursor = cursor;
  }

  if (!escapeDir) {
    const view = getHorizontalViewDir(ctx.bot);
    escapeDir = { x: -view.x, z: -view.z };
  }

  const baseAngle = Math.atan2(escapeDir.z, escapeDir.x);
  const approxY = Math.floor(botPos.y);
  let target = {
    x: botPos.x + escapeDir.x * 8,
    y: botPos.y,
    z: botPos.z + escapeDir.z * 8
  };

  for (const deltaAngle of [0, 1.05, -1.05]) {
    if (checks + 7 > MAX_BLOCK_CHECKS_PER_TICK) break;
    const ang = baseAngle + deltaAngle;
    const tx = botPos.x + Math.cos(ang) * 8;
    const tz = botPos.z + Math.sin(ang) * 8;
    const res = findSurfaceY(ctx.dimension, tx, approxY, tz, 2);
    checks += res.checks;
    if (res.y !== null) {
      target = { x: tx, y: res.y, z: tz };
      break;
    }
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return target;
}

function handleFireHazard(ctx, state) {
  const bot = ctx.bot;
  const botPos = bot.location;
  const origin = floorPos(botPos);
  let checks = 0;

  const feetBlock = getBlockSafe(ctx.dimension, origin);
  checks++;
  const groundBlock = getBlockSafe(ctx.dimension, { x: origin.x, y: origin.y - 1, z: origin.z });
  checks++;

  // Standing directly on/in fire, soul fire, campfire, or magma -> step onto adjacent safe ground
  if (isFireHazardBlock(feetBlock) || isFireHazardBlock(groundBlock)) {
    state.lastFirePos = { x: origin.x + 0.5, y: origin.y, z: origin.z + 0.5 };
    let safeSpot = null;

    for (const dir of CARDINALS) {
      if (checks + 5 > MAX_BLOCK_CHECKS_PER_TICK) break;
      const cx = origin.x + dir.dx * 2 + 0.5;
      const cz = origin.z + dir.dz * 2 + 0.5;
      const res = findSurfaceY(ctx.dimension, cx, origin.y, cz, 1);
      checks += res.checks;
      if (res.y !== null) {
        safeSpot = { x: cx, y: res.y, z: cz };
        break;
      }
    }

    if (checks > 0) ctx.budget?.consumeScan?.(checks);

    const escapePos = safeSpot ?? {
      x: botPos.x + CARDINALS[0].dx * 3,
      y: botPos.y,
      z: botPos.z + CARDINALS[0].dz * 3
    };
    setSprintingSafe(bot, true);
    lookAtPos(ctx, escapePos);
    moveDirectTo(ctx, escapePos, MOVE_SPEED);
    return;
  }

  // Already have a water target -> sprint into it to extinguish
  if (state.waterTarget) {
    if (checks > 0) ctx.budget?.consumeScan?.(checks);
    setSprintingSafe(bot, true);
    lookAtPos(ctx, state.waterTarget);
    moveDirectTo(ctx, state.waterTarget, MOVE_SPEED);
    if (dist(botPos, state.waterTarget) < 1.2) {
      state.waterTarget = null;
    }
    return;
  }

  // Incrementally scan for nearest water within radius 10 (strictly <= 24 checks total)
  let cursor = state.waterCursor ?? 0;
  while (checks < MAX_BLOCK_CHECKS_PER_TICK && cursor < WATER_OFFSETS.length) {
    const off = WATER_OFFSETS[cursor++];
    const pos = { x: origin.x + off.dx, y: origin.y + off.dy, z: origin.z + off.dz };
    const block = getBlockSafe(ctx.dimension, pos);
    checks++;
    if (isWaterBlock(block)) {
      state.waterTarget = { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 };
      break;
    }
  }
  state.waterCursor = cursor;
  if (checks > 0) ctx.budget?.consumeScan?.(checks);

  if (state.waterTarget) {
    setSprintingSafe(bot, true);
    lookAtPos(ctx, state.waterTarget);
    moveDirectTo(ctx, state.waterTarget, MOVE_SPEED);
    return;
  }

  // No water found yet -> sprint safely away from last fire block or forward
  let fleePos;
  if (state.lastFirePos) {
    fleePos = computeAwayTarget(botPos, state.lastFirePos, 6);
  } else {
    const view = getHorizontalViewDir(bot);
    fleePos = { x: botPos.x + view.x * 6, y: botPos.y, z: botPos.z + view.z * 6 };
  }
  setSprintingSafe(bot, true);
  lookAtPos(ctx, fleePos);
  moveDirectTo(ctx, fleePos, MOVE_SPEED);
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
    if (
      !ground ||
      !ground.isSolid ||
      isWaterBlock(ground) ||
      isLavaBlock(ground) ||
      isFireHazardBlock(ground)
    ) {
      continue;
    }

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

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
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
  description: "Escapes creepers, lava, fire, and water using terrain-validated escape targets.",

  canRun(ctx) {
    if (!isEntityValid(ctx?.bot)) return false;
    if (ctx.sensors?.isInWater || ctx.sensors?.nearLava || ctx.sensors?.isOnFire) return true;
    return findDangerousCreeper(ctx) !== null;
  },

  start(ctx) {
    const state = ctx.skillState;
    state.startTick = ctx.tick;
    state.mode = null;
    state.creeper = null;
    state.dryTarget = null;
    state.dryCursor = 0;
    state.lastDryResetTick = ctx.tick;
    state.swimDir = null;
    state.lavaCursor = 0;
    state.lavaSumX = 0;
    state.lavaSumZ = 0;
    state.lavaFound = 0;
    state.lastLavaDir = null;
    state.waterCursor = 0;
    state.waterTarget = null;
    state.lastFirePos = null;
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
      const approxY = Math.floor(botPos.y);
      let totalChecks = 0;
      const primary = findSurfaceY(ctx.dimension, awayPos.x, approxY, awayPos.z, 3);
      totalChecks += primary.checks;

      if (primary.y !== null) {
        awayPos.y = primary.y;
      } else {
        const baseAngle = Math.atan2(awayPos.z - botPos.z, awayPos.x - botPos.x);
        for (const deltaAngle of [0.75, -0.75]) {
          if (totalChecks + 9 > MAX_BLOCK_CHECKS_PER_TICK) break;
          const ang = baseAngle + deltaAngle;
          const candX = botPos.x + Math.cos(ang) * 10;
          const candZ = botPos.z + Math.sin(ang) * 10;
          const alt = findSurfaceY(ctx.dimension, candX, approxY, candZ, 3);
          totalChecks += alt.checks;
          if (alt.y !== null) {
            awayPos.x = candX;
            awayPos.y = alt.y;
            awayPos.z = candZ;
            break;
          }
        }
      }
      if (totalChecks > 0) ctx.budget?.consumeScan?.(totalChecks);

      setSprintingSafe(bot, true);
      lookAtPos(ctx, awayPos);
      moveDirectTo(ctx, awayPos, MOVE_SPEED);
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
      const awayPos = scanLavaEscapeTarget(ctx, state);
      setSprintingSafe(bot, true);
      lookAtPos(ctx, awayPos);
      moveDirectTo(ctx, awayPos, MOVE_SPEED);
      return SkillResult.running();
    }
    if (state.mode === "lava") {
      return SkillResult.success("escaped_lava");
    }

    // Priority 3: On fire (not in water)
    if (ctx.sensors?.isOnFire && !ctx.sensors?.isInWater) {
      state.mode = "fire";
      handleFireHazard(ctx, state);
      return SkillResult.running();
    }
    if (state.mode === "fire") {
      return SkillResult.success("fire_extinguished");
    }

    // Priority 4: In water -> jump to surface & swim to nearest dry shore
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
        moveDirectTo(ctx, state.dryTarget, MOVE_SPEED);
        if (dist(botPos, state.dryTarget) < 1.2) {
          state.dryTarget = null;
          state.dryCursor = 0;
          state.lastDryResetTick = ctx.tick;
        }
        return SkillResult.running();
      }

      // No shore within radius 6 -> sustain horizontal swim and periodically re-scan
      if (state.dryCursor >= DRY_OFFSETS.length) {
        if (!state.swimDir) {
          state.swimDir = getHorizontalViewDir(bot);
          state.lastDryResetTick = ctx.tick;
        }
        const swimTarget = {
          x: botPos.x + state.swimDir.x * 8,
          y: botPos.y,
          z: botPos.z + state.swimDir.z * 8
        };
        lookAtPos(ctx, swimTarget);
        moveDirectTo(ctx, swimTarget, MOVE_SPEED);

        if (ctx.tick - state.lastDryResetTick >= DRY_RESCAN_INTERVAL_TICKS) {
          state.dryCursor = 0;
          state.lastDryResetTick = ctx.tick;
        }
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

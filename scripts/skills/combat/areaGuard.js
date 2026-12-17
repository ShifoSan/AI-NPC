import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  getBlockSafe,
  lookAtEntity,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  selectItemMatching,
  stopMoving
} from "../../core/primitives.js";

const DEFAULT_RADIUS = 14;
const LEASH_BUFFER = 3;
const ATTACK_REACH = 3.2;
const ATTACK_COOLDOWN_TICKS = 10;
const NAV_REFRESH_TICKS = 10;
const WAYPOINT_REACH_DIST = 2.4;
const WAYPOINT_TIMEOUT_TICKS = 90;
const WAYPOINT_PAUSE_TICKS = 24;

const WEAPON_PRIORITY = Object.freeze([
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

const HOSTILE_FALLBACK_TYPES = new Set([
  "minecraft:zombie",
  "minecraft:zombie_villager",
  "minecraft:zombie_villager_v2",
  "minecraft:husk",
  "minecraft:drowned",
  "minecraft:skeleton",
  "minecraft:stray",
  "minecraft:bogged",
  "minecraft:wither_skeleton",
  "minecraft:creeper",
  "minecraft:spider",
  "minecraft:cave_spider",
  "minecraft:witch",
  "minecraft:pillager",
  "minecraft:vindicator",
  "minecraft:evocation_illager",
  "minecraft:ravager",
  "minecraft:vex",
  "minecraft:phantom",
  "minecraft:slime",
  "minecraft:magma_cube",
  "minecraft:blaze",
  "minecraft:ghast",
  "minecraft:piglin_brute",
  "minecraft:hoglin",
  "minecraft:zoglin",
  "minecraft:endermite",
  "minecraft:silverfish",
  "minecraft:breeze",
  "minecraft:warden"
]);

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

function isEntityAlive(entity) {
  if (!isEntityValid(entity)) return false;
  try {
    const health = entity.getComponent?.("minecraft:health");
    if (health && health.currentValue <= 0) return false;
    return true;
  } catch {
    return false;
  }
}

function isValidPos(pos) {
  return (
    pos &&
    typeof pos.x === "number" &&
    typeof pos.y === "number" &&
    typeof pos.z === "number" &&
    Number.isFinite(pos.x) &&
    Number.isFinite(pos.y) &&
    Number.isFinite(pos.z)
  );
}

function equipBestWeapon(bot) {
  for (const weaponId of WEAPON_PRIORITY) {
    const slot = selectItemMatching(bot, (id) => id === weaponId);
    if (slot !== -1) return slot;
  }
  return -1;
}

function findHostileInArea(ctx, center, radius) {
  if (!isEntityValid(ctx?.bot)) return null;
  const botPos = ctx.bot.location;

  let best = null;
  let bestDist = Infinity;

  const consider = (entity) => {
    if (!isEntityAlive(entity)) return;
    if (entity.id && ctx.bot.id && entity.id === ctx.bot.id) return;
    try {
      if (entity.dimension && ctx.dimension && entity.dimension.id !== ctx.dimension.id) return;
      if (dist(center, entity.location) > radius) return;
      const d = dist(botPos, entity.location);
      if (d < bestDist) {
        best = entity;
        bestDist = d;
      }
    } catch {}
  };

  if (ctx.sensors?.nearestHostile) {
    consider(ctx.sensors.nearestHostile);
  }

  let queried = false;
  try {
    const monsters = ctx.dimension?.getEntities?.({
      location: center,
      maxDistance: radius,
      families: ["monster"]
    });
    if (monsters) {
      queried = true;
      for (const e of monsters) {
        consider(e);
      }
    }
  } catch {}

  if (!queried) {
    try {
      const nearby = ctx.dimension?.getEntities?.({
        location: center,
        maxDistance: radius
      });
      if (nearby) {
        for (const e of nearby) {
          if (HOSTILE_FALLBACK_TYPES.has(e.typeId)) consider(e);
        }
      }
    } catch {}
  }

  return best;
}

function buildPatrolPoints(center, radius) {
  const ring = Math.max(2, Math.min(radius * 0.6, radius - 2));
  return [
    { x: center.x + ring, y: center.y, z: center.z },
    { x: center.x, y: center.y, z: center.z + ring },
    { x: center.x - ring, y: center.y, z: center.z },
    { x: center.x, y: center.y, z: center.z - ring }
  ];
}

function isWaypointSafe(ctx, pos) {
  // Single point check = 3 block reads (strictly <= 24 per tick)
  const y = Math.floor(pos.y);
  const ground = getBlockSafe(ctx.dimension, { x: pos.x, y: y - 1, z: pos.z });
  const feet = getBlockSafe(ctx.dimension, { x: pos.x, y, z: pos.z });
  const head = getBlockSafe(ctx.dimension, { x: pos.x, y: y + 1, z: pos.z });
  ctx.budget?.consumeScan?.(3);

  if (!ground || !feet || !head) return true; // unloaded chunk fallback
  const lava = (b) => b.typeId === "minecraft:lava" || b.typeId === "minecraft:flowing_lava";
  if (lava(ground) || lava(feet) || lava(head)) return false;
  return !feet.isSolid && !head.isSolid;
}

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

export default defineSkill({
  id: "areaGuard",
  category: "combat",
  priority: SkillPriority.COMBAT,
  interruptible: true,
  isReflex: false,
  description: "Patrols around a center point within a radius, engaging intruding hostiles and returning to center when clear.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx?.bot)) return false;
    const params = args ?? ctx.args ?? {};
    const center = params.center ?? ctx.memory?.homePos;
    return isValidPos(center);
  },

  start(ctx, args) {
    const params = args ?? ctx.args ?? {};
    const state = ctx.skillState;
    const center = params.center ?? ctx.memory?.homePos ?? null;

    state.center = isValidPos(center) ? { x: center.x, y: center.y, z: center.z } : null;
    state.radius = Math.max(4, Number(params.radius ?? DEFAULT_RADIUS));
    state.durationTicks = typeof params.durationTicks === "number" ? params.durationTicks : null;
    state.startTick = ctx.tick;

    state.patrolPoints = state.center ? buildPatrolPoints(state.center, state.radius) : [];
    state.patrolIndex = 0;
    state.phase = "return_center";
    state.waypointStartTick = ctx.tick;
    state.pauseUntilTick = -1;

    state.target = null;
    state.weaponSlot = -1;
    state.lastAttackTick = -999;
    state.lastNavTick = -999;
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const bot = ctx.bot;
    const state = ctx.skillState;
    if (!state.center) return SkillResult.failed("no_guard_center");

    if (state.durationTicks !== null && ctx.tick - state.startTick >= state.durationTicks) {
      return SkillResult.success("guard_shift_complete");
    }

    const botPos = bot.location;

    // 1. Check for hostiles inside guard radius (or keep tracking active target within leash)
    let threat = null;
    if (isEntityAlive(state.target)) {
      try {
        if (dist(state.center, state.target.location) <= state.radius + LEASH_BUFFER) {
          threat = state.target;
        }
      } catch {}
    }

    if (!threat) {
      threat = findHostileInArea(ctx, state.center, state.radius);
    }

    // 2. Engage hostile inside perimeter
    if (threat) {
      if (state.phase !== "engage") {
        state.phase = "engage";
        state.weaponSlot = equipBestWeapon(bot);
        state.lastNavTick = -999;
      }
      state.target = threat;

      if (state.weaponSlot !== -1) {
        try {
          bot.selectedSlotIndex = state.weaponSlot;
        } catch {}
      }

      let targetPos;
      let d;
      try {
        targetPos = threat.location;
        d = dist(botPos, targetPos);
      } catch {
        state.target = null;
        state.phase = "return_center";
        return SkillResult.running();
      }

      lookAtEntity(ctx, threat);

      if (d <= ATTACK_REACH) {
        setSprintingSafe(bot, false);
        stopMoving(ctx);

        if (ctx.tick - state.lastAttackTick >= ATTACK_COOLDOWN_TICKS) {
          try {
            if (typeof bot.attackEntity === "function") {
              bot.attackEntity(threat);
            } else {
              bot.attack?.();
            }
          } catch {}
          state.lastAttackTick = ctx.tick;
        }
      } else {
        setSprintingSafe(bot, d > 4);
        if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
          const nav = navigateTo(ctx, targetPos, 1.2);
          if (!nav) {
            moveDirectTo(ctx, targetPos, 1.2);
          }
          state.lastNavTick = ctx.tick;
        }
      }

      return SkillResult.running();
    }

    // Combat just ended -> explicitly return to center before resuming patrol
    if (state.phase === "engage") {
      state.target = null;
      state.phase = "return_center";
      state.lastNavTick = -999;
      setSprintingSafe(bot, false);
    }

    // 3. Return to center when clear
    if (state.phase === "return_center") {
      setSprintingSafe(bot, false);
      const distToCenter = dist(botPos, state.center);

      if (distToCenter <= WAYPOINT_REACH_DIST) {
        stopMoving(ctx);
        state.phase = "patrol";
        state.pauseUntilTick = ctx.tick + WAYPOINT_PAUSE_TICKS;
        state.waypointStartTick = ctx.tick;
        return SkillResult.running();
      }

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        lookAtPos(ctx, state.center);
        const nav = navigateTo(ctx, state.center, 1.0);
        if (!nav) {
          moveDirectTo(ctx, state.center, 1.0);
        }
        state.lastNavTick = ctx.tick;
      }

      return SkillResult.running();
    }

    // 4. Patrol waypoints within guard radius
    setSprintingSafe(bot, false);

    if (ctx.tick < state.pauseUntilTick) {
      stopMoving(ctx);
      // Glance toward next patrol point while holding position
      const lookTarget = state.patrolPoints[state.patrolIndex] ?? state.center;
      lookAtPos(ctx, lookTarget);
      return SkillResult.running();
    }

    const waypoint = state.patrolPoints[state.patrolIndex] ?? state.center;
    const distToWaypoint = dist(botPos, waypoint);

    if (
      distToWaypoint <= WAYPOINT_REACH_DIST ||
      ctx.tick - state.waypointStartTick >= WAYPOINT_TIMEOUT_TICKS
    ) {
      stopMoving(ctx);
      state.patrolIndex = (state.patrolIndex + 1) % state.patrolPoints.length;
      const nextPoint = state.patrolPoints[state.patrolIndex];
      if (!isWaypointSafe(ctx, nextPoint)) {
        // Fall back through center if next patrol point is obstructed or lava
        state.phase = "return_center";
      }
      state.pauseUntilTick = ctx.tick + WAYPOINT_PAUSE_TICKS;
      state.waypointStartTick = ctx.tick;
      state.lastNavTick = -999;
      return SkillResult.running();
    }

    if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      lookAtPos(ctx, waypoint);
      const nav = navigateTo(ctx, waypoint, 0.95);
      if (!nav) {
        moveDirectTo(ctx, waypoint, 0.95);
      }
      state.lastNavTick = ctx.tick;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) {
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
    }
  }
});

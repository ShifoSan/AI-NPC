import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  equipBestWeapon,
  findSurfaceY,
  hasLineOfSight,
  isEntityAlive,
  isEntityValid,
  lookAtEntity,
  lookAtPos,
  navigateTo,
  navigateToEntity,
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
const STALL_WINDOW_TICKS = 25;
const STALL_MIN_MOVE = 0.4;
const MAX_CHASE_STALLS = 3;
const UNREACHABLE_IGNORE_TICKS = 120;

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

function findHostileInArea(ctx, center, radius, ignoredThreats = null) {
  if (!isEntityValid(ctx?.bot)) return null;
  const botPos = ctx.bot.location;

  let best = null;
  let bestDist = Infinity;

  const consider = (entity) => {
    if (!isEntityAlive(entity)) return;
    if (entity.id && ctx.bot.id && entity.id === ctx.bot.id) return;
    if (entity.id && ignoredThreats) {
      const until = ignoredThreats.get(entity.id);
      if (until !== undefined && ctx.tick < until) return;
    }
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

function resolvePatrolWaypoint(ctx, pos) {
  if (!pos || !ctx?.dimension) return null;
  const res = findSurfaceY(ctx.dimension, pos.x, Math.floor(pos.y), pos.z, 4);
  if (res.checks > 0) {
    ctx.budget?.consumeScan?.(res.checks);
  }
  if (res.y === null) return null;
  return { x: pos.x, y: res.y, z: pos.z };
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
    state.patrolResolvedIndex = -1;
    state.phase = "return_center";
    state.waypointStartTick = ctx.tick;
    state.pauseUntilTick = -1;

    state.target = null;
    state.weaponSlot = -1;
    state.lastAttackTick = -999;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    try {
      state.lastProgressPos = isEntityValid(ctx.bot) ? { ...ctx.bot.location } : null;
    } catch {
      state.lastProgressPos = null;
    }
    state.stallCount = 0;
    state.ignoredThreats = new Map();
  },

  resume(ctx) {
    const state = ctx.skillState;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    try {
      state.lastProgressPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    } catch {
      state.lastProgressPos = null;
    }
    state.stallCount = 0;
    state.waypointStartTick = ctx.tick;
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
      threat = findHostileInArea(ctx, state.center, state.radius, state.ignoredThreats);
    }

    // 2. Engage hostile inside perimeter
    if (threat) {
      if (state.phase !== "engage" || state.target !== threat) {
        if (state.phase !== "engage") {
          state.phase = "engage";
          const { slot } = equipBestWeapon(bot);
          state.weaponSlot = slot;
        }
        state.target = threat;
        state.lastNavTick = -999;
        state.lastProgressTick = ctx.tick;
        state.lastProgressPos = { ...botPos };
        state.stallCount = 0;
      }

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
        state.lastNavTick = -999;
        return SkillResult.running();
      }

      lookAtEntity(ctx, threat);

      const inReach = d <= ATTACK_REACH;
      const hasLos = inReach ? hasLineOfSight(ctx, threat, 8) : false;

      if (inReach && hasLos) {
        state.stallCount = 0;
        state.lastProgressTick = ctx.tick;
        state.lastProgressPos = { ...botPos };
        state.lastNavTick = -999;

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
          navigateToEntity(ctx, threat, 1.0);
          state.lastNavTick = ctx.tick;
        }

        // Chase stall check across 25-tick windows
        if (!state.lastProgressPos) {
          state.lastProgressPos = { ...botPos };
          state.lastProgressTick = ctx.tick;
        } else if (ctx.tick - state.lastProgressTick >= STALL_WINDOW_TICKS) {
          const moved = dist(botPos, state.lastProgressPos);
          if (moved < STALL_MIN_MOVE) {
            state.stallCount++;
            if (state.stallCount >= MAX_CHASE_STALLS) {
              if (threat.id) {
                if (state.ignoredThreats.size > 32) state.ignoredThreats.clear();
                state.ignoredThreats.set(threat.id, ctx.tick + UNREACHABLE_IGNORE_TICKS);
              }
              state.target = null;
              state.phase = "return_center";
              state.stallCount = 0;
              state.lastProgressPos = null;
              state.lastNavTick = -999;
              setSprintingSafe(bot, false);
              stopMoving(ctx);
              return SkillResult.running();
            }
          } else {
            state.stallCount = 0;
          }
          state.lastProgressTick = ctx.tick;
          state.lastProgressPos = { ...botPos };
        }
      }

      return SkillResult.running();
    }

    // Combat just ended -> explicitly return to center before resuming patrol
    if (state.phase === "engage") {
      state.target = null;
      state.phase = "return_center";
      state.stallCount = 0;
      state.lastNavTick = -999;
      setSprintingSafe(bot, false);
    }

    // 3. Return to center when clear
    if (state.phase === "return_center") {
      setSprintingSafe(bot, false);
      const distToCenter = dist(botPos, state.center);

      if (distToCenter <= WAYPOINT_REACH_DIST) {
        stopMoving(ctx);
        if (ctx.tick < state.pauseUntilTick) {
          const lookTarget = state.patrolPoints[state.patrolIndex] ?? state.center;
          lookAtPos(ctx, lookTarget);
          return SkillResult.running();
        }
        state.phase = "patrol";
        state.pauseUntilTick = ctx.tick + WAYPOINT_PAUSE_TICKS;
        state.waypointStartTick = ctx.tick;
        state.lastNavTick = -999;
        return SkillResult.running();
      }

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        lookAtPos(ctx, state.center);
        navigateTo(ctx, state.center, 1.0);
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

    // Resolve surface Y for the active patrol waypoint before walking to it
    if (state.patrolResolvedIndex !== state.patrolIndex && state.patrolPoints.length > 0) {
      const rawPoint = state.patrolPoints[state.patrolIndex];
      const resolved = resolvePatrolWaypoint(ctx, rawPoint);
      if (resolved) {
        state.patrolPoints[state.patrolIndex] = resolved;
        state.patrolResolvedIndex = state.patrolIndex;
      } else {
        state.patrolIndex = (state.patrolIndex + 1) % state.patrolPoints.length;
        state.patrolResolvedIndex = -1;
        state.phase = "return_center";
        state.pauseUntilTick = ctx.tick + WAYPOINT_PAUSE_TICKS;
        state.waypointStartTick = ctx.tick;
        state.lastNavTick = -999;
        return SkillResult.running();
      }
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
      const resolved = resolvePatrolWaypoint(ctx, nextPoint);
      if (resolved) {
        state.patrolPoints[state.patrolIndex] = resolved;
        state.patrolResolvedIndex = state.patrolIndex;
      } else {
        // Fall back through center if next patrol point has no valid surface
        state.patrolResolvedIndex = -1;
        state.phase = "return_center";
      }
      state.pauseUntilTick = ctx.tick + WAYPOINT_PAUSE_TICKS;
      state.waypointStartTick = ctx.tick;
      state.lastNavTick = -999;
      return SkillResult.running();
    }

    if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      lookAtPos(ctx, waypoint);
      navigateTo(ctx, waypoint, 0.95);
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

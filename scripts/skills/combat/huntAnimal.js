import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  equipBestWeapon,
  getBlockSafe,
  isEntityAlive,
  isEntityValid,
  lookAtEntity,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  navigateToEntity,
  stopMoving
} from "../../core/primitives.js";

const SEARCH_RADIUS = 28;
const DEFAULT_KILL_COUNT = 3;
const ATTACK_REACH = 3.0;
const ATTACK_COOLDOWN_TICKS = 10;
const NAV_REFRESH_TICKS = 8;
const CHASE_TIMEOUT_TICKS = 200;
const STALL_WINDOW_TICKS = 25;
const STALL_MIN_MOVE = 0.4;
const MAX_CHASE_STALLS = 3;
const DROP_SEARCH_RADIUS = 8;
const DROP_SPAWN_WAIT_TICKS = 6;
const DROP_COLLECT_TIMEOUT_TICKS = 50;
const MAX_DROP_CHECKS = 20;

const FOOD_MOBS = new Set([
  "minecraft:cow",
  "minecraft:pig",
  "minecraft:sheep",
  "minecraft:chicken"
]);

const DROP_HAZARD_IDS = new Set([
  "minecraft:lava",
  "minecraft:flowing_lava",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:magma"
]);

function getEntityHealth(entity) {
  try {
    const comp = entity?.getComponent?.("minecraft:health");
    return typeof comp?.currentValue === "number" ? comp.currentValue : null;
  } catch {
    return null;
  }
}

function findNearestFoodMob(ctx, ignoredIds) {
  if (!isEntityValid(ctx?.bot)) return null;
  const botPos = ctx.bot.location;

  let entities;
  try {
    entities = ctx.dimension?.getEntities?.({
      location: botPos,
      maxDistance: SEARCH_RADIUS
    });
  } catch {
    return null;
  }

  if (!entities || entities.length === 0) return null;

  let nearest = null;
  let nearestDist = Infinity;

  for (const entity of entities) {
    if (!isEntityAlive(entity)) continue;
    if (!FOOD_MOBS.has(entity.typeId)) continue;
    if (ignoredIds && entity.id && ignoredIds.has(entity.id)) continue;

    try {
      const d = dist(botPos, entity.location);
      if (d <= SEARCH_RADIUS && d < nearestDist) {
        nearest = entity;
        nearestDist = d;
      }
    } catch {}
  }

  return nearest;
}

function findNearestDrop(ctx, anchorPos) {
  if (!isEntityValid(ctx?.bot)) return null;
  const botPos = ctx.bot.location;
  const origin = anchorPos ?? botPos;

  const candidates = [];
  const seen = new Set();

  const consider = (entity) => {
    if (!isEntityValid(entity)) return;
    if (entity.typeId !== "minecraft:item") return;
    const key = entity.id ?? entity;
    if (seen.has(key)) return;

    try {
      const loc = entity.location;
      const fromAnchor = dist(origin, loc);
      const fromBot = dist(botPos, loc);
      if (fromAnchor > DROP_SEARCH_RADIUS && fromBot > DROP_SEARCH_RADIUS) return;
      seen.add(key);
      candidates.push({ entity, loc, dist: fromBot });
    } catch {}
  };

  if (Array.isArray(ctx.sensors?.nearbyDrops)) {
    for (const drop of ctx.sensors.nearbyDrops) {
      consider(drop);
    }
  }

  try {
    const items = ctx.dimension?.getEntities?.({
      location: origin,
      maxDistance: DROP_SEARCH_RADIUS,
      type: "minecraft:item"
    });
    if (items) {
      for (const item of items) {
        consider(item);
      }
    }
  } catch {}

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => a.dist - b.dist);

  let checks = 0;
  for (const cand of candidates) {
    if (checks + 2 > MAX_DROP_CHECKS) break;

    const atDrop = getBlockSafe(ctx.dimension, cand.loc);
    checks++;
    if (atDrop && DROP_HAZARD_IDS.has(atDrop.typeId)) continue;

    const belowDrop = getBlockSafe(ctx.dimension, {
      x: cand.loc.x,
      y: cand.loc.y - 0.5,
      z: cand.loc.z
    });
    checks++;
    if (belowDrop && DROP_HAZARD_IDS.has(belowDrop.typeId)) continue;

    if (checks > 0) ctx.budget?.consumeScan?.(checks);
    return cand.entity;
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return null;
}

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

export default defineSkill({
  id: "huntAnimal",
  category: "combat",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Hunts nearby cows, pigs, sheep, or chickens within 28 blocks until count killed and collects drops.",

  canRun(ctx) {
    if (!isEntityValid(ctx?.bot)) return false;
    return findNearestFoodMob(ctx, null) !== null;
  },

  start(ctx, args) {
    const params = args ?? ctx.args ?? {};
    const state = ctx.skillState;
    const { slot } = equipBestWeapon(ctx.bot);

    state.targetCount = Math.max(1, Math.floor(Number(params.count ?? DEFAULT_KILL_COUNT)));
    state.killed = 0;
    state.weaponSlot = slot;
    state.ignoredIds = new Set();
    state.phase = "search";
    state.target = null;
    state.targetId = null;
    state.lastTargetPos = null;
    state.hadHit = false;
    state.chaseStartTick = ctx.tick;
    state.lastAttackTick = -999;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    try {
      state.lastProgressPos = isEntityValid(ctx.bot) ? { ...ctx.bot.location } : null;
    } catch {
      state.lastProgressPos = null;
    }
    state.stallCount = 0;
    state.dropAnchor = null;
    state.collectStartTick = -999;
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
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const bot = ctx.bot;
    const state = ctx.skillState;

    // Phase 1: Pick next passive food mob within 28 blocks
    if (state.phase === "search") {
      if (state.killed >= state.targetCount) {
        return SkillResult.success(`hunted ${state.killed} animals`);
      }

      const mob = findNearestFoodMob(ctx, state.ignoredIds);
      if (!mob) {
        return state.killed > 0
          ? SkillResult.failed("insufficient_animals")
          : SkillResult.failed("no_animals_nearby");
      }

      state.target = mob;
      state.targetId = mob.id ?? null;
      state.lastTargetPos = { ...mob.location };
      state.hadHit = false;
      state.chaseStartTick = ctx.tick;
      state.lastNavTick = -999;
      state.lastProgressTick = ctx.tick;
      state.lastProgressPos = { ...bot.location };
      state.stallCount = 0;
      state.phase = "hunt";
    }

    // Phase 2: Chase and kill current animal
    if (state.phase === "hunt") {
      const target = state.target;

      const alive = isEntityAlive(target);
      if (!alive) {
        const hp = isEntityValid(target) ? getEntityHealth(target) : null;
        if (state.hadHit || (hp !== null && hp <= 0)) {
          state.killed++;
          state.dropAnchor = state.lastTargetPos ?? { ...bot.location };
          state.collectStartTick = ctx.tick;
          state.lastNavTick = -999;
          state.target = null;
          state.targetId = null;
          state.phase = "collect";
          return SkillResult.running();
        }

        // Vanished without engagement -> pick another mob
        if (state.targetId) state.ignoredIds.add(state.targetId);
        state.target = null;
        state.targetId = null;
        state.phase = "search";
        return SkillResult.running();
      }

      let botPos;
      let targetPos;
      let d;
      try {
        botPos = bot.location;
        targetPos = target.location;
        d = dist(botPos, targetPos);
      } catch {
        if (state.targetId) state.ignoredIds.add(state.targetId);
        state.target = null;
        state.targetId = null;
        state.phase = "search";
        return SkillResult.running();
      }

      if (d > SEARCH_RADIUS + 8 || ctx.tick - state.chaseStartTick > CHASE_TIMEOUT_TICKS) {
        if (state.targetId) state.ignoredIds.add(state.targetId);
        state.target = null;
        state.targetId = null;
        state.phase = "search";
        return SkillResult.running();
      }

      state.lastTargetPos = { ...targetPos };

      if (state.weaponSlot !== -1) {
        try {
          bot.selectedSlotIndex = state.weaponSlot;
        } catch {}
      }

      lookAtEntity(ctx, target);

      if (d <= ATTACK_REACH) {
        state.stallCount = 0;
        state.lastProgressTick = ctx.tick;
        state.lastProgressPos = { ...botPos };
        state.lastNavTick = -999;

        setSprintingSafe(bot, false);
        stopMoving(ctx);

        if (ctx.tick - state.lastAttackTick >= ATTACK_COOLDOWN_TICKS) {
          try {
            if (typeof bot.attackEntity === "function") {
              bot.attackEntity(target);
            } else {
              bot.attack?.();
            }
          } catch {
            return SkillResult.failed("attack_failed");
          }

          state.hadHit = true;
          state.lastAttackTick = ctx.tick;

          const postHp = getEntityHealth(target);
          if (postHp !== null && postHp <= 0) {
            state.killed++;
            state.dropAnchor = { ...targetPos };
            state.collectStartTick = ctx.tick;
            state.lastNavTick = -999;
            state.target = null;
            state.targetId = null;
            state.phase = "collect";
          }
        }
      } else {
        setSprintingSafe(bot, d > 4);
        if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
          navigateToEntity(ctx, target, 1.0);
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
              if (state.targetId) state.ignoredIds.add(state.targetId);
              state.target = null;
              state.targetId = null;
              state.stallCount = 0;
              state.phase = "search";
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

    // Phase 3: Walk over safe drops near the kill site
    if (state.phase === "collect") {
      setSprintingSafe(bot, false);
      const elapsed = ctx.tick - state.collectStartTick;
      const drop = findNearestDrop(ctx, state.dropAnchor);

      if (drop) {
        try {
          const dropPos = drop.location;
          lookAtPos(ctx, dropPos);
          if (dist(bot.location, dropPos) <= 2.5) {
            moveDirectTo(ctx, dropPos, 1.0);
          } else if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
            navigateTo(ctx, dropPos, 1.0);
            state.lastNavTick = ctx.tick;
          }
        } catch {}

        if (elapsed < DROP_COLLECT_TIMEOUT_TICKS) {
          return SkillResult.running();
        }
      } else if (elapsed < DROP_SPAWN_WAIT_TICKS && state.dropAnchor) {
        // Walk onto the kill spot while drop entities spawn
        if (dist(bot.location, state.dropAnchor) > 1.2) {
          lookAtPos(ctx, state.dropAnchor);
          moveDirectTo(ctx, state.dropAnchor, 1.0);
        }
        return SkillResult.running();
      }

      stopMoving(ctx);

      if (state.killed >= state.targetCount) {
        return SkillResult.success(`hunted ${state.killed} animals`);
      }

      state.phase = "search";
      return SkillResult.running();
    }

    return SkillResult.failed("invalid_state");
  },

  stop(ctx) {
    if (ctx?.bot) {
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
    }
  }
});

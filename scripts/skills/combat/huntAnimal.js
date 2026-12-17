import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  lookAtEntity,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  selectItemMatching,
  stopMoving
} from "../../core/primitives.js";

const SEARCH_RADIUS = 28;
const DEFAULT_KILL_COUNT = 3;
const ATTACK_REACH = 3.0;
const ATTACK_COOLDOWN_TICKS = 10;
const NAV_REFRESH_TICKS = 8;
const CHASE_TIMEOUT_TICKS = 200;
const DROP_SEARCH_RADIUS = 8;
const DROP_SPAWN_WAIT_TICKS = 6;
const DROP_COLLECT_TIMEOUT_TICKS = 50;

const FOOD_MOBS = new Set([
  "minecraft:cow",
  "minecraft:pig",
  "minecraft:sheep",
  "minecraft:chicken"
]);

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

function getEntityHealth(entity) {
  try {
    const comp = entity?.getComponent?.("minecraft:health");
    return typeof comp?.currentValue === "number" ? comp.currentValue : null;
  } catch {
    return null;
  }
}

function isEntityAlive(entity) {
  if (!isEntityValid(entity)) return false;
  const hp = getEntityHealth(entity);
  return hp === null || hp > 0;
}

function equipBestWeapon(bot) {
  for (const weaponId of WEAPON_PRIORITY) {
    const slot = selectItemMatching(bot, (id) => id === weaponId);
    if (slot !== -1) return slot;
  }
  return -1;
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

  let best = null;
  let bestDist = Infinity;

  const consider = (entity) => {
    if (!isEntityValid(entity)) return;
    if (entity.typeId !== "minecraft:item") return;
    try {
      const fromAnchor = dist(origin, entity.location);
      const fromBot = dist(botPos, entity.location);
      if (fromAnchor > DROP_SEARCH_RADIUS && fromBot > DROP_SEARCH_RADIUS) return;
      if (fromBot < bestDist) {
        best = entity;
        bestDist = fromBot;
      }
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

  return best;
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

    state.targetCount = Math.max(1, Math.floor(Number(params.count ?? DEFAULT_KILL_COUNT)));
    state.killed = 0;
    state.weaponSlot = equipBestWeapon(ctx.bot);
    state.ignoredIds = new Set();
    state.phase = "search";
    state.target = null;
    state.targetId = null;
    state.lastTargetPos = null;
    state.hadHit = false;
    state.chaseStartTick = ctx.tick;
    state.lastAttackTick = -999;
    state.lastNavTick = -999;
    state.dropAnchor = null;
    state.collectStartTick = -999;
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
          state.phase = "collect";
          return SkillResult.running();
        }

        // Vanished without engagement -> pick another mob
        if (state.targetId) state.ignoredIds.add(state.targetId);
        state.target = null;
        state.phase = "search";
        return SkillResult.running();
      }

      let targetPos;
      let d;
      try {
        targetPos = target.location;
        d = dist(bot.location, targetPos);
      } catch {
        if (state.targetId) state.ignoredIds.add(state.targetId);
        state.target = null;
        state.phase = "search";
        return SkillResult.running();
      }

      if (d > SEARCH_RADIUS + 8 || ctx.tick - state.chaseStartTick > CHASE_TIMEOUT_TICKS) {
        if (state.targetId) state.ignoredIds.add(state.targetId);
        state.target = null;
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
            state.phase = "collect";
          }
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

    // Phase 3: Walk over drops near the kill site
    if (state.phase === "collect") {
      setSprintingSafe(bot, false);
      const elapsed = ctx.tick - state.collectStartTick;
      const drop = findNearestDrop(ctx, state.dropAnchor);

      if (drop) {
        try {
          const dropPos = drop.location;
          lookAtPos(ctx, dropPos);
          moveDirectTo(ctx, dropPos, 1.1);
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

import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  distSq,
  floorPos,
  getBlockSafe,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const DEFAULT_RADIUS = 14;
const MAX_BLOCK_CHECKS_PER_TICK = 24;
const NAV_REFRESH_TICKS = 10;
const ITEM_TIMEOUT_TICKS = 100;
const OVERALL_TIMEOUT_TICKS = 400;
const CLOSE_STUCK_TICKS = 24;
const PROGRESS_WINDOW_TICKS = 40;

const HAZARD_IDS = new Set([
  "minecraft:lava",
  "minecraft:flowing_lava",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:magma"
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

function readBlockBudgeted(ctx, pos, tracker) {
  if (tracker.checks >= MAX_BLOCK_CHECKS_PER_TICK) return { ok: false, block: null };
  if (ctx.budget?.canScan?.() === false) return { ok: false, block: null };
  const block = getBlockSafe(ctx.dimension, pos);
  tracker.checks++;
  ctx.budget?.consumeScan?.(1);
  return { ok: true, block };
}

function checkItemHazard(ctx, itemPos, tracker) {
  const p = floorPos(itemPos);
  const r1 = readBlockBudgeted(ctx, p, tracker);
  if (!r1.ok) return { deferred: true, unsafe: false };
  if (r1.block && HAZARD_IDS.has(r1.block.typeId)) return { deferred: false, unsafe: true };

  const r2 = readBlockBudgeted(ctx, { x: p.x, y: p.y - 1, z: p.z }, tracker);
  if (!r2.ok) return { deferred: true, unsafe: false };
  if (r2.block && HAZARD_IDS.has(r2.block.typeId)) return { deferred: false, unsafe: true };

  return { deferred: false, unsafe: false };
}

function queryNearbyItems(ctx, radius) {
  try {
    const botPos = ctx.bot.location;
    const entities = ctx.dimension?.getEntities?.({
      location: botPos,
      maxDistance: radius,
      type: "minecraft:item"
    }) ?? [];
    return entities
      .filter((e) => isEntityValid(e))
      .sort((a, b) => distSq(botPos, a.location) - distSq(botPos, b.location));
  } catch {
    return [];
  }
}

function getRadius(ctx, args) {
  const opts = args ?? ctx?.args ?? {};
  return Math.max(1, Number.isFinite(opts.radius) ? opts.radius : DEFAULT_RADIUS);
}

export default defineSkill({
  id: "collectDrops",
  category: "gathering",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Queries nearby minecraft:item entities within args.radius (default 14), skips items in lava or fire, and walks over them.",

  canRun(ctx, args = {}) {
    if (!isEntityValid(ctx?.bot)) return false;
    const radius = getRadius(ctx, args);
    return queryNearbyItems(ctx, radius).length > 0;
  },

  start(ctx, args = {}) {
    const state = ctx.skillState;
    state.radius = getRadius(ctx, args);
    state.startTick = ctx.tick;
    state.collected = 0;
    state.fullBlocked = 0;
    state.skippedIds = new Set();
    state.currentItem = null;
    state.itemStartTick = ctx.tick;
    state.lastNavTick = -999;
    state.lastHazardTick = -999;
    state.lastProgressTick = ctx.tick;
    state.lastBotPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    state.closeTicks = 0;
    state.pendingScan = [];
    state.scanIdx = 0;
  },

  tick(ctx, args = {}) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!Number.isFinite(state.radius)) {
      state.radius = getRadius(ctx, args);
      state.startTick = ctx.tick;
      state.collected = 0;
      state.fullBlocked = 0;
      state.skippedIds = new Set();
      state.pendingScan = [];
      state.scanIdx = 0;
    }

    const bot = ctx.bot;
    const botPos = bot.location;
    const tracker = { checks: 0 };

    const finish = () => {
      stopMoving(ctx);
      if (state.collected > 0) {
        return SkillResult.success(`collected ${state.collected} drop(s)`);
      }
      if (state.fullBlocked > 0) {
        return SkillResult.failed("inventory_full");
      }
      return SkillResult.failed("no_safe_drops");
    };

    if (ctx.tick - state.startTick >= OVERALL_TIMEOUT_TICKS) {
      return finish();
    }

    // Track and walk over active item drop
    if (state.currentItem) {
      if (!isEntityValid(state.currentItem)) {
        state.collected++;
        state.currentItem = null;
        state.pendingScan = [];
        state.scanIdx = 0;
        return SkillResult.running();
      }

      let itemPos;
      try {
        itemPos = state.currentItem.location;
      } catch {
        state.currentItem = null;
        return SkillResult.running();
      }

      const d = dist(botPos, itemPos);

      // Re-check periodically in case item slid into lava or fire
      if (ctx.tick - state.lastHazardTick >= 10) {
        const hz = checkItemHazard(ctx, itemPos, tracker);
        if (!hz.deferred) {
          state.lastHazardTick = ctx.tick;
          if (hz.unsafe) {
            state.skippedIds.add(state.currentItem.id);
            state.currentItem = null;
            return SkillResult.running();
          }
        }
      }

      if (d > state.radius + 4) {
        state.skippedIds.add(state.currentItem.id);
        state.currentItem = null;
        return SkillResult.running();
      }

      // Standing directly on top of item without picking it up -> inventory likely full
      if (d <= 1.5) {
        state.closeTicks++;
        if (state.closeTicks >= CLOSE_STUCK_TICKS) {
          state.skippedIds.add(state.currentItem.id);
          state.fullBlocked++;
          state.currentItem = null;
          return SkillResult.running();
        }
      } else {
        state.closeTicks = 0;
      }

      if (ctx.tick - state.itemStartTick >= ITEM_TIMEOUT_TICKS) {
        state.skippedIds.add(state.currentItem.id);
        state.currentItem = null;
        return SkillResult.running();
      }

      if (ctx.tick - state.lastProgressTick >= PROGRESS_WINDOW_TICKS) {
        if (state.lastBotPos && dist(botPos, state.lastBotPos) < 0.35 && d > 1.6) {
          state.skippedIds.add(state.currentItem.id);
          state.currentItem = null;
          return SkillResult.running();
        }
        state.lastBotPos = { x: botPos.x, y: botPos.y, z: botPos.z };
        state.lastProgressTick = ctx.tick;
      }

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS || d <= 2.5) {
        lookAtPos(ctx, itemPos);
        if (d <= 3.0) {
          moveDirectTo(ctx, itemPos, 1.1);
        } else {
          const nav = navigateTo(ctx, itemPos, 1.1);
          if (!nav) moveDirectTo(ctx, itemPos, 1.1);
        }
        state.lastNavTick = ctx.tick;
      }

      return SkillResult.running();
    }

    // Acquire next safe item drop (budget-capped hazard checks)
    if (state.pendingScan.length === 0) {
      state.pendingScan = queryNearbyItems(ctx, state.radius).filter(
        (e) => !state.skippedIds.has(e.id)
      );
      state.scanIdx = 0;

      if (state.pendingScan.length === 0) {
        return finish();
      }
    }

    while (state.scanIdx < state.pendingScan.length) {
      const candidate = state.pendingScan[state.scanIdx];
      if (!isEntityValid(candidate) || state.skippedIds.has(candidate.id)) {
        state.scanIdx++;
        continue;
      }

      let itemPos;
      try {
        itemPos = candidate.location;
      } catch {
        state.scanIdx++;
        continue;
      }

      const hz = checkItemHazard(ctx, itemPos, tracker);
      if (hz.deferred) return SkillResult.running();

      state.scanIdx++;
      if (hz.unsafe) {
        state.skippedIds.add(candidate.id);
        continue;
      }

      state.currentItem = candidate;
      state.itemStartTick = ctx.tick;
      state.lastNavTick = -999;
      state.lastHazardTick = ctx.tick;
      state.lastProgressTick = ctx.tick;
      state.lastBotPos = { x: botPos.x, y: botPos.y, z: botPos.z };
      state.closeTicks = 0;
      state.pendingScan = [];
      state.scanIdx = 0;
      return SkillResult.running();
    }

    state.pendingScan = [];
    state.scanIdx = 0;
    return finish();
  },

  stop(ctx) {
    if (ctx?.bot) stopMoving(ctx);
  }
});

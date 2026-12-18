import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  getBlockSafe,
  isEntityValid,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const DEFAULT_RADIUS = 14;
const DEFAULT_TIMEOUT_TICKS = 300;
const MAX_BLOCK_CHECKS = 24;
const NAV_REFRESH_TICKS = 15;
const STALL_CHECK_TICKS = 25;
const MAX_STALL_COUNT = 3;
const STAND_GIVEUP_TICKS = 20;

const HAZARD_IDS = new Set([
  "minecraft:lava",
  "minecraft:flowing_lava",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:magma"
]);

function getArgs(ctx, args) {
  return args ?? ctx?.args ?? {};
}

function getRadius(ctx, args) {
  const eff = getArgs(ctx, args);
  return Number.isFinite(eff.radius) && eff.radius > 0 ? eff.radius : DEFAULT_RADIUS;
}

function isDropInHazard(ctx, dropPos) {
  const atBlock = getBlockSafe(ctx.dimension, dropPos);
  const belowBlock = getBlockSafe(ctx.dimension, {
    x: dropPos.x,
    y: dropPos.y - 0.5,
    z: dropPos.z
  });

  if (atBlock && HAZARD_IDS.has(atBlock.typeId)) return true;
  if (belowBlock && HAZARD_IDS.has(belowBlock.typeId)) return true;
  return false;
}

function findNextSafeDrop(ctx, state) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) return { waiting: true, entity: null };

  let items;
  try {
    items = ctx.dimension.getEntities({
      type: "minecraft:item",
      location: ctx.bot.location,
      maxDistance: state.radius
    });
  } catch {
    return { waiting: false, entity: null };
  }

  if (!items || items.length === 0) return { waiting: false, entity: null };

  const botPos = ctx.bot.location;
  const candidates = [];
  for (const item of items) {
    if (!isEntityValid(item)) continue;
    if (state.skippedIds.has(item.id)) continue;
    try {
      const d = dist(botPos, item.location);
      if (d <= state.radius) {
        candidates.push({ item, d });
      }
    } catch {}
  }

  candidates.sort((a, b) => a.d - b.d);

  let checks = 0;
  let chosen = null;

  for (const c of candidates) {
    if (checks + 2 > MAX_BLOCK_CHECKS) break;
    let loc;
    try {
      loc = c.item.location;
    } catch {
      continue;
    }

    const unsafe = isDropInHazard(ctx, loc);
    checks += 2;

    if (unsafe) {
      state.skippedIds.add(c.item.id);
      state.sawSkipped = true;
      continue;
    }

    chosen = c.item;
    break;
  }

  if (checks > 0) ctx.budget?.consumeScan?.(checks);
  return { waiting: false, entity: chosen };
}

export default defineSkill({
  id: "collectDrops",
  category: "gathering",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Queries nearby minecraft:item entities within args.radius (default 14), skips drops in lava/fire, and walks over them to pick up.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx?.bot)) return false;
    if (Array.isArray(ctx.sensors?.nearbyDrops) && ctx.sensors.nearbyDrops.length > 0) {
      return true;
    }
    const radius = getRadius(ctx, args);
    try {
      const items = ctx.dimension?.getEntities?.({
        type: "minecraft:item",
        location: ctx.bot.location,
        maxDistance: radius
      });
      return Boolean(items && items.length > 0);
    } catch {
      return false;
    }
  },

  start(ctx, args) {
    const eff = getArgs(ctx, args);
    const state = ctx.skillState;

    state.radius = getRadius(ctx, args);
    state.timeoutTicks =
      Number.isFinite(eff.timeoutTicks) && eff.timeoutTicks > 0
        ? eff.timeoutTicks
        : DEFAULT_TIMEOUT_TICKS;
    state.startTick = ctx.tick;
    state.collected = 0;
    state.sawSkipped = false;
    state.skippedIds = new Set();

    state.currentDrop = null;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    state.stallCount = 0;
    state.standTicks = 0;
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;

    if (ctx.tick - state.startTick >= state.timeoutTicks) {
      stopMoving(ctx);
      return state.collected > 0
        ? SkillResult.success(`collected ${state.collected} drops`)
        : SkillResult.failed("collect_timeout");
    }

    // Count item as collected once the tracked entity disappears
    if (state.currentDrop && !isEntityValid(state.currentDrop)) {
      state.collected++;
      state.currentDrop = null;
      state.standTicks = 0;
      state.stallCount = 0;
    }

    if (!state.currentDrop) {
      const next = findNextSafeDrop(ctx, state);
      if (next.waiting) return SkillResult.running();

      if (!next.entity) {
        stopMoving(ctx);
        if (state.collected > 0) {
          return SkillResult.success(`collected ${state.collected} drops`);
        }
        return state.sawSkipped
          ? SkillResult.failed("drops_unreachable")
          : SkillResult.failed("no_drops");
      }

      state.currentDrop = next.entity;
      state.lastNavTick = -999;
      state.lastProgressTick = ctx.tick;
      state.lastProgressPos = { ...ctx.bot.location };
      state.stallCount = 0;
      state.standTicks = 0;
    }

    let botPos;
    let dropPos;
    try {
      botPos = ctx.bot.location;
      dropPos = state.currentDrop.location;
    } catch {
      state.currentDrop = null;
      return SkillResult.running();
    }

    // Re-verify drop has not drifted into lava or fire
    if (ctx.tick % 10 === 0 && (!ctx.budget?.canScan || ctx.budget.canScan())) {
      const unsafe = isDropInHazard(ctx, dropPos);
      ctx.budget?.consumeScan?.(2);
      if (unsafe) {
        state.skippedIds.add(state.currentDrop.id);
        state.sawSkipped = true;
        state.currentDrop = null;
        stopMoving(ctx);
        return SkillResult.running();
      }
    }

    const d = dist(botPos, dropPos);
    if (d <= 1.25) {
      lookAtPos(ctx, dropPos);
      moveDirectTo(ctx, dropPos, 1.0);
      state.standTicks++;
      if (state.standTicks >= STAND_GIVEUP_TICKS) {
        // Inventory likely full or item stuck in geometry
        state.skippedIds.add(state.currentDrop.id);
        state.sawSkipped = true;
        state.currentDrop = null;
        state.standTicks = 0;
      }
      return SkillResult.running();
    }

    state.standTicks = 0;

    if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      lookAtPos(ctx, dropPos);
      navigateTo(ctx, dropPos, 1.0);
      state.lastNavTick = ctx.tick;
    }

    if (ctx.tick - state.lastProgressTick >= STALL_CHECK_TICKS) {
      const moved = state.lastProgressPos ? dist(botPos, state.lastProgressPos) : 0;
      if (moved >= 0.4) {
        state.stallCount = 0;
      } else {
        state.stallCount++;
        if (state.stallCount >= MAX_STALL_COUNT) {
          state.skippedIds.add(state.currentDrop.id);
          state.sawSkipped = true;
          state.currentDrop = null;
          stopMoving(ctx);
          return SkillResult.running();
        }
        try {
          ctx.bot.jump();
        } catch {}
        navigateTo(ctx, dropPos, 1.0);
        state.lastNavTick = ctx.tick;
      }
      state.lastProgressPos = { ...botPos };
      state.lastProgressTick = ctx.tick;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) stopMoving(ctx);
  }
});

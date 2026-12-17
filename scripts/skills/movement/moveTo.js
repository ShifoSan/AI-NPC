import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const DEFAULT_RANGE = 2.5;
const DEFAULT_SPEED = 1.0;
const NAV_REFRESH_TICKS = 20;
const STALL_CHECK_TICKS = 25;
const MIN_PROGRESS_DIST = 0.5;
const MAX_STALL_COUNT = 3;
const MAX_NAV_FAILS = 3;

function isBotValid(bot) {
  if (!bot) return false;
  try {
    if (typeof bot.isValid === "function") return bot.isValid();
    if (typeof bot.isValid === "boolean") return bot.isValid;
    return Boolean(bot.location);
  } catch {
    return false;
  }
}

function getArgs(ctx, args) {
  return args ?? ctx?.args ?? {};
}

function parsePos(pos) {
  if (!pos || typeof pos !== "object") return null;
  const x = Number(pos.x);
  const y = Number(pos.y);
  const z = Number(pos.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return null;
  }
  return { x, y, z };
}

function isNavEmpty(nav) {
  if (!nav) return true;
  if (Array.isArray(nav.path)) return nav.path.length === 0;
  return nav.isFullPath === false;
}

export default defineSkill({
  id: "moveTo",
  category: "movement",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Navigates to args.pos within args.range (default 2.5), failing with path_blocked if unreachable or timed out.",

  canRun(ctx, args) {
    if (!isBotValid(ctx?.bot)) return false;
    const eff = getArgs(ctx, args);
    return parsePos(eff.pos) !== null;
  },

  start(ctx, args) {
    const eff = getArgs(ctx, args);
    const state = ctx.skillState;
    const targetPos = parsePos(eff.pos);
    const range = Number.isFinite(eff.range) && eff.range > 0 ? eff.range : DEFAULT_RANGE;
    const rawSpeed = Number.isFinite(eff.speed) ? eff.speed : DEFAULT_SPEED;
    const speed = Math.min(1.0, Math.max(0.05, rawSpeed));

    state.targetPos = targetPos;
    state.range = range;
    state.speed = speed;
    state.startTick = ctx.tick;
    state.lastNavTick = ctx.tick;
    state.lastProgressTick = ctx.tick;
    state.stallCount = 0;
    state.navFailCount = 0;

    if (!isBotValid(ctx?.bot) || !targetPos) {
      state.timeoutTicks = 120;
      state.lastProgressPos = null;
      state.bestDist = Infinity;
      return;
    }

    const botPos = ctx.bot.location;
    const initialDist = dist(botPos, targetPos);
    state.lastProgressPos = { x: botPos.x, y: botPos.y, z: botPos.z };
    state.bestDist = initialDist;
    state.timeoutTicks =
      Number.isFinite(eff.timeoutTicks) && eff.timeoutTicks > 0
        ? eff.timeoutTicks
        : Math.min(600, Math.max(120, Math.ceil(initialDist * 14) + 80));

    if (initialDist <= range) return;

    lookAtPos(ctx, state.targetPos);
    const nav = navigateTo(ctx, state.targetPos, state.speed);
    if (isNavEmpty(nav)) {
      state.navFailCount = 1;
      moveDirectTo(ctx, state.targetPos, state.speed);
    }
  },

  tick(ctx) {
    if (!isBotValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.targetPos) return SkillResult.failed("invalid_pos");

    let botPos;
    try {
      botPos = ctx.bot.location;
    } catch {
      return SkillResult.failed("bot_invalid");
    }

    const d = dist(botPos, state.targetPos);
    if (d <= state.range) {
      stopMoving(ctx);
      return SkillResult.success("arrived");
    }

    if (ctx.tick - state.startTick >= state.timeoutTicks) {
      stopMoving(ctx);
      return SkillResult.failed("path_blocked");
    }

    if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      lookAtPos(ctx, state.targetPos);
      const nav = navigateTo(ctx, state.targetPos, state.speed);
      state.lastNavTick = ctx.tick;

      if (isNavEmpty(nav)) {
        state.navFailCount++;
        moveDirectTo(ctx, state.targetPos, state.speed);
        if (state.navFailCount >= MAX_NAV_FAILS && state.stallCount >= 1) {
          stopMoving(ctx);
          return SkillResult.failed("path_blocked");
        }
      } else {
        state.navFailCount = 0;
      }
    }

    if (ctx.tick - state.lastProgressTick >= STALL_CHECK_TICKS) {
      const moved = state.lastProgressPos ? dist(botPos, state.lastProgressPos) : 0;
      const gotCloser = d <= state.bestDist - MIN_PROGRESS_DIST;

      if (moved >= MIN_PROGRESS_DIST || gotCloser) {
        state.stallCount = 0;
        if (d < state.bestDist) state.bestDist = d;
      } else {
        state.stallCount++;
        if (state.stallCount >= MAX_STALL_COUNT || state.navFailCount >= MAX_NAV_FAILS) {
          stopMoving(ctx);
          return SkillResult.failed("path_blocked");
        }
        try {
          ctx.bot.jump();
        } catch {}
        const nav = navigateTo(ctx, state.targetPos, state.speed);
        if (isNavEmpty(nav)) {
          moveDirectTo(ctx, state.targetPos, state.speed);
        }
        state.lastNavTick = ctx.tick;
      }

      state.lastProgressPos = { x: botPos.x, y: botPos.y, z: botPos.z };
      state.lastProgressTick = ctx.tick;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    if (ctx?.bot) stopMoving(ctx);
  }
});

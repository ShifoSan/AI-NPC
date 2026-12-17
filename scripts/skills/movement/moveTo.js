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
const PROGRESS_WINDOW_TICKS = 30;
const MIN_MOVE_DIST = 0.4;
const MIN_IMPROVE_DIST = 0.35;
const MAX_STALL_WINDOWS = 3;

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

function parsePos(pos) {
  if (!pos || typeof pos !== "object") return null;
  const x = Number(pos.x);
  const y = Number(pos.y);
  const z = Number(pos.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

function issueMove(ctx, state) {
  lookAtPos(ctx, state.targetPos);
  const nav = navigateTo(ctx, state.targetPos, state.speed);
  const noPath =
    !nav ||
    (nav.isFullPath === false && (!Array.isArray(nav.path) || nav.path.length === 0));

  if (noPath) {
    state.badPathCount++;
    moveDirectTo(ctx, state.targetPos, state.speed);
  } else {
    state.badPathCount = 0;
  }
  state.lastNavTick = ctx.tick;
}

export default defineSkill({
  id: "moveTo",
  category: "movement",
  priority: SkillPriority.COMMAND,
  interruptible: true,
  isReflex: false,
  description: "Navigates to args.pos within args.range (default 2.5) and fails with path_blocked if unreachable.",

  canRun(ctx, args = {}) {
    if (!isBotValid(ctx?.bot)) return false;
    const opts = args ?? ctx?.args ?? {};
    return parsePos(opts.pos) !== null;
  },

  start(ctx, args = {}) {
    const opts = args ?? ctx?.args ?? {};
    const state = ctx.skillState;
    const targetPos = parsePos(opts.pos);

    state.targetPos = targetPos;
    state.range = Math.max(0.5, Number.isFinite(opts.range) ? opts.range : DEFAULT_RANGE);
    state.speed = Number.isFinite(opts.speed) ? opts.speed : DEFAULT_SPEED;
    state.startTick = ctx.tick;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    state.stallCount = 0;
    state.badPathCount = 0;

    if (!isBotValid(ctx?.bot) || !targetPos) return;

    const botPos = ctx.bot.location;
    const initialDist = dist(botPos, targetPos);
    state.lastPos = { x: botPos.x, y: botPos.y, z: botPos.z };
    state.bestDist = initialDist;
    state.timeoutTicks = Number.isFinite(opts.timeoutTicks)
      ? Math.max(40, opts.timeoutTicks)
      : Math.min(600, Math.max(120, Math.ceil(initialDist * 14) + 80));

    if (initialDist > state.range) {
      setSprintingSafe(ctx.bot, initialDist > 8);
      issueMove(ctx, state);
    }
  },

  tick(ctx, args = {}) {
    if (!isBotValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.targetPos) {
      const opts = args ?? ctx?.args ?? {};
      state.targetPos = parsePos(opts.pos);
      if (!state.targetPos) return SkillResult.failed("invalid_target");
      state.range = Math.max(0.5, Number.isFinite(opts.range) ? opts.range : DEFAULT_RANGE);
      state.speed = Number.isFinite(opts.speed) ? opts.speed : DEFAULT_SPEED;
      state.startTick = state.startTick ?? ctx.tick;
      state.lastProgressTick = ctx.tick;
      state.lastNavTick = -999;
      state.stallCount = 0;
      state.badPathCount = 0;
      const p = ctx.bot.location;
      state.lastPos = { x: p.x, y: p.y, z: p.z };
      state.bestDist = dist(p, state.targetPos);
      state.timeoutTicks = Math.min(600, Math.max(120, Math.ceil(state.bestDist * 14) + 80));
    }

    const bot = ctx.bot;
    const botPos = bot.location;
    const d = dist(botPos, state.targetPos);

    if (d <= state.range) {
      setSprintingSafe(bot, false);
      stopMoving(ctx);
      return SkillResult.success("arrived");
    }

    if (ctx.tick - state.startTick >= state.timeoutTicks) {
      setSprintingSafe(bot, false);
      stopMoving(ctx);
      return SkillResult.failed("path_blocked");
    }

    setSprintingSafe(bot, d > 8);

    if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
      issueMove(ctx, state);
    }

    if (ctx.tick - state.lastProgressTick >= PROGRESS_WINDOW_TICKS) {
      const moved = dist(botPos, state.lastPos);
      const improved = state.bestDist - d;
      if (d < state.bestDist) state.bestDist = d;

      if (moved < MIN_MOVE_DIST && improved < MIN_IMPROVE_DIST) {
        state.stallCount++;
        try {
          bot.jump();
        } catch {}
        issueMove(ctx, state);

        if (
          state.stallCount >= MAX_STALL_WINDOWS ||
          (state.badPathCount >= 2 && state.stallCount >= 2)
        ) {
          setSprintingSafe(bot, false);
          stopMoving(ctx);
          return SkillResult.failed("path_blocked");
        }
      } else {
        state.stallCount = 0;
      }

      state.lastPos = { x: botPos.x, y: botPos.y, z: botPos.z };
      state.lastProgressTick = ctx.tick;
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

import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  clampSpeed,
  dist,
  isEntityValid,
  isNavEmpty,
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

function issueMove(ctx, state) {
  lookAtPos(ctx, state.targetPos);
  const nav = navigateTo(ctx, state.targetPos, state.speed, { fallbackDirect: false });
  state.lastNavTick = ctx.tick;

  if (isNavEmpty(nav)) {
    if (ctx.bot.isOnGround !== false) {
      state.navFailCount++;
    }
    moveDirectTo(ctx, state.targetPos, state.speed);
    return false;
  }

  state.navFailCount = 0;
  return true;
}

export default defineSkill({
  id: "moveTo",
  category: "movement",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  isReflex: false,
  description: "Navigates to args.pos within args.range (default 2.5), failing with path_blocked if unreachable or timed out.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx?.bot)) return false;
    const eff = getArgs(ctx, args);
    return parsePos(eff.pos) !== null;
  },

  start(ctx, args) {
    const eff = getArgs(ctx, args);
    const state = ctx.skillState;
    const targetPos = parsePos(eff.pos);
    const range = Number.isFinite(eff.range) && eff.range > 0 ? eff.range : DEFAULT_RANGE;
    const speed = clampSpeed(Number.isFinite(eff.speed) ? eff.speed : DEFAULT_SPEED);

    state.targetPos = targetPos;
    state.range = range;
    state.speed = speed;
    state.startTick = ctx.tick;
    state.lastNavTick = ctx.tick;
    state.lastProgressTick = ctx.tick;
    state.stallCount = 0;
    state.navFailCount = 0;

    if (!isEntityValid(ctx?.bot) || !targetPos) {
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

    issueMove(ctx, state);
  },

  resume(ctx) {
    const state = ctx.skillState;
    state.lastNavTick = -999;
    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    state.stallCount = 0;
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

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
      const ok = issueMove(ctx, state);
      if (!ok && state.navFailCount >= MAX_NAV_FAILS && state.stallCount >= 1) {
        stopMoving(ctx);
        return SkillResult.failed("path_blocked");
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
        issueMove(ctx, state);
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

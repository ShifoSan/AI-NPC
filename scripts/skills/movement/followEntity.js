import { world } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  getBlockSafe,
  lookAtEntity,
  moveDirectTo,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const MIN_DIST = 1.6;
const MAX_DIST = 3.5;
const SETTLE_DIST = 2.5;
const SPRINT_DIST = 14.0;
const APPROACH_SPEED = 1.0;
const BACKOFF_SPEED = 0.8;
const NAV_REFRESH_TICKS = 12;
const STALL_CHECK_TICKS = 30;
const MAX_STALL_COUNT = 4;

const PLACEHOLDER_TARGETS = new Set([
  "me",
  "you",
  "player",
  "user",
  "owner",
  "speaker",
  ""
]);

const UNSAFE_IDS = new Set([
  "minecraft:lava",
  "minecraft:flowing_lava",
  "minecraft:water",
  "minecraft:flowing_water",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:magma",
  "minecraft:cactus",
  "minecraft:campfire",
  "minecraft:soul_campfire"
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

function getArgs(ctx, args) {
  return args ?? ctx?.args ?? {};
}

function clampSpeed(speed, fallback = 1.0) {
  const val = Number.isFinite(speed) ? speed : fallback;
  return Math.min(1.0, Math.max(0.05, val));
}

function isNavEmpty(nav) {
  if (!nav) return true;
  if (Array.isArray(nav.path)) return nav.path.length === 0;
  return nav.isFullPath === false;
}

function resolveTargetName(ctx, args) {
  const eff = getArgs(ctx, args);
  const raw = typeof eff.targetName === "string" ? eff.targetName.trim() : "";
  if (raw.length > 0 && !PLACEHOLDER_TARGETS.has(raw.toLowerCase())) {
    return raw;
  }
  const owner =
    typeof ctx?.memory?.ownerName === "string" ? ctx.memory.ownerName.trim() : "";
  if (owner.length > 0) return owner;
  const nearest =
    typeof ctx?.sensors?.nearestPlayer?.name === "string"
      ? ctx.sensors.nearestPlayer.name.trim()
      : "";
  return nearest.length > 0 ? nearest : null;
}

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

function locateTarget(ctx, targetName) {
  const botDimId = ctx.dimension?.id ?? ctx.bot?.dimension?.id ?? null;
  const targetLower = targetName.toLowerCase();

  // Check all online players first to detect dimension switches cleanly
  try {
    const players = world.getAllPlayers();
    for (const player of players) {
      if (!isEntityValid(player)) continue;
      if (player.id && ctx.bot?.id && player.id === ctx.bot.id) continue;
      if (player.name?.toLowerCase() !== targetLower) continue;
      if (botDimId && player.dimension?.id && player.dimension.id !== botDimId) {
        return { status: "wrong_dimension", entity: null };
      }
      return { status: "found", entity: player };
    }
  } catch {}

  // Fallback for named non-player entities in current dimension
  try {
    const entities = ctx.dimension?.getEntities?.({ name: targetName }) ?? [];
    for (const entity of entities) {
      if (!isEntityValid(entity)) continue;
      if (entity.id && ctx.bot?.id && entity.id === ctx.bot.id) continue;
      return { status: "found", entity };
    }
  } catch {}

  return { status: "missing", entity: null };
}

function isStepBackSafe(ctx, pos) {
  if (ctx.budget?.canScan && !ctx.budget.canScan()) return false;
  const ground = getBlockSafe(ctx.dimension, { x: pos.x, y: pos.y - 1, z: pos.z });
  const feet = getBlockSafe(ctx.dimension, pos);
  ctx.budget?.consumeScan?.(2);

  if (!ground || !feet) return false;
  if (!ground.isSolid || UNSAFE_IDS.has(ground.typeId)) return false;
  if (feet.isSolid || feet.isLiquid || UNSAFE_IDS.has(feet.typeId)) return false;
  return true;
}

function issueApproachMove(ctx, target, targetPos, speed) {
  const clamped = clampSpeed(speed, APPROACH_SPEED);
  let nav = null;

  try {
    if (ctx.bot.isOnGround !== false) {
      nav = ctx.bot.navigateToEntity?.(target, clamped) ?? null;
    }
  } catch {
    nav = null;
  }

  if (isNavEmpty(nav)) {
    nav = navigateTo(ctx, targetPos, clamped);
  }

  if (isNavEmpty(nav)) {
    moveDirectTo(ctx, targetPos, clamped);
  }
}

export default defineSkill({
  id: "followEntity",
  category: "movement",
  priority: SkillPriority.SOCIAL,
  interruptible: true,
  isReflex: false,
  description: "Tracks args.targetName or ctx.memory.ownerName, keeping 1.6-3.5 blocks distance and stopping cleanly on logoff or dimension change.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx?.bot)) return false;
    return resolveTargetName(ctx, args) !== null;
  },

  start(ctx, args) {
    const state = ctx.skillState;
    state.targetName = resolveTargetName(ctx, args);
    state.hasSeenTarget = false;
    state.mode = "idle";
    state.lastNavTick = -999;
    state.lastTargetPos = null;
    state.lastProgressTick = ctx.tick;
    state.lastProgressPos = isEntityValid(ctx?.bot)
      ? { ...ctx.bot.location }
      : null;
    state.stallCount = 0;
  },

  tick(ctx) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.targetName) return SkillResult.failed("no_target");

    const found = locateTarget(ctx, state.targetName);
    if (found.status === "wrong_dimension") {
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
      return SkillResult.success("target_changed_dimension");
    }

    if (found.status === "missing") {
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
      return state.hasSeenTarget
        ? SkillResult.success("target_logged_off")
        : SkillResult.failed("target_not_found");
    }

    state.hasSeenTarget = true;
    const target = found.entity;

    let botPos;
    let targetPos;
    try {
      botPos = ctx.bot.location;
      targetPos = target.location;
    } catch {
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
      return SkillResult.success("target_unloaded");
    }

    const d = dist(botPos, targetPos);

    // Too far: approach until comfortably inside [1.6, 3.5]
    if (d > MAX_DIST || (state.mode === "approach" && d > SETTLE_DIST)) {
      if (state.mode !== "approach") {
        state.mode = "approach";
        state.stallCount = 0;
        state.lastProgressTick = ctx.tick;
        state.lastProgressPos = { x: botPos.x, y: botPos.y, z: botPos.z };
        state.lastNavTick = -999;
      }

      const sprint = d > SPRINT_DIST;
      setSprintingSafe(ctx.bot, sprint);

      const targetMoved =
        !state.lastTargetPos || dist(targetPos, state.lastTargetPos) >= 2.0;

      if (ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS || targetMoved) {
        issueApproachMove(ctx, target, targetPos, APPROACH_SPEED);
        state.lastNavTick = ctx.tick;
        state.lastTargetPos = { x: targetPos.x, y: targetPos.y, z: targetPos.z };
      }

      if (ctx.tick - state.lastProgressTick >= STALL_CHECK_TICKS) {
        const moved = state.lastProgressPos ? dist(botPos, state.lastProgressPos) : 0;
        if (moved < 0.4) {
          state.stallCount++;
          if (state.stallCount >= MAX_STALL_COUNT) {
            setSprintingSafe(ctx.bot, false);
            stopMoving(ctx);
            return SkillResult.failed("path_blocked");
          }
          try {
            ctx.bot.jump();
          } catch {}
        } else {
          state.stallCount = 0;
        }
        state.lastProgressPos = { x: botPos.x, y: botPos.y, z: botPos.z };
        state.lastProgressTick = ctx.tick;
      }

      return SkillResult.running();
    }

    // Too close (< 1.6 blocks): gently back up if ground behind is safe
    if (d < MIN_DIST) {
      state.mode = "backoff";
      state.stallCount = 0;
      setSprintingSafe(ctx.bot, false);

      let dx = botPos.x - targetPos.x;
      let dz = botPos.z - targetPos.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.001) {
        dx = 1;
        dz = 0;
      } else {
        dx /= len;
        dz /= len;
      }

      const backPos = {
        x: botPos.x + dx * 1.8,
        y: botPos.y,
        z: botPos.z + dz * 1.8
      };

      if (isStepBackSafe(ctx, backPos)) {
        moveDirectTo(ctx, backPos, clampSpeed(BACKOFF_SPEED, BACKOFF_SPEED));
      } else {
        stopMoving(ctx);
      }
      lookAtEntity(ctx, target);
      return SkillResult.running();
    }

    // Comfortable band [1.6, 3.5]: hold position and face target
    if (state.mode !== "idle") {
      state.mode = "idle";
      state.stallCount = 0;
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
    }

    if (ctx.tick % 10 === 0) {
      lookAtEntity(ctx, target);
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

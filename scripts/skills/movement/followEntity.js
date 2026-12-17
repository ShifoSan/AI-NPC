import { world } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  floorPos,
  getBlockSafe,
  lookAtEntity,
  lookAtPos,
  moveDirectTo,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const MIN_DIST = 3.0;
const MAX_DIST = 7.0;
const APPROACH_STOP_DIST = 4.6;
const RETREAT_STOP_DIST = 3.8;
const NAV_REFRESH_TICKS = 12;
const STUCK_WINDOW_TICKS = 40;
const MAX_STUCK_WINDOWS = 4;

const HAZARD_IDS = new Set([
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

function setSprintingSafe(bot, value) {
  try {
    bot.isSprinting = value;
  } catch {}
}

function canScan(ctx) {
  return ctx.budget?.canScan?.() !== false;
}

function readBlock(ctx, pos) {
  if (!canScan(ctx)) return { ok: false, block: null };
  const block = getBlockSafe(ctx.dimension, pos);
  ctx.budget?.consumeScan?.(1);
  return { ok: true, block };
}

function isPassableDry(block) {
  if (!block) return false;
  if (HAZARD_IDS.has(block.typeId)) return false;
  return Boolean(block.isAir || (!block.isSolid && !block.isLiquid));
}

function isSafeRetreatSpot(ctx, pos) {
  const base = floorPos(pos);
  const g = readBlock(ctx, { x: base.x, y: base.y - 1, z: base.z });
  if (!g.ok || !g.block || !g.block.isSolid || g.block.isLiquid || HAZARD_IDS.has(g.block.typeId)) {
    return false;
  }
  const f = readBlock(ctx, { x: base.x, y: base.y, z: base.z });
  if (!f.ok || !isPassableDry(f.block)) return false;
  const h = readBlock(ctx, { x: base.x, y: base.y + 1, z: base.z });
  return h.ok && isPassableDry(h.block);
}

function resolveTarget(ctx, targetName) {
  if (!targetName || typeof targetName !== "string") {
    return { status: "missing", entity: null, isPlayer: false };
  }

  const lowerName = targetName.toLowerCase();
  const botDimId = ctx.dimension?.id;

  // Check all online players first to distinguish dimension switch from log-off
  try {
    const players = world.getAllPlayers();
    let matched = null;
    for (const p of players) {
      if (!isEntityValid(p)) continue;
      if (p.id && ctx.bot?.id && p.id === ctx.bot.id) continue;
      if (p.name === targetName) {
        matched = p;
        break;
      }
      if (!matched && p.name?.toLowerCase() === lowerName) {
        matched = p;
      }
    }

    if (matched) {
      const targetDimId = matched.dimension?.id;
      if (botDimId && targetDimId && targetDimId !== botDimId) {
        return { status: "switched_dimension", entity: matched, isPlayer: true };
      }
      return { status: "found", entity: matched, isPlayer: true };
    }
  } catch {}

  // Fallback for non-player named entities in the same dimension
  try {
    const entities = ctx.dimension?.getEntities?.({ name: targetName }) ?? [];
    for (const e of entities) {
      if (!isEntityValid(e)) continue;
      if (e.id && ctx.bot?.id && e.id === ctx.bot.id) continue;
      return { status: "found", entity: e, isPlayer: false };
    }
  } catch {}

  return { status: "missing", entity: null, isPlayer: false };
}

function getTargetName(ctx, args) {
  const opts = args ?? ctx?.args ?? {};
  return opts.targetName || ctx?.memory?.ownerName || null;
}

export default defineSkill({
  id: "followEntity",
  category: "movement",
  priority: SkillPriority.COMMAND,
  interruptible: true,
  isReflex: false,
  description: "Follows args.targetName or ctx.memory.ownerName between 3 and 7 blocks away, stopping if they log off or switch dimensions.",

  canRun(ctx, args = {}) {
    if (!isEntityValid(ctx?.bot)) return false;
    const name = getTargetName(ctx, args);
    if (!name) return false;
    return resolveTarget(ctx, name).status === "found";
  },

  start(ctx, args = {}) {
    const opts = args ?? ctx?.args ?? {};
    const state = ctx.skillState;

    state.targetName = getTargetName(ctx, opts);
    state.durationTicks = Number.isFinite(opts.durationTicks) ? opts.durationTicks : null;
    state.startTick = ctx.tick;
    state.lastNavTick = -999;
    state.lastTargetPos = null;
    state.mode = "hold";
    state.hasTracked = false;
    state.wasPlayer = false;
    state.lastProgressTick = ctx.tick;
    state.lastBotPos = isEntityValid(ctx?.bot) ? { ...ctx.bot.location } : null;
    state.stuckWindows = 0;

    const res = resolveTarget(ctx, state.targetName);
    if (res.status === "found") {
      state.hasTracked = true;
      state.wasPlayer = res.isPlayer;
    }
  },

  tick(ctx, args = {}) {
    if (!isEntityValid(ctx?.bot)) return SkillResult.failed("bot_invalid");

    const state = ctx.skillState;
    if (!state.targetName) {
      state.targetName = getTargetName(ctx, args);
      if (!state.targetName) return SkillResult.failed("no_target_name");
    }

    if (state.durationTicks !== null && ctx.tick - state.startTick >= state.durationTicks) {
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
      return SkillResult.success("follow_complete");
    }

    const res = resolveTarget(ctx, state.targetName);
    if (res.status === "switched_dimension") {
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
      return SkillResult.success("target_switched_dimension");
    }

    if (res.status !== "found" || !isEntityValid(res.entity)) {
      setSprintingSafe(ctx.bot, false);
      stopMoving(ctx);
      if (state.hasTracked) {
        return SkillResult.success(state.wasPlayer ? "target_logged_off" : "target_gone");
      }
      return SkillResult.failed("target_not_found");
    }

    state.hasTracked = true;
    state.wasPlayer = res.isPlayer;

    const bot = ctx.bot;
    const botPos = bot.location;
    let targetPos;
    try {
      targetPos = res.entity.location;
    } catch {
      setSprintingSafe(bot, false);
      stopMoving(ctx);
      return SkillResult.success("target_unloaded");
    }

    const d = dist(botPos, targetPos);

    if (d > MAX_DIST) {
      state.mode = "approach";
    } else if (d < MIN_DIST) {
      state.mode = "retreat";
    } else if (state.mode === "approach" && d <= APPROACH_STOP_DIST) {
      state.mode = "hold";
      setSprintingSafe(bot, false);
      stopMoving(ctx);
    } else if (state.mode === "retreat" && d >= RETREAT_STOP_DIST) {
      state.mode = "hold";
      stopMoving(ctx);
    }

    if (state.mode === "approach") {
      const speed = d > 12 ? 1.25 : 1.1;
      setSprintingSafe(bot, d > 12);

      const targetMoved = !state.lastTargetPos || dist(state.lastTargetPos, targetPos) >= 2.5;
      if (targetMoved || ctx.tick - state.lastNavTick >= NAV_REFRESH_TICKS) {
        lookAtEntity(ctx, res.entity);
        const nav = navigateTo(ctx, targetPos, speed);
        if (!nav) {
          moveDirectTo(ctx, targetPos, speed);
        }
        state.lastNavTick = ctx.tick;
        state.lastTargetPos = { x: targetPos.x, y: targetPos.y, z: targetPos.z };
      }

      if (ctx.tick - state.lastProgressTick >= STUCK_WINDOW_TICKS) {
        if (state.lastBotPos && dist(botPos, state.lastBotPos) < 0.4) {
          state.stuckWindows++;
          try {
            bot.jump();
          } catch {}
          if (state.stuckWindows >= MAX_STUCK_WINDOWS) {
            setSprintingSafe(bot, false);
            stopMoving(ctx);
            return SkillResult.failed("path_blocked");
          }
        } else {
          state.stuckWindows = 0;
        }
        state.lastBotPos = { x: botPos.x, y: botPos.y, z: botPos.z };
        state.lastProgressTick = ctx.tick;
      }

      return SkillResult.running();
    }

    if (state.mode === "retreat") {
      setSprintingSafe(bot, false);
      state.stuckWindows = 0;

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

      const retreatPos = {
        x: targetPos.x + dx * 4.5,
        y: botPos.y,
        z: targetPos.z + dz * 4.5
      };

      if (isSafeRetreatSpot(ctx, retreatPos)) {
        lookAtPos(ctx, retreatPos);
        moveDirectTo(ctx, retreatPos, 0.85);
      } else {
        stopMoving(ctx);
        lookAtEntity(ctx, res.entity);
      }

      return SkillResult.running();
    }

    // Holding comfortably between 3 and 7 blocks
    setSprintingSafe(bot, false);
    state.stuckWindows = 0;
    if (ctx.tick % 10 === 0) {
      lookAtEntity(ctx, res.entity);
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

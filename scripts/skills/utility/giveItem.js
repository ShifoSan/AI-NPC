import { world } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  getInventoryCounts,
  lookAtEntity,
  navigateTo,
  selectItemMatching,
  stopMoving
} from "../../core/primitives.js";

const GIVE_RANGE = 3.0;
const NAV_TIMEOUT_TICKS = 240;

function normalizeItemId(raw) {
  if (!raw || typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return clean.includes(":") ? clean : `minecraft:${clean}`;
}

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

function findPlayer(dimension, playerName) {
  if (!playerName) return null;
  const targetLower = playerName.trim().toLowerCase();
  try {
    for (const p of world.getAllPlayers()) {
      if (!isEntityValid(p)) continue;
      if (p.dimension?.id !== dimension.id) continue;
      if (p.name?.toLowerCase() === targetLower) return p;
    }
  } catch {}
  return null;
}

export default defineSkill({
  id: "giveItem",
  category: "utility",
  priority: SkillPriority.COMMAND,
  interruptible: true,
  description: "Walks to a named player, faces them, selects the requested item, and drops it.",

  canRun(ctx, args) {
    const playerName = args?.playerName ?? ctx.memory?.ownerName;
    const itemId = normalizeItemId(args?.item);
    if (!playerName || !itemId) return false;
    const { counts } = getInventoryCounts(ctx.bot);
    return (counts[itemId] ?? 0) > 0;
  },

  start(ctx, args) {
    ctx.skillState = {
      playerName: args?.playerName ?? ctx.memory?.ownerName ?? null,
      itemId: normalizeItemId(args?.item),
      dropsTarget: Math.max(1, Math.min(64, Number(args?.count) || 1)),
      dropsDone: 0,
      phase: "approach",
      faceTick: 0,
      lastNavTick: -999,
      startTick: ctx.tick
    };
  },

  tick(ctx) {
    const s = ctx.skillState;
    if (!s.playerName) return SkillResult.failed("no_target_player");
    if (!s.itemId) return SkillResult.failed("no_item_specified");

    const player = findPlayer(ctx.dimension, s.playerName);
    if (!player) {
      stopMoving(ctx);
      return SkillResult.failed("player_not_found");
    }

    if (s.phase === "approach") {
      const { counts } = getInventoryCounts(ctx.bot);
      if ((counts[s.itemId] ?? 0) <= 0) {
        stopMoving(ctx);
        return SkillResult.failed("missing_item");
      }

      if (dist(ctx.bot.location, player.location) <= GIVE_RANGE) {
        stopMoving(ctx);
        lookAtEntity(ctx, player);
        s.phase = "face";
        s.faceTick = ctx.tick + 2;
        return SkillResult.running();
      }

      if (ctx.tick - s.startTick > NAV_TIMEOUT_TICKS) {
        stopMoving(ctx);
        return SkillResult.failed("nav_timeout");
      }

      if (ctx.tick - s.lastNavTick >= 10) {
        navigateTo(ctx, player.location, 1.1);
        s.lastNavTick = ctx.tick;
      }
      return SkillResult.running();
    }

    lookAtEntity(ctx, player);

    if (s.phase === "face") {
      if (ctx.tick < s.faceTick) return SkillResult.running();
      s.phase = "drop";
    }

    const slot = selectItemMatching(ctx.bot, (id) => id === s.itemId);
    if (slot === -1) {
      return s.dropsDone > 0
        ? SkillResult.success(`gave_${s.itemId}_to_${player.name}`)
        : SkillResult.failed("missing_item");
    }

    try {
      ctx.bot.dropSelectedItem();
    } catch {
      return SkillResult.failed("drop_failed");
    }

    s.dropsDone++;
    if (s.dropsDone >= s.dropsTarget) {
      return SkillResult.success(`gave_${s.itemId}_to_${player.name}`);
    }
    return SkillResult.running();
  },

  stop(ctx) {
    stopMoving(ctx);
  }
});

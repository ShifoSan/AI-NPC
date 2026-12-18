import { world } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import { dist, isEntityValid, lookAtEntity, stopMoving } from "../../core/primitives.js";

const SAFE_WAVE_MIN_DIST = 3.5;

function findTarget(dimension, targetName) {
  if (!targetName) return null;
  const targetLower = targetName.trim().toLowerCase();

  try {
    for (const p of world.getAllPlayers()) {
      if (!isEntityValid(p)) continue;
      if (p.dimension?.id !== dimension.id) continue;
      if (p.name?.toLowerCase() === targetLower) return p;
    }
  } catch {}

  try {
    const entities = dimension.getEntities({ name: targetName });
    for (const e of entities) {
      if (isEntityValid(e)) return e;
    }
  } catch {}

  return null;
}

function setSneakingSafe(bot, value) {
  try {
    bot.isSneaking = value;
  } catch {}
}

export default defineSkill({
  id: "lookAndEmote",
  category: "social",
  priority: SkillPriority.SOCIAL,
  interruptible: true,
  description: "Faces a target, crouches twice as a friendly greeting, and waves safely without hitting nearby players.",

  canRun(ctx, args) {
    if (!isEntityValid(ctx.bot)) return false;
    const name = args?.targetName ?? ctx.sensors?.nearestPlayer?.name ?? ctx.memory?.ownerName;
    return Boolean(name && findTarget(ctx.dimension, name));
  },

  start(ctx, args) {
    stopMoving(ctx);
    ctx.skillState = {
      targetName: args?.targetName ?? ctx.sensors?.nearestPlayer?.name ?? ctx.memory?.ownerName ?? null,
      startTick: ctx.tick,
      swung: false
    };
  },

  tick(ctx) {
    if (!isEntityValid(ctx.bot)) return SkillResult.failed("bot_invalid");
    const s = ctx.skillState;
    if (!s.targetName) return SkillResult.failed("no_target_name");

    const target = findTarget(ctx.dimension, s.targetName);
    if (!target) {
      setSneakingSafe(ctx.bot, false);
      return SkillResult.failed("target_not_found");
    }

    lookAtEntity(ctx, target);
    const elapsed = ctx.tick - s.startTick;
    const targetDist = dist(ctx.bot.location, target.location);

    // Two brief friendly crouches (plus a safe 3rd crouch when standing within melee reach)
    const closeThirdCrouch = targetDist <= SAFE_WAVE_MIN_DIST && elapsed >= 25 && elapsed < 29;
    if (
      (elapsed >= 4 && elapsed < 10) ||
      (elapsed >= 16 && elapsed < 22) ||
      closeThirdCrouch
    ) {
      setSneakingSafe(ctx.bot, true);
    } else {
      setSneakingSafe(ctx.bot, false);
    }

    // Only swing arm if safely out of melee reach (> 3.5 blocks)
    if (elapsed >= 26 && !s.swung) {
      s.swung = true;
      if (targetDist > SAFE_WAVE_MIN_DIST) {
        try {
          ctx.bot.attack();
        } catch {}
      }
    }

    if (elapsed >= 30) {
      setSneakingSafe(ctx.bot, false);
      return SkillResult.success(`greeted_${s.targetName}`);
    }

    return SkillResult.running();
  },

  stop(ctx) {
    setSneakingSafe(ctx.bot, false);
    stopMoving(ctx);
  }
});

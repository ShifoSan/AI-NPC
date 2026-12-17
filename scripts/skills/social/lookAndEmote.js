import { world } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import { lookAtEntity, stopMoving } from "../../core/primitives.js";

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
  description: "Faces a target, crouches twice as a friendly greeting, and waves with an arm swing.",

  canRun(ctx, args) {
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
    const s = ctx.skillState;
    if (!s.targetName) return SkillResult.failed("no_target_name");

    const target = findTarget(ctx.dimension, s.targetName);
    if (!target) {
      setSneakingSafe(ctx.bot, false);
      return SkillResult.failed("target_not_found");
    }

    lookAtEntity(ctx, target);
    const elapsed = ctx.tick - s.startTick;

    // Two brief friendly crouches
    if ((elapsed >= 4 && elapsed < 10) || (elapsed >= 16 && elapsed < 22)) {
      setSneakingSafe(ctx.bot, true);
    } else {
      setSneakingSafe(ctx.bot, false);
    }

    // Friendly arm swing after crouching twice
    if (elapsed >= 26 && !s.swung) {
      s.swung = true;
      try {
        ctx.bot.attack();
      } catch {}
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

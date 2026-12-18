import { world } from "@minecraft/server";
import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";
import {
  dist,
  findAdjacentStandablePos,
  floorPos,
  getBlockSafe,
  interactBlockAt,
  isEntityValid,
  lookAtPos,
  navigateTo,
  stopMoving
} from "../../core/primitives.js";

const NIGHT_START_TICK = 12542;
const DAWN_TICK = 23460;
const SCAN_RADIUS = 12;
const SCAN_Y_RANGE = 3;
const MAX_BLOCKS_PER_TICK = 20;
const BED_INTERACT_RANGE = 3.0;
const NAV_TIMEOUT_TICKS = 300;
const RETRY_INTERACT_INTERVAL = 40;
const MONSTER_BLOCK_RADIUS = 8;

function isNightTime() {
  try {
    const t = world.getTimeOfDay();
    return t >= NIGHT_START_TICK && t < DAWN_TICK;
  } catch {
    return false;
  }
}

function isBedBlock(block) {
  return Boolean(
    block?.typeId && (block.typeId === "minecraft:bed" || block.typeId.endsWith("_bed"))
  );
}

function sameBlockPos(a, b) {
  if (!a || !b) return false;
  const fa = floorPos(a);
  const fb = floorPos(b);
  return fa.x === fb.x && fa.y === fb.y && fa.z === fb.z;
}

function isBotSleeping(bot) {
  try {
    return Boolean(bot?.isSleeping);
  } catch {
    return false;
  }
}

function buildScanOffsets(radius, yRange) {
  const offsets = [];
  for (let dy = -yRange; dy <= yRange; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (dx * dx + dz * dz <= radius * radius) {
          offsets.push({ dx, dy, dz, d2: dx * dx + dy * dy + dz * dz });
        }
      }
    }
  }
  offsets.sort((a, b) => a.d2 - b.d2);
  return offsets;
}

const BED_OFFSETS = buildScanOffsets(SCAN_RADIUS, SCAN_Y_RANGE);

export default defineSkill({
  id: "sleepInBed",
  category: "utility",
  priority: SkillPriority.SURVIVAL,
  interruptible: true,
  description: "Finds home or nearest bed at night, interacts with it, and waits until dawn.",

  canRun(ctx) {
    if (!isEntityValid(ctx.bot)) return false;
    return isNightTime();
  },

  start(ctx) {
    ctx.skillState = {
      phase: "find_bed",
      bedPos: null,
      approachPos: null,
      approachChecked: false,
      scanOrigin: floorPos(ctx.bot.location),
      scanCursor: 0,
      lastNavTick: -999,
      lastInteractTick: -999,
      interactAttempts: 0,
      navStartTick: ctx.tick
    };
  },

  resume(ctx) {
    const s = ctx.skillState;
    if (!s) return;
    s.lastNavTick = -999;
    s.navStartTick = ctx.tick;
    s.approachPos = null;
    s.approachChecked = false;
    if (
      s.phase === "sleeping" &&
      s.bedPos &&
      isEntityValid(ctx.bot) &&
      !isBotSleeping(ctx.bot) &&
      dist(ctx.bot.location, s.bedPos) > BED_INTERACT_RANGE
    ) {
      s.phase = "move";
      s.interactAttempts = 0;
    }
  },

  tick(ctx) {
    if (!isEntityValid(ctx.bot)) return SkillResult.failed("bot_invalid");
    const s = ctx.skillState;

    if (!isNightTime()) {
      stopMoving(ctx);
      return s.phase === "sleeping"
        ? SkillResult.success("woke_at_dawn")
        : SkillResult.failed("not_night");
    }

    // Step 1: Check memory.bedPos, then incremental scan <= 20 blocks/tick
    if (s.phase === "find_bed") {
      let checked = 0;
      if (ctx.memory?.bedPos) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) return SkillResult.running();
        const memBlock = getBlockSafe(ctx.dimension, ctx.memory.bedPos);
        checked++;
        ctx.budget?.consumeScan?.(1);
        if (isBedBlock(memBlock)) {
          s.bedPos = floorPos(ctx.memory.bedPos);
          s.approachPos = null;
          s.approachChecked = false;
          s.navStartTick = ctx.tick;
          s.phase = "move";
          return SkillResult.running();
        }
        ctx.memory.bedPos = null;
      }

      while (s.scanCursor < BED_OFFSETS.length && checked < MAX_BLOCKS_PER_TICK) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) break;
        const off = BED_OFFSETS[s.scanCursor++];
        const pos = {
          x: s.scanOrigin.x + off.dx,
          y: s.scanOrigin.y + off.dy,
          z: s.scanOrigin.z + off.dz
        };
        checked++;
        ctx.budget?.consumeScan?.(1);

        const block = getBlockSafe(ctx.dimension, pos);
        if (isBedBlock(block)) {
          s.bedPos = pos;
          s.approachPos = null;
          s.approachChecked = false;
          if (ctx.memory) ctx.memory.bedPos = { ...pos };
          s.navStartTick = ctx.tick;
          s.phase = "move";
          return SkillResult.running();
        }
      }

      if (s.scanCursor < BED_OFFSETS.length) return SkillResult.running();
      return SkillResult.failed("no_bed");
    }

    // Verify bed is still intact
    const bedBlock = getBlockSafe(ctx.dimension, s.bedPos);
    if (!isBedBlock(bedBlock)) {
      if (ctx.memory && sameBlockPos(ctx.memory.bedPos, s.bedPos)) {
        ctx.memory.bedPos = null;
      }
      stopMoving(ctx);
      return SkillResult.failed("bed_broken");
    }

    // Step 2: Walk to bed
    if (s.phase === "move") {
      if (dist(ctx.bot.location, s.bedPos) <= BED_INTERACT_RANGE) {
        stopMoving(ctx);
        lookAtPos(ctx, s.bedPos);
        interactBlockAt(ctx, s.bedPos);
        s.lastInteractTick = ctx.tick;
        s.phase = "sleeping";
        return SkillResult.running();
      }

      if (!s.approachChecked) {
        if (ctx.budget?.canScan && !ctx.budget.canScan()) return SkillResult.running();
        s.approachPos = findAdjacentStandablePos(ctx, s.bedPos, 18);
        s.approachChecked = true;
      }

      if (ctx.tick - s.navStartTick > NAV_TIMEOUT_TICKS) {
        stopMoving(ctx);
        return SkillResult.failed("nav_timeout");
      }

      if (ctx.tick - s.lastNavTick >= 15) {
        navigateTo(ctx, s.approachPos ?? s.bedPos, 1.0);
        s.lastNavTick = ctx.tick;
      }
      return SkillResult.running();
    }

    // Step 3: Wait until dawn; never re-interact while already sleeping
    if (isBotSleeping(ctx.bot)) {
      return SkillResult.running();
    }

    if (ctx.tick - s.lastInteractTick >= RETRY_INTERACT_INTERVAL) {
      s.interactAttempts++;
      const hostile = ctx.sensors?.nearestHostile;
      if (
        s.interactAttempts >= 3 &&
        isEntityValid(hostile) &&
        hostile.location &&
        dist(hostile.location, s.bedPos) <= MONSTER_BLOCK_RADIUS
      ) {
        return SkillResult.failed("monsters_nearby");
      }

      lookAtPos(ctx, s.bedPos);
      interactBlockAt(ctx, s.bedPos);
      s.lastInteractTick = ctx.tick;
    }

    return SkillResult.running();
  },

  stop(ctx) {
    stopMoving(ctx);
  }
});

import {
  CommandPermissionLevel,
  CustomCommandParamType,
  CustomCommandStatus,
  GameMode,
  system,
  world
} from "@minecraft/server";
import * as gametest from "@minecraft/server-gametest";

import { createEmptySensors, SkillStatus } from "./core/contracts.js";
import { dist, floorPos, getBlockSafe, isEntityValid } from "./core/primitives.js";
import { SkillRunner, TickBudgetManager } from "./core/scheduler.js";
import { evaluateAutopilot, findMissingToolCraft } from "./core/autopilot.js";

import { serializeState } from "./ai/stateSerializer.js";
import {
  configureDecisionBucket,
  evaluateDecisions,
  getDecisionBucketStatus
} from "./ai/decisions.js";
import {
  clearQueue,
  getRouterStats,
  requestFastChat,
  requestHeavyPlan,
  requestLookAhead,
  requestMemorySummary
} from "./ai/llmRouter.js";

// Reflexes
import autoEat from "./reflexes/autoEat.js";
import autoEquip from "./reflexes/autoEquip.js";
import emergencyFlee from "./reflexes/emergencyFlee.js";
import hazardAvoid from "./reflexes/hazardAvoid.js";
import selfDefense from "./reflexes/selfDefense.js";
import unstuckRecovery from "./reflexes/unstuckRecovery.js";

// Skills
import moveTo from "./skills/movement/moveTo.js";
import followEntity from "./skills/movement/followEntity.js";
import wanderExplore from "./skills/movement/wanderExplore.js";
import chopTree from "./skills/gathering/chopTree.js";
import mineVein from "./skills/gathering/mineVein.js";
import collectDrops from "./skills/gathering/collectDrops.js";
import meleeEngage from "./skills/combat/meleeEngage.js";
import rangedEngage from "./skills/combat/rangedEngage.js";
import shieldGuard from "./skills/combat/shieldGuard.js";
import huntAnimal from "./skills/combat/huntAnimal.js";
import areaGuard from "./skills/combat/areaGuard.js";
import virtualCraft from "./skills/utility/virtualCraft.js";
import smeltItems from "./skills/utility/smeltItems.js";
import chestInteract from "./skills/utility/chestInteract.js";
import giveItem from "./skills/utility/giveItem.js";
import trashCleanup from "./skills/utility/trashCleanup.js";
import sleepInBed from "./skills/utility/sleepInBed.js";
import ambientChatter from "./skills/social/ambientChatter.js";
import lookAndEmote from "./skills/social/lookAndEmote.js";

const HARNESS_NAMESPACE = "ainpc";
const HARNESS_NAME = "harness";
const HARNESS_FULL_ID = `${HARNESS_NAMESPACE}:${HARNESS_NAME}`;

const CHAT_HEAR_RADIUS = 24;
const AI_ACTIVE_PLAYER_RADIUS = 96;
const MAX_CHAT_HISTORY = 12;
const SUMMARY_TRIGGER_COUNT = 10;
const LOOK_AHEAD_COOLDOWN_TICKS = 300;
const FALLBACK_IDLE_COOLDOWN_TICKS = 160;
const MAX_PLAN_STEPS = 4;
const WORKSTATION_SCAN_BATCH_SIZE = 24;

const HAS_DIRECT_SPAWN = typeof gametest.spawnSimulatedPlayer === "function";

const CHEST_BLOCK_IDS = new Set([
  "minecraft:chest",
  "minecraft:barrel",
  "minecraft:trapped_chest"
]);

const FURNACE_BLOCK_IDS = new Set([
  "minecraft:furnace",
  "minecraft:lit_furnace",
  "minecraft:blast_furnace",
  "minecraft:lit_blast_furnace",
  "minecraft:smoker",
  "minecraft:lit_smoker"
]);

const LONG_RUNNING_SKILLS = new Set([
  "chopTree",
  "mineVein",
  "huntAnimal",
  "wanderExplore",
  "areaGuard"
]);

const ARG_DEPENDENT_SKILLS = new Set([
  "giveItem",
  "virtualCraft",
  "mineVein",
  "smeltItems",
  "followEntity",
  "chestInteract"
]);

const GENERIC_PLAYER_PLACEHOLDERS = new Set([
  "me",
  "you",
  "player",
  "user",
  "owner",
  "speaker",
  "<exact player name>"
]);

const ALL_REFLEXES = [
  hazardAvoid,
  emergencyFlee,
  autoEat,
  selfDefense,
  autoEquip,
  unstuckRecovery
];

const ALL_SKILLS = [
  moveTo,
  followEntity,
  wanderExplore,
  chopTree,
  mineVein,
  collectDrops,
  meleeEngage,
  rangedEngage,
  shieldGuard,
  huntAnimal,
  areaGuard,
  virtualCraft,
  smeltItems,
  chestInteract,
  giveItem,
  trashCleanup,
  sleepInBed,
  ambientChatter,
  lookAndEmote
];

// Exclude ambientChatter from AI choice menu; it is fired locally at zero token cost.
const DECISION_SKILL_MAP = Object.freeze(
  Object.fromEntries(
    ALL_SKILLS.filter((s) => s.id !== "ambientChatter").map((s) => [s.id, s.description])
  )
);

const ALLOWED_AI_SKILL_IDS = new Set(Object.keys(DECISION_SKILL_MAP));

const FAST_CHAT_SYSTEM =
  "You are a concise Minecraft survival NPC. Return ONLY JSON: " +
  '{"chat":"short natural reply <= 18 words or empty","skillId":"optional valid skill id or empty","args":{}} ' +
  'If a player says come here or follow me, use followEntity with args: {"targetName":"<exact player name>"} (do not use moveTo without explicit coordinates). ' +
  `Valid skillId values: ${Array.from(ALLOWED_AI_SKILL_IDS).join(",")}.`;

const HEAVY_PLAN_SYSTEM =
  "You are a Minecraft survival NPC planner. Return ONLY JSON: " +
  '{"chat":"short reply <= 16 words or empty","plan":[{"skillId":"valid_id","args":{}}]} ' +
  'If a player says come here or follow me, use followEntity with args: {"targetName":"<exact player name>"} (do not use moveTo without explicit coordinates). ' +
  `Max ${MAX_PLAN_STEPS} steps. Valid skillId values: ${Array.from(ALLOWED_AI_SKILL_IDS).join(",")}.`;

const LOOK_AHEAD_SYSTEM =
  "You are a Minecraft NPC look-ahead planner. Pick the single best next task after the current skill finishes. " +
  'Return ONLY JSON: {"skillId":"valid_id","args":{}}. ' +
  `Valid skillId values: ${Array.from(ALLOWED_AI_SKILL_IDS).join(",")}.`;

const MEMORY_SUMMARY_SYSTEM =
  "Summarize the NPC's recent player interactions and goals into one compact sentence (<= 24 words). " +
  'Return ONLY JSON: {"summary":"..."}';

// Decisions API free tier supports 200 RPM; cap locally at 180 RPM for safety headroom.
configureDecisionBucket({ capacity: 20, refillPerMinute: 180 });

const npcs = new Map(); // npcId -> ctx
const botEntityToNpcId = new Map(); // entity.id -> npcId
const allyEntityIds = new Set(); // live NPC entity IDs shared via ctx.memory.allyEntityIds
const activeWorkstationScans = new Map(); // npcId -> { kind: "job" | "interval", handle }
const pendingSpawns = []; // fallback queue if direct spawnSimulatedPlayer is unavailable

let activeHarnessTest = null;
let harnessBootRequested = false;
let npcSeq = 1;

function stripColors(text) {
  return String(text ?? "").replace(/§[0-9a-fk-or]/gi, "");
}

function cancelWorkstationScan(npcId) {
  const active = activeWorkstationScans.get(npcId);
  if (!active) return;
  activeWorkstationScans.delete(npcId);
  try {
    if (active.kind === "job" && typeof system.clearJob === "function") {
      system.clearJob(active.handle);
    } else if (active.kind === "interval" && typeof system.clearRun === "function") {
      system.clearRun(active.handle);
    }
  } catch {}
}

function getRealOnlinePlayers() {
  try {
    return world
      .getAllPlayers()
      .filter((p) => isEntityValid(p) && !botEntityToNpcId.has(p.id));
  } catch {
    return [];
  }
}

function findOnlinePlayerByName(name, dimensionId = null) {
  if (typeof name !== "string" || !name.trim()) return null;
  const lower = name.trim().toLowerCase();
  for (const player of getRealOnlinePlayers()) {
    try {
      if (!player.name || player.name.toLowerCase() !== lower) continue;
      if (dimensionId !== null && player.dimension?.id !== dimensionId) continue;
      return player;
    } catch {}
  }
  return null;
}

function resolvePlayerTarget(ctx, rawName, trigger = {}) {
  const trimmed = typeof rawName === "string" ? rawName.trim() : "";
  const fallback =
    trigger?.sender ?? ctx.memory?.ownerName ?? ctx.sensors?.nearestPlayer?.name ?? null;
  const candidate =
    !trimmed || GENERIC_PLAYER_PLACEHOLDERS.has(trimmed.toLowerCase()) ? fallback : trimmed;
  if (typeof candidate !== "string" || !candidate.trim()) return null;

  const matched = findOnlinePlayerByName(candidate);
  return matched ? matched.name : candidate.trim();
}

function hasNearbyRealPlayer(ctx, radius = AI_ACTIVE_PLAYER_RADIUS) {
  if (!isEntityValid(ctx?.bot)) return false;
  const players = getRealOnlinePlayers();
  if (players.length === 0) return false;

  let botPos;
  try {
    botPos = ctx.bot.location;
  } catch {
    return false;
  }

  for (const player of players) {
    try {
      if (player.dimension?.id !== ctx.dimension?.id) continue;
      if (dist(botPos, player.location) <= radius) return true;
    } catch {}
  }
  return false;
}

function broadcastNpcChat(name, text) {
  const clean = String(text ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 160);
  if (!clean) return;
  try {
    world.sendMessage(`<${name}> ${clean}`);
  } catch {}
}

function emitAmbientEvent(ctx, event) {
  if (!ctx || !event) return false;
  try {
    if (!ambientChatter.canRun(ctx, { event })) return false;
    ambientChatter.tick(ctx, { event });
    return true;
  } catch {
    return false;
  }
}

function pushChatMemory(ctx, sender, text) {
  const clean = String(text ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
  if (!clean) return;
  if (!Array.isArray(ctx.memory.recentChat)) ctx.memory.recentChat = [];
  ctx.memory.recentChat.push({ sender, text: clean, tick: system.currentTick });
  while (ctx.memory.recentChat.length > MAX_CHAT_HISTORY) {
    ctx.memory.recentChat.shift();
  }
  maybeSummarizeMemory(ctx);
}

function maybeSummarizeMemory(ctx) {
  if (ctx.memory.summaryPending) return;
  if (!Array.isArray(ctx.memory.recentChat) || ctx.memory.recentChat.length < SUMMARY_TRIGGER_COUNT) {
    return;
  }

  ctx.memory.summaryPending = true;
  const older = ctx.memory.recentChat.slice(0, -3);
  const prompt = JSON.stringify({
    prev: ctx.memory.summary || "",
    lines: older.map((m) => `${m.sender}: ${m.text}`)
  });

  requestMemorySummary({
    npcId: ctx.id,
    systemInstruction: MEMORY_SUMMARY_SYSTEM,
    prompt,
    generationConfig: { temperature: 0.2, maxOutputTokens: 80 }
  })
    .then((res) => {
      const summary = res?.data?.summary;
      if (typeof summary === "string" && summary.trim()) {
        ctx.memory.summary = summary.trim().slice(0, 160);
        ctx.memory.recentChat = ctx.memory.recentChat.slice(-3);
      }
    })
    .catch(() => {})
    .finally(() => {
      ctx.memory.summaryPending = false;
    });
}

function sanitizeSkillArgs(ctx, skillId, rawArgs, trigger = {}) {
  const sanitized =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...rawArgs } : {};

  if (skillId === "followEntity" || skillId === "lookAndEmote") {
    if ("targetName" in sanitized) {
      const resolved = resolvePlayerTarget(ctx, sanitized.targetName, trigger);
      if (resolved) sanitized.targetName = resolved;
      else delete sanitized.targetName;
    }
  } else if (skillId === "giveItem") {
    if ("playerName" in sanitized) {
      const resolved = resolvePlayerTarget(ctx, sanitized.playerName, trigger);
      if (resolved) sanitized.playerName = resolved;
      else delete sanitized.playerName;
    }
  } else if (skillId === "moveTo") {
    if ("pos" in sanitized && (!sanitized.pos || typeof sanitized.pos !== "object")) {
      delete sanitized.pos;
    }
  }

  return sanitized;
}

function buildDefaultArgs(ctx, skillId, trigger = {}) {
  const speaker = resolvePlayerTarget(ctx, "", trigger);
  let botPos = null;
  try {
    botPos = ctx.bot?.location ? floorPos(ctx.bot.location) : null;
  } catch {}

  switch (skillId) {
    case "followEntity":
      return speaker ? { targetName: speaker } : {};
    case "lookAndEmote":
      return speaker ? { targetName: speaker } : {};
    case "giveItem":
      return speaker ? { playerName: speaker } : {};
    case "chopTree":
      return { count: 12 };
    case "mineVein":
      return { resource: "stone", count: 12 };
    case "collectDrops":
      return { radius: 14 };
    case "huntAnimal":
      return { count: 3 };
    case "areaGuard":
      return { center: ctx.memory?.homePos ?? botPos, radius: 14 };
    case "moveTo": {
      if (trigger?.sender && ctx.dimension?.id) {
        const senderPlayer = findOnlinePlayerByName(trigger.sender, ctx.dimension.id);
        if (senderPlayer) {
          try {
            const loc = senderPlayer.location;
            if (loc) {
              return { pos: { x: loc.x, y: loc.y, z: loc.z }, range: 2.5 };
            }
          } catch {}
        }
      }
      return { pos: ctx.memory?.homePos ?? botPos, range: 2.5 };
    }
    case "chestInteract":
      return { mode: "deposit" };
    case "virtualCraft": {
      const craftItem = findMissingToolCraft(ctx.sensors?.inventoryCounts, ctx.memory) ?? "planks";
      return { item: craftItem, count: 1 };
    }
    default:
      return {};
  }
}

function mergeSkillArgs(ctx, skillId, rawArgs, trigger = {}) {
  return {
    ...buildDefaultArgs(ctx, skillId, trigger),
    ...sanitizeSkillArgs(ctx, skillId, rawArgs, trigger)
  };
}

function normalizePlanSteps(rawPlan) {
  if (!Array.isArray(rawPlan)) return [];
  const steps = [];
  for (const step of rawPlan) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    const skillId = typeof step?.skillId === "string" ? step.skillId.trim() : "";
    if (!ALLOWED_AI_SKILL_IDS.has(skillId)) continue;
    const args = step?.args && typeof step.args === "object" ? step.args : {};
    steps.push({ skillId, args });
  }
  return steps;
}

function startNextQueuedStep(ctx) {
  const queue = ctx.memory?.planQueue;
  if (!Array.isArray(queue) || queue.length === 0) return false;

  while (queue.length > 0) {
    const next = queue.shift();
    if (!next || !ALLOWED_AI_SKILL_IDS.has(next.skillId)) continue;
    const mergedArgs = mergeSkillArgs(ctx, next.skillId, next.args);
    const res = runner.startSkill(ctx, next.skillId, mergedArgs, { source: "plan_queue" });
    if (res.started) return true;
  }
  return false;
}

function scheduleLookAhead(ctx, activeSkillId) {
  if (!LONG_RUNNING_SKILLS.has(activeSkillId)) return;
  if (ctx.memory.planQueue.length > 0) return;
  if (ctx.tick - ctx.memory.lastLookAheadTick < LOOK_AHEAD_COOLDOWN_TICKS) return;
  if (!hasNearbyRealPlayer(ctx)) return;

  ctx.memory.lastLookAheadTick = ctx.tick;
  const compact = serializeState(ctx, { currentSkill: activeSkillId });
  const prompt = ctx.memory.summary
    ? `state:${compact}\nmem:${ctx.memory.summary}`
    : compact;

  requestLookAhead({
    npcId: ctx.id,
    systemInstruction: LOOK_AHEAD_SYSTEM,
    prompt,
    generationConfig: { temperature: 0.3, maxOutputTokens: 90 }
  })
    .then((res) => {
      if (!npcs.has(ctx.id)) return;
      const skillId = typeof res?.data?.skillId === "string" ? res.data.skillId.trim() : "";
      if (!ALLOWED_AI_SKILL_IDS.has(skillId)) return;
      const args = res.data.args && typeof res.data.args === "object" ? res.data.args : {};
      if (ctx.memory.planQueue.length === 0) {
        ctx.memory.planQueue.push({ skillId, args });
      }
    })
    .catch(() => {});
}

function fallbackAfterAiUnavailable(ctx, trigger) {
  const failReason = trigger?.result?.reason ?? ctx.lastFailureReason ?? "";
  if (failReason === "bed_broken" || failReason === "no_bed") {
    emitAmbientEvent(ctx, "broken_bed");
  } else if (failReason === "no_chest" || failReason === "chest_missing") {
    emitAmbientEvent(ctx, "missing_home_chest");
  }

  if (ctx.tick - ctx.memory.lastDecisionFailTick < FALLBACK_IDLE_COOLDOWN_TICKS) {
    return;
  }
  ctx.memory.lastDecisionFailTick = ctx.tick;

  if (runner.isIdle(ctx.id)) {
    runner.startSkill(ctx, "wanderExplore", {}, { source: "fallback" });
  }
}

async function runAiBrain(ctx, trigger = {}) {
  if (!npcs.has(ctx.id) || !isEntityValid(ctx.bot)) return;
  if (!hasNearbyRealPlayer(ctx)) return;

  if (ctx.memory.brainInFlight) {
    if (trigger?.reason === "player_chat") {
      ctx.memory.pendingChatTrigger = trigger;
    }
    return;
  }

  ctx.memory.brainInFlight = true;
  runner.setDecisionPending(ctx.id, true, system.currentTick);
  try {
    const compact = serializeState(ctx, {
      failureReason: trigger?.result?.reason ?? ctx.lastFailureReason ?? null
    });

    const stage1 = await evaluateDecisions(compact, DECISION_SKILL_MAP, { timeoutSec: 5 });
    if (!npcs.has(ctx.id) || !isEntityValid(ctx.bot)) return;

    if (!stage1) {
      fallbackAfterAiUnavailable(ctx, trigger);
      return;
    }

    const isChatTrigger = trigger?.reason === "player_chat";
    const pickedId = stage1.nextSkill?.id ?? null;
    const pickedConfidence = stage1.nextSkill?.confidence ?? 0;
    const shouldInterrupt = Boolean(stage1.interruptCurrent?.yes || runner.isIdle(ctx.id));
    const wantsChat = Boolean(stage1.shouldChat?.yes || isChatTrigger);
    const needsHeavy = Boolean(
      stage1.needsHeavyPlan?.yes ||
        ctx.memory.consecutiveFailures >= 2 ||
        (pickedConfidence < 0.55 && isChatTrigger)
    );

    const promptWithMem = ctx.memory.summary
      ? `state:${compact}\nmem:${ctx.memory.summary}`
      : compact;

    // Path A: Heavy multi-step planning (Gemini 3.5 / 3.1 Flash Lite)
    if (needsHeavy) {
      const planRes = await requestHeavyPlan({
        npcId: ctx.id,
        isPlayerChat: isChatTrigger,
        systemInstruction: HEAVY_PLAN_SYSTEM,
        prompt: promptWithMem,
        generationConfig: { temperature: 0.3, maxOutputTokens: 200 }
      });

      if (!npcs.has(ctx.id) || !isEntityValid(ctx.bot)) return;

      if (planRes?.data) {
        if (typeof planRes.data.chat === "string" && planRes.data.chat.trim()) {
          ctx.emitChat(planRes.data.chat);
        }
        const steps = normalizePlanSteps(planRes.data.plan);
        if (steps.length > 0) {
          ctx.memory.planQueue = steps.slice(1).map((step) => ({
            skillId: step.skillId,
            args: sanitizeSkillArgs(ctx, step.skillId, step.args, trigger)
          }));
          const first = steps[0];
          const res = runner.startSkill(
            ctx,
            first.skillId,
            mergeSkillArgs(ctx, first.skillId, first.args, trigger),
            {
              source: "heavy_plan",
              force: Boolean(shouldInterrupt || isChatTrigger),
              respectCriticalReflex: true
            }
          );
          if (res.started) {
            ctx.memory.consecutiveFailures = 0;
            return;
          }
        }
      }
    }

    // Path B: Fast player reply + argument extraction (Gemma 4 26B)
    const needsArgsFromChat =
      isChatTrigger && pickedId && ARG_DEPENDENT_SKILLS.has(pickedId);

    if (wantsChat || needsArgsFromChat) {
      const chatRes = await requestFastChat({
        npcId: ctx.id,
        systemInstruction: FAST_CHAT_SYSTEM,
        prompt: promptWithMem,
        generationConfig: { temperature: 0.35, maxOutputTokens: 120 }
      });

      if (!npcs.has(ctx.id) || !isEntityValid(ctx.bot)) return;

      if (chatRes?.data) {
        if (typeof chatRes.data.chat === "string" && chatRes.data.chat.trim()) {
          ctx.emitChat(chatRes.data.chat);
        }

        const chatSkill =
          typeof chatRes.data.skillId === "string" &&
          ALLOWED_AI_SKILL_IDS.has(chatRes.data.skillId.trim())
            ? chatRes.data.skillId.trim()
            : null;
        const isDirectChatOrder = Boolean(isChatTrigger && chatSkill);
        const chosenSkill = chatSkill ?? pickedId;

        if (
          chosenSkill &&
          ALLOWED_AI_SKILL_IDS.has(chosenSkill) &&
          (isDirectChatOrder || shouldInterrupt)
        ) {
          const rawArgs =
            chatRes.data.args && typeof chatRes.data.args === "object"
              ? chatRes.data.args
              : {};
          const mergedArgs = mergeSkillArgs(ctx, chosenSkill, rawArgs, trigger);
          const started = runner.startSkill(ctx, chosenSkill, mergedArgs, {
            source: "fast_chat",
            force: isDirectChatOrder ? true : Boolean(stage1.interruptCurrent?.yes),
            respectCriticalReflex: true
          });
          if (started.started) {
            scheduleLookAhead(ctx, chosenSkill);
            return;
          }
        }
      }
    }

    // Path C: Direct zero-output-token Stage 1 choice execution
    if (pickedId && ALLOWED_AI_SKILL_IDS.has(pickedId) && shouldInterrupt) {
      const args = buildDefaultArgs(ctx, pickedId, trigger);
      const started = runner.startSkill(ctx, pickedId, args, {
        source: "decision",
        force: Boolean(stage1.interruptCurrent?.yes),
        respectCriticalReflex: true
      });
      if (started.started) {
        scheduleLookAhead(ctx, pickedId);
        return;
      }
    }

    fallbackAfterAiUnavailable(ctx, trigger);
  } catch {
    fallbackAfterAiUnavailable(ctx, trigger);
  } finally {
    ctx.memory.brainInFlight = false;
    if (npcs.has(ctx.id)) {
      runner.setDecisionPending(ctx.id, false, system.currentTick);
      if (ctx.memory.pendingChatTrigger && isEntityValid(ctx.bot)) {
        const nextTrigger = ctx.memory.pendingChatTrigger;
        ctx.memory.pendingChatTrigger = null;
        system.run(() => {
          if (npcs.has(ctx.id) && isEntityValid(ctx.bot)) {
            runAiBrain(ctx, nextTrigger);
          }
        });
      }
    } else {
      ctx.memory.pendingChatTrigger = null;
    }
  }
}

const budgetManager = new TickBudgetManager({ maxNpcsPerTick: 2, maxScanCostPerNpc: 24 });

const runner = new SkillRunner({
  skills: ALL_SKILLS,
  reflexes: ALL_REFLEXES,
  budgetManager,
  sensorRefreshInterval: 10,
  decisionCooldownTicks: 40,
  autopilotFailureBackoffTicks: 120,
  autopilot: evaluateAutopilot,
  onSkillFinished(ctx, result) {
    ctx.lastResult = result;

    if (result.status === SkillStatus.FAILED) {
      ctx.lastFailureReason = result.reason ?? "unknown";
      if (!result.isReflex) ctx.memory.consecutiveFailures++;

      if (result.reason === "bed_broken" || result.reason === "no_bed") {
        emitAmbientEvent(ctx, "broken_bed");
      } else if (result.reason === "no_chest" || result.reason === "chest_missing") {
        emitAmbientEvent(ctx, "missing_home_chest");
      }
    } else if (result.status === SkillStatus.SUCCESS) {
      ctx.lastFailureReason = null;
      if (!result.isReflex) ctx.memory.consecutiveFailures = 0;

      if (result.skillId === "trashCleanup") {
        emitAmbientEvent(ctx, "throw_trash");
      }

      // Immediately continue any staged multi-step or look-ahead plan at 0 extra calls.
      if (!result.isReflex && ctx.memory.planQueue.length > 0) {
        startNextQueuedStep(ctx);
      }
    }
  },
  onNeedDecision(ctx, trigger) {
    if (!hasNearbyRealPlayer(ctx)) return;
    if (startNextQueuedStep(ctx)) return;
    runAiBrain(ctx, trigger);
  }
});

function createNpcContext(bot, name, ownerName, spawnPos, testHandle = null) {
  const id = `npc_${npcSeq++}`;
  const ctx = {
    id,
    name,
    bot,
    test: testHandle,
    dimension: bot.dimension,
    tick: system.currentTick,
    sensors: createEmptySensors(),
    memory: {
      homePos: floorPos(spawnPos),
      bedPos: null,
      chestPos: null,
      furnacePos: null,
      tablePos: null,
      allyEntityIds,
      ownerName: ownerName ?? null,
      teamId: null,
      recentChat: [],
      planQueue: [],
      summary: "",
      summaryPending: false,
      brainInFlight: false,
      pendingChatTrigger: null,
      workstationScanGen: 0,
      lastChatTick: -999,
      lastLookAheadTick: -999,
      lastDecisionFailTick: -999,
      consecutiveFailures: 0
    },
    skillState: {},
    activeSkill: null,
    args: {},
    lastFailureReason: null,
    lastResult: null,
    emitChat(text) {
      ctx.memory.lastChatTick = system.currentTick;
      broadcastNpcChat(ctx.name, text);
      pushChatMemory(ctx, ctx.name, text);
    }
  };
  return ctx;
}

function scanHomeWorkstations(ctx, centerPos) {
  if (!ctx || !centerPos) return;

  cancelWorkstationScan(ctx.id);
  const origin = floorPos(centerPos);
  const scanGen = (ctx.memory.workstationScanGen ?? 0) + 1;
  ctx.memory.workstationScanGen = scanGen;

  const inspectOffset = (dx, dy, dz) => {
    const pos = { x: origin.x + dx, y: origin.y + dy, z: origin.z + dz };
    const block = getBlockSafe(ctx.dimension, pos);
    if (!block) return;
    const id = block.typeId;
    if (!ctx.memory.bedPos && (id === "minecraft:bed" || id.endsWith("_bed"))) {
      ctx.memory.bedPos = pos;
    } else if (!ctx.memory.chestPos && CHEST_BLOCK_IDS.has(id)) {
      ctx.memory.chestPos = pos;
    } else if (!ctx.memory.furnacePos && FURNACE_BLOCK_IDS.has(id)) {
      ctx.memory.furnacePos = pos;
    } else if (!ctx.memory.tablePos && id === "minecraft:crafting_table") {
      ctx.memory.tablePos = pos;
    }
  };

  const hasAllWorkstations = () =>
    Boolean(
      ctx.memory.bedPos &&
        ctx.memory.chestPos &&
        ctx.memory.furnacePos &&
        ctx.memory.tablePos
    );

  const isScanCurrent = () =>
    ctx.memory.workstationScanGen === scanGen &&
    npcs.has(ctx.id) &&
    isEntityValid(ctx.bot);

  if (typeof system.runJob === "function") {
    const jobId = system.runJob(
      (function* () {
        let reads = 0;
        try {
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -6; dx <= 6; dx++) {
              for (let dz = -6; dz <= 6; dz++) {
                if (!isScanCurrent() || hasAllWorkstations()) return;
                inspectOffset(dx, dy, dz);
                reads++;
                if (reads >= WORKSTATION_SCAN_BATCH_SIZE) {
                  reads = 0;
                  yield;
                }
              }
            }
          }
        } finally {
          if (ctx.memory.workstationScanGen === scanGen) {
            activeWorkstationScans.delete(ctx.id);
          }
        }
      })()
    );
    activeWorkstationScans.set(ctx.id, { kind: "job", handle: jobId });
    return;
  }

  // Fallback for older BDS builds without system.runJob
  let dy = -2;
  let dx = -6;
  let dz = -6;
  const runId = system.runInterval(() => {
    const finish = () => {
      try {
        system.clearRun(runId);
      } catch {}
      if (ctx.memory.workstationScanGen === scanGen) {
        activeWorkstationScans.delete(ctx.id);
      }
    };

    if (!isScanCurrent() || hasAllWorkstations()) {
      finish();
      return;
    }

    let reads = 0;
    while (reads < WORKSTATION_SCAN_BATCH_SIZE) {
      if (!isScanCurrent() || hasAllWorkstations()) {
        finish();
        return;
      }

      inspectOffset(dx, dy, dz);
      reads++;

      dz++;
      if (dz > 6) {
        dz = -6;
        dx++;
        if (dx > 6) {
          dx = -6;
          dy++;
          if (dy > 2) {
            finish();
            return;
          }
        }
      }
    }
  }, 1);
  activeWorkstationScans.set(ctx.id, { kind: "interval", handle: runId });
}

function registerSpawnedBot(bot, req, testHandle = null) {
  const ctx = createNpcContext(bot, req.name, req.ownerName, req.pos, testHandle);

  npcs.set(ctx.id, ctx);
  if (bot.id) {
    ctx._botEntityId = bot.id;
    botEntityToNpcId.set(bot.id, ctx.id);
    allyEntityIds.add(bot.id);
  }
  runner.registerNpc(ctx);
  scanHomeWorkstations(ctx, req.pos);

  req.reply?.(`§a[AI-NPC] Spawned ${ctx.name} (${ctx.id}).`);
  return true;
}

function spawnQueuedNpcViaHarness(req) {
  if (!activeHarnessTest) return false;

  let bot;
  try {
    bot = activeHarnessTest.spawnSimulatedPlayer(
      { x: 0, y: 1, z: 0 },
      req.name,
      GameMode.Survival
    );
  } catch (err) {
    req.reply?.(`§c[AI-NPC] Spawn failed: ${err}`);
    return false;
  }

  try {
    bot.teleport(req.pos, { dimension: req.dimension });
  } catch {}

  return registerSpawnedBot(bot, req, activeHarnessTest);
}

function removeNpc(ctx) {
  if (!ctx) return;
  ctx.memory.workstationScanGen = (ctx.memory.workstationScanGen ?? 0) + 1;
  ctx.memory.pendingChatTrigger = null;
  cancelWorkstationScan(ctx.id);
  runner.unregisterNpc(ctx.id, ctx);

  let botId = ctx._botEntityId ?? null;
  try {
    if (ctx.bot?.id) botId = ctx.bot.id;
  } catch {}
  if (botId) {
    botEntityToNpcId.delete(botId);
    allyEntityIds.delete(botId);
  }

  npcs.delete(ctx.id);
  try {
    ctx.bot?.disconnect?.();
  } catch {}
}

function findNpcByName(nameQuery) {
  if (!nameQuery) return null;
  const lower = nameQuery.trim().toLowerCase();
  for (const ctx of npcs.values()) {
    if (ctx.name.toLowerCase() === lower || ctx.id.toLowerCase() === lower) {
      return ctx;
    }
  }
  return null;
}

// Fallback GameTest harness only needed on older BDS builds without standalone spawnSimulatedPlayer.
if (!HAS_DIRECT_SPAWN) {
  gametest
    .register(HARNESS_NAMESPACE, HARNESS_NAME, (test) => {
      activeHarnessTest = test;
      harnessBootRequested = false;

      while (pendingSpawns.length > 0) {
        spawnQueuedNpcViaHarness(pendingSpawns.shift());
      }
    })
    .maxTicks(2147483647)
    .structureName(HARNESS_FULL_ID)
    .padding(0);
}

function requestNpcSpawn(anchorPlayer, reply, rawName) {
  const name =
    (rawName || `NPC_${npcSeq}`).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || `NPC_${npcSeq}`;

  const targetPlayer = anchorPlayer ?? getRealOnlinePlayers()[0] ?? null;
  if (!targetPlayer) {
    reply("§c[AI-NPC] Join the server with at least one player before spawning an NPC.");
    return;
  }

  const spawnPos = {
    x: targetPlayer.location.x + 1.5,
    y: targetPlayer.location.y,
    z: targetPlayer.location.z + 1.5
  };

  const req = {
    name,
    pos: spawnPos,
    dimension: targetPlayer.dimension,
    ownerName: targetPlayer.name,
    reply
  };

  // Preferred path on modern BDS: standalone spawnSimulatedPlayer (no .mcstructure needed).
  if (HAS_DIRECT_SPAWN) {
    try {
      const dimLocation = {
        dimension: targetPlayer.dimension,
        x: spawnPos.x,
        y: spawnPos.y,
        z: spawnPos.z
      };
      const bot = gametest.spawnSimulatedPlayer(dimLocation, name, GameMode.Survival);
      registerSpawnedBot(bot, req, null);
    } catch (err) {
      reply(`§c[AI-NPC] Spawn failed: ${err}`);
    }
    return;
  }

  if (activeHarnessTest) {
    spawnQueuedNpcViaHarness(req);
    return;
  }

  pendingSpawns.push(req);
  if (!harnessBootRequested) {
    harnessBootRequested = true;
    reply(`§e[AI-NPC] Starting GameTest harness (${HARNESS_FULL_ID})...`);
    try {
      targetPlayer.dimension.runCommand(`gametest run ${HARNESS_FULL_ID}`);
    } catch {
      harnessBootRequested = false;
      reply(
        `§c[AI-NPC] Could not auto-start harness. Save a 1x1x1 structure named '${HARNESS_FULL_ID}' and run /gametest run ${HARNESS_FULL_ID}.`
      );
    }
  }
}

function buildStatusText() {
  const bucket = getDecisionBucketStatus();
  const router = getRouterStats();
  const modeLabel = HAS_DIRECT_SPAWN
    ? "direct"
    : activeHarnessTest
      ? "harness ready"
      : "harness not started";
  const lines = [
    `§b[AI-NPC] Active: ${npcs.size} | Spawn mode: ${modeLabel}`,
    `§7Decisions bucket: ${bucket.tokens}/${bucket.capacity} | LLM queue: ${router.queued} (in-flight: ${router.inFlight})`
  ];
  for (const ctx of npcs.values()) {
    const sk = ctx.activeSkill?.id ?? "idle";
    lines.push(
      `§f- ${ctx.name} (${ctx.id}): HP ${Math.round(ctx.sensors.hp)}/${Math.round(ctx.sensors.maxHp)} | skill=${sk} | queued=${ctx.memory.planQueue.length}`
    );
  }
  return lines.join("\n");
}

function buildDebugLines(arg) {
  const targets = arg ? [findNpcByName(arg)].filter(Boolean) : Array.from(npcs.values());
  if (targets.length === 0) {
    return [
      arg ? `§c[AI-NPC] No NPC named '${arg}'.` : "§e[AI-NPC] No active NPCs to debug."
    ];
  }

  const lines = [];
  for (const ctx of targets) {
    let posStr = "unknown";
    let onGround = "unknown";
    try {
      const loc = ctx.bot?.location;
      if (loc) {
        posStr = `(${loc.x.toFixed(1)},${loc.y.toFixed(1)},${loc.z.toFixed(1)})`;
      }
    } catch {}
    try {
      if (typeof ctx.bot?.isOnGround === "boolean") {
        onGround = String(ctx.bot.isOnGround);
      }
    } catch {}

    const activeSkill = ctx.activeSkill?.id ?? "idle";
    let argsStr = "{}";
    try {
      argsStr = JSON.stringify(ctx.args ?? {});
    } catch {}
    let suspendedSkill = "none";
    try {
      suspendedSkill = runner.getSuspendedSkill?.(ctx.id)?.id ?? "none";
    } catch {}
    const lastFail = ctx.lastFailureReason ?? "none";
    const recentChatCount = Array.isArray(ctx.memory?.recentChat)
      ? ctx.memory.recentChat.length
      : 0;

    lines.push(
      `§b[AI-NPC Debug] §f${ctx.name} (${ctx.id}) ` +
        `pos=${posStr} isOnGround=${onGround} activeSkill=${activeSkill} args=${argsStr} ` +
        `suspendedSkill=${suspendedSkill} lastFailureReason=${lastFail} recentChat=${recentChatCount}`
    );
  }
  return lines;
}

function buildHelpText() {
  return (
    "§b[AI-NPC] Commands (use /npc or !npc):\n" +
    "§f/npc spawn <name> §7- Spawn an AI NPC near you\n" +
    "§f/npc remove <name|all> §7- Despawn NPC(s)\n" +
    "§f/npc home [name] §7- Set home + scan bed/chest/furnace/table\n" +
    "§f/npc stop [name] §7- Stop active task and clear plan\n" +
    "§f/npc status §7- Show NPC & AI quota stats\n" +
    "§f/npc debug [name] §7- Print live diagnostics for NPC(s)"
  );
}

function executeNpcAction(sender, reply, sub, arg) {
  const action = String(sub ?? "help").toLowerCase();

  if (action === "spawn") {
    requestNpcSpawn(sender, reply, arg);
    return;
  }

  if (action === "remove" || action === "despawn") {
    if (!arg) {
      reply("§eUsage: /npc remove <name|all>");
      return;
    }
    if (arg.toLowerCase() === "all") {
      const count = npcs.size;
      for (const ctx of Array.from(npcs.values())) removeNpc(ctx);
      clearQueue();
      reply(`§a[AI-NPC] Removed ${count} NPC(s).`);
      return;
    }
    const target = findNpcByName(arg);
    if (!target) {
      reply(`§c[AI-NPC] No NPC named '${arg}'.`);
      return;
    }
    removeNpc(target);
    reply(`§a[AI-NPC] Removed ${target.name}.`);
    return;
  }

  if (action === "home") {
    const anchor = sender ?? getRealOnlinePlayers()[0] ?? null;
    if (!anchor) {
      reply("§c[AI-NPC] Run /npc home in-game so we know which coordinates to save.");
      return;
    }
    const targets = arg ? [findNpcByName(arg)].filter(Boolean) : Array.from(npcs.values());
    if (targets.length === 0) {
      reply("§c[AI-NPC] No matching NPC found.");
      return;
    }
    const pos = floorPos(anchor.location);
    for (const ctx of targets) {
      ctx.memory.homePos = pos;
      ctx.memory.bedPos = null;
      ctx.memory.chestPos = null;
      ctx.memory.furnacePos = null;
      ctx.memory.tablePos = null;
      scanHomeWorkstations(ctx, pos);
    }
    reply(`§a[AI-NPC] Set home (${pos.x}, ${pos.y}, ${pos.z}) for ${targets.length} NPC(s).`);
    return;
  }

  if (action === "stop") {
    const targets = arg ? [findNpcByName(arg)].filter(Boolean) : Array.from(npcs.values());
    for (const ctx of targets) {
      ctx.memory.planQueue = [];
      runner.stopSkill(ctx);
    }
    reply(`§a[AI-NPC] Stopped ${targets.length} NPC(s).`);
    return;
  }

  if (action === "status") {
    reply(buildStatusText());
    return;
  }

  if (action === "debug") {
    const lines = buildDebugLines(arg);
    for (const line of lines) {
      const plain = stripColors(line);
      if (sender) {
        reply(line);
        console.warn(plain);
      } else {
        console.warn(plain);
      }
    }
    return;
  }

  reply(buildHelpText());
}

function handleChatCommand(player, message) {
  const parts = message.trim().split(/\s+/);
  const sub = (parts[1] ?? "help").toLowerCase();
  const arg = parts[2];
  executeNpcAction(player, (msg) => player.sendMessage(msg), sub, arg);
}

// Native slash command registration: /npc <spawn|remove|home|stop|status|debug|help> [name]
// Works both in-game (with autocomplete) and in the BDS server console.
if (system.beforeEvents?.startup) {
  system.beforeEvents.startup.subscribe((init) => {
    const reg = init.customCommandRegistry;
    if (!reg) return;

    reg.registerEnum("ainpc:action", [
      "spawn",
      "remove",
      "home",
      "stop",
      "status",
      "debug",
      "help"
    ]);
    reg.registerCommand(
      {
        name: "ainpc:npc",
        description: "Manage AI-NPC bots (spawn, remove, home, stop, status, debug, help)",
        permissionLevel: CommandPermissionLevel.GameDirectors,
        cheatsRequired: false,
        mandatoryParameters: [
          { name: "ainpc:action", type: CustomCommandParamType.Enum }
        ],
        optionalParameters: [
          { name: "target", type: CustomCommandParamType.String }
        ]
      },
      (origin, action, target) => {
        const sender =
          origin?.sourceEntity?.typeId === "minecraft:player" ? origin.sourceEntity : null;
        const reply = (msg) => {
          if (sender) sender.sendMessage(msg);
          else console.warn(stripColors(msg));
        };

        const sub = String(action ?? "help").toLowerCase();
        if (sub === "status") {
          const text = buildStatusText();
          return { status: CustomCommandStatus.Success, message: stripColors(text) };
        }
        if (sub === "help") {
          const text = buildHelpText();
          return { status: CustomCommandStatus.Success, message: stripColors(text) };
        }

        system.run(() => {
          executeNpcAction(sender, reply, sub, target);
        });

        return {
          status: CustomCommandStatus.Success,
          message: `[AI-NPC] Running '${sub}'${target ? ` (${target})` : ""}...`
        };
      }
    );
  });
}

function handlePlayerChat(sender, message) {
  if (!isEntityValid(sender) || botEntityToNpcId.has(sender.id)) return;
  if (npcs.size === 0) return;

  const msgLower = message.toLowerCase();
  const addressed = [];
  const nearby = [];

  for (const ctx of npcs.values()) {
    if (!isEntityValid(ctx.bot)) continue;
    if (ctx.dimension?.id !== sender.dimension?.id) continue;

    let d = Infinity;
    try {
      d = dist(ctx.bot.location, sender.location);
    } catch {
      continue;
    }

    const mentioned = msgLower.includes(ctx.name.toLowerCase());
    if (mentioned) {
      addressed.push({ ctx, d });
    } else if (d <= CHAT_HEAR_RADIUS) {
      nearby.push({ ctx, d });
    }
  }

  // Prefer directly named NPCs; otherwise wake only the closest nearby NPC to conserve quota.
  let recipients = addressed.map((e) => e.ctx);
  if (recipients.length === 0 && nearby.length > 0) {
    nearby.sort((a, b) => a.d - b.d);
    recipients = [nearby[0].ctx];
  }

  for (const ctx of recipients) {
    pushChatMemory(ctx, sender.name, message);
    runAiBrain(ctx, {
      reason: "player_chat",
      sender: sender.name,
      message,
      tick: system.currentTick
    });
  }
}

// Chat listener: intercept !npc fallback cleanly and route normal chat to nearby NPCs.
if (world.beforeEvents?.chatSend) {
  world.beforeEvents.chatSend.subscribe((ev) => {
    const msg = String(ev.message ?? "");
    const sender = ev.sender;

    if (msg.trim().toLowerCase().startsWith("!npc")) {
      ev.cancel = true;
      system.run(() => handleChatCommand(sender, msg));
      return;
    }

    system.run(() => handlePlayerChat(sender, msg));
  });
} else if (world.afterEvents?.chatSend) {
  world.afterEvents.chatSend.subscribe((ev) => {
    const msg = String(ev.message ?? "");
    if (msg.trim().toLowerCase().startsWith("!npc")) {
      handleChatCommand(ev.sender, msg);
      return;
    }
    handlePlayerChat(ev.sender, msg);
  });
}

// Damage listener: feeds selfDefense and emergencyFlee reflexes immediately.
world.afterEvents.entityHurt.subscribe((ev) => {
  const npcId = botEntityToNpcId.get(ev.hurtEntity?.id);
  if (!npcId) return;
  const ctx = npcs.get(npcId);
  if (!ctx) return;

  const attacker = ev.damageSource?.damagingEntity ?? null;
  runner.recordDamage(ctx, attacker, system.currentTick);

  if (ctx.sensors.hp <= ctx.sensors.maxHp * 0.4) {
    emitAmbientEvent(ctx, "call_help");
  }
});

// Death listener: zero-token killer taunts, death reactions, and dead NPC cleanup.
world.afterEvents.entityDie.subscribe((ev) => {
  const dead = ev.deadEntity;
  const killer = ev.damageSource?.damagingEntity ?? null;

  const deadNpcId = botEntityToNpcId.get(dead?.id);
  if (deadNpcId) {
    const ctx = npcs.get(deadNpcId);
    if (ctx) {
      removeNpc(ctx);
    } else if (dead?.id) {
      botEntityToNpcId.delete(dead.id);
      allyEntityIds.delete(dead.id);
    }
    return;
  }

  const killerNpcId = botEntityToNpcId.get(killer?.id);
  if (killerNpcId) {
    const killerCtx = npcs.get(killerNpcId);
    if (killerCtx) emitAmbientEvent(killerCtx, "killer_taunt");
  }

  if (dead?.typeId === "minecraft:player") {
    for (const ctx of npcs.values()) {
      if (!isEntityValid(ctx.bot)) continue;
      try {
        if (
          ctx.dimension?.id === dead.dimension?.id &&
          dist(ctx.bot.location, dead.location) <= CHAT_HEAR_RADIUS
        ) {
          emitAmbientEvent(ctx, "death_reaction");
          break;
        }
      } catch {}
    }
  }
});

// Main 20-TPS tick loop (pauses completely when no real players are online).
system.runInterval(() => {
  if (npcs.size === 0) return;

  const tick = system.currentTick;
  const activeContexts = [];

  for (const ctx of Array.from(npcs.values())) {
    if (!isEntityValid(ctx.bot)) {
      removeNpc(ctx);
      continue;
    }
    ctx.dimension = ctx.bot.dimension;
    ctx.tick = tick;
    activeContexts.push(ctx);
  }

  if (activeContexts.length === 0) return;
  if (getRealOnlinePlayers().length === 0) return;

  runner.tickAll(activeContexts, tick);
}, 1);

console.warn(
  `[AI-NPC] Script loaded (spawn mode: ${HAS_DIRECT_SPAWN ? "direct" : "harness"})! Use /npc spawn <name>.`
);

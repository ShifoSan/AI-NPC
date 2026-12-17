import { defineSkill, SkillPriority, SkillResult } from "../../core/contracts.js";

const DEFAULT_GLOBAL_COOLDOWN = 120; // 6s between any ambient lines per NPC
const DEFAULT_EVENT_COOLDOWN = 300;  // 15s between repeats of the same event

const CHAT_LINES = Object.freeze({
  death_reaction: [
    "Oof, rough way to go.",
    "Watch your step out there!",
    "RIP. I'll keep an eye out.",
    "Ouch, that looked painful.",
    "Stay safe out there."
  ],
  killer_taunt: [
    "Got 'em!",
    "Shouldn't have picked a fight.",
    "Target down.",
    "Too slow!",
    "All clear now."
  ],
  throw_trash: [
    "Clearing out some junk.",
    "Too much clutter in my pockets.",
    "Dropping the extra dirt.",
    "Making room in my bag."
  ],
  call_help: [
    "Need backup over here!",
    "Help! Taking heavy hits!",
    "Could use a hand right now!",
    "Hostiles on me, need help!"
  ],
  broken_bed: [
    "Hey, where did my bed go?",
    "My bed is gone...",
    "Looks like my bed broke.",
    "Need a new bed before night."
  ],
  missing_home_chest: [
    "Can't find my home chest.",
    "Where's our storage chest?",
    "My chest is missing...",
    "No home chest—holding onto my loot."
  ]
});

// Per-NPC cooldown and anti-repeat state: npcId -> { lastGlobalTick, events: { [event]: { tick, idx } } }
const npcChatHistory = new Map();

function getNpcHistory(npcId) {
  let entry = npcChatHistory.get(npcId);
  if (!entry) {
    entry = { lastGlobalTick: -99999, events: {} };
    npcChatHistory.set(npcId, entry);
  }
  return entry;
}

function isOnCooldown(npcId, event, currentTick, eventCooldown) {
  const history = getNpcHistory(npcId);
  if (currentTick - history.lastGlobalTick < DEFAULT_GLOBAL_COOLDOWN) return true;
  const lastEvent = history.events[event];
  if (lastEvent && currentTick - lastEvent.tick < eventCooldown) return true;
  return false;
}

function pickLine(npcId, event, tick) {
  const lines = CHAT_LINES[event];
  const history = getNpcHistory(npcId);
  const prevIdx = history.events[event]?.idx ?? -1;

  let idx = Math.abs((tick + npcId.length * 7) % lines.length);
  if (idx === prevIdx && lines.length > 1) {
    idx = (idx + 1) % lines.length;
  }

  history.lastGlobalTick = tick;
  history.events[event] = { tick, idx };
  return lines[idx];
}

export default defineSkill({
  id: "ambientChatter",
  category: "social",
  priority: SkillPriority.SOCIAL,
  interruptible: true,
  description: "Emits short zero-token fallback chat lines for standard NPC events with per-NPC cooldowns.",

  canRun(ctx, args) {
    const event = args?.event;
    if (!event || !CHAT_LINES[event]) return false;
    const cooldown = Number(args?.cooldownTicks) || DEFAULT_EVENT_COOLDOWN;
    return !isOnCooldown(ctx.id, event, ctx.tick, cooldown);
  },

  tick(ctx, args) {
    const event = args?.event;
    if (!event || !CHAT_LINES[event]) {
      return SkillResult.failed("unknown_chat_event");
    }

    const cooldown = Number(args?.cooldownTicks) || DEFAULT_EVENT_COOLDOWN;
    if (isOnCooldown(ctx.id, event, ctx.tick, cooldown)) {
      return SkillResult.failed("chat_cooldown");
    }

    const line = pickLine(ctx.id, event, ctx.tick);
    try {
      ctx.emitChat?.(line);
    } catch {
      return SkillResult.failed("emit_chat_failed");
    }

    return SkillResult.success(`chatted_${event}`);
  }
});

import { world } from "@minecraft/server";

const DEFAULT_MAX_TOKENS = 180;
const CHARS_PER_TOKEN = 3.5;

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / CHARS_PER_TOKEN);
}

function stripNs(id) {
  if (!id || typeof id !== "string") return "";
  return id.startsWith("minecraft:") ? id.slice(10) : id;
}

function sanitizeText(value, maxLen) {
  if (value == null) return "";
  const cleaned = String(value).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(0, maxLen - 1)) + "…";
}

function hasValidPos(pos) {
  return Boolean(
    pos &&
      typeof pos === "object" &&
      typeof pos.x === "number" &&
      Number.isFinite(pos.x) &&
      typeof pos.y === "number" &&
      Number.isFinite(pos.y) &&
      typeof pos.z === "number" &&
      Number.isFinite(pos.z)
  );
}

export function formatTimeOfDay(ticks) {
  if (typeof ticks !== "number" || Number.isNaN(ticks)) return "unknown";
  const t = ((Math.floor(ticks) % 24000) + 24000) % 24000;
  let phase = "night";
  if (t < 1000 || t >= 23000) phase = "dawn";
  else if (t < 12000) phase = "day";
  else if (t < 13500) phase = "dusk";
  return `${phase}(${t})`;
}

function readTimeOfDay(ctx, opts) {
  if (typeof opts.timeOfDay === "number") return opts.timeOfDay;
  if (typeof ctx?.sensors?.timeOfDay === "number") return ctx.sensors.timeOfDay;
  try {
    return world.getTimeOfDay();
  } catch {
    return null;
  }
}

function readPosition(ctx) {
  try {
    const loc = ctx?.bot?.location;
    if (hasValidPos(loc)) {
      return `${Math.round(loc.x)},${Math.round(loc.y)},${Math.round(loc.z)}`;
    }
  } catch {}
  return null;
}

function readHunger(ctx) {
  const sensors = ctx?.sensors;
  let hunger = sensors?.hunger;
  let maxHunger = sensors?.maxHunger;

  if (typeof hunger !== "number" || typeof maxHunger !== "number") {
    try {
      const comp = ctx?.bot?.getComponent?.("minecraft:player.hunger");
      if (comp) {
        if (typeof hunger !== "number") hunger = comp.currentValue;
        if (typeof maxHunger !== "number") maxHunger = comp.effectiveMax;
      }
    } catch {}
  }

  if (typeof hunger !== "number" || !Number.isFinite(hunger)) return null;
  if (typeof maxHunger !== "number" || !Number.isFinite(maxHunger) || maxHunger <= 0) {
    maxHunger = 20;
  }

  const roundedHunger = Math.round(hunger);
  const roundedMax = Math.round(maxHunger);
  if (roundedHunger >= roundedMax) return null;
  return `${roundedHunger}/${roundedMax}`;
}

function readWorkstations(ctx) {
  const mem = ctx?.memory;
  if (!mem || typeof mem !== "object") return null;

  const flags = [];
  if (hasValidPos(mem.homePos)) flags.push("home");
  if (hasValidPos(mem.bedPos)) flags.push("bed");
  if (hasValidPos(mem.chestPos)) flags.push("chest");
  if (hasValidPos(mem.furnacePos)) flags.push("furnace");
  if (hasValidPos(mem.tablePos)) flags.push("table");
  return flags.length > 0 ? flags.join(",") : null;
}

function readHealthAndHazards(ctx) {
  const sensors = ctx?.sensors;
  let hp = sensors?.hp;
  let maxHp = sensors?.maxHp;

  if (typeof hp !== "number" || typeof maxHp !== "number") {
    try {
      const comp = ctx?.bot?.getComponent?.("minecraft:health");
      if (comp) {
        if (typeof hp !== "number") hp = comp.currentValue;
        if (typeof maxHp !== "number") maxHp = comp.effectiveMax;
      }
    } catch {}
  }

  hp = typeof hp === "number" ? Math.round(hp) : 20;
  maxHp = typeof maxHp === "number" ? Math.round(maxHp) : 20;

  const hazards = [];
  if (sensors?.isOnFire) hazards.push("fire");
  if (sensors?.nearLava) hazards.push("lava");
  if (sensors?.isInWater) hazards.push("water");
  if (
    typeof ctx?.tick === "number" &&
    typeof sensors?.lastDamagedTick === "number" &&
    ctx.tick - sensors.lastDamagedTick <= 60
  ) {
    hazards.push("hurt");
  }

  return { hpStr: `${hp}/${maxHp}`, hazards };
}

function readInventory(ctx, maxItems) {
  let counts = ctx?.sensors?.inventoryCounts;
  let emptySlots = ctx?.sensors?.emptySlots;

  if (!counts || typeof counts !== "object" || Object.keys(counts).length === 0) {
    counts = {};
    try {
      const container = ctx?.bot?.getComponent?.("minecraft:inventory")?.container;
      if (container) {
        let free = 0;
        for (let i = 0; i < container.size; i++) {
          const item = container.getItem(i);
          if (!item) {
            free++;
            continue;
          }
          counts[item.typeId] = (counts[item.typeId] ?? 0) + item.amount;
        }
        emptySlots = free;
      }
    } catch {}
  }

  const entries = Object.entries(counts)
    .filter(([, amt]) => typeof amt === "number" && amt > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxItems)
    .map(([id, amt]) => `${stripNs(id)}:${amt}`);

  return {
    items: entries,
    emptySlots: typeof emptySlots === "number" ? emptySlots : null
  };
}

function dist3d(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function formatEntityEntry(entity, botLoc) {
  if (!entity || typeof entity !== "object") return null;

  // Support pre-summarized sensor records as well as live Entity instances.
  let isValid = true;
  try {
    if (typeof entity.isValid === "function") isValid = entity.isValid();
    else if (typeof entity.isValid === "boolean") isValid = entity.isValid;
  } catch {
    isValid = false;
  }
  if (!isValid) return null;

  let distance = typeof entity.dist === "number"
    ? entity.dist
    : typeof entity.distance === "number"
      ? entity.distance
      : null;

  if (distance === null && botLoc) {
    try {
      const loc = entity.location;
      if (loc && typeof loc.x === "number") distance = dist3d(botLoc, loc);
    } catch {}
  }

  let typeId = "";
  let name = "";
  let id = null;
  try {
    typeId = stripNs(entity.typeId ?? entity.type ?? "");
    name = entity.name ?? entity.nameTag ?? "";
    id = entity.id ?? null;
  } catch {}

  if (!typeId && !name) return null;

  const label = typeId === "player" && name
    ? `player:${sanitizeText(name, 14)}`
    : typeId || sanitizeText(name, 14);
  const d = distance !== null ? Math.round(distance) : "?";

  return {
    key: id ?? `${label}@${d}`,
    dist: distance ?? 999,
    text: `${label}@${d}m`
  };
}

function readNearbyEntities(ctx, maxEntities) {
  let botLoc = null;
  let botId = null;
  try {
    botLoc = ctx?.bot?.location ?? null;
    botId = ctx?.bot?.id ?? null;
  } catch {}

  const raw = [];
  const sensors = ctx?.sensors;
  if (Array.isArray(sensors?.nearbyEntities)) raw.push(...sensors.nearbyEntities);
  if (sensors?.nearestHostile) raw.push(sensors.nearestHostile);
  if (sensors?.nearestPlayer) raw.push(sensors.nearestPlayer);
  if (Array.isArray(sensors?.nearbyDrops)) raw.push(...sensors.nearbyDrops.slice(0, 2));

  if (raw.length < maxEntities && botLoc && typeof ctx?.dimension?.getEntities === "function") {
    try {
      const queried = ctx.dimension.getEntities({
        location: botLoc,
        maxDistance: 24,
        closest: maxEntities + 1
      });
      if (Array.isArray(queried)) raw.push(...queried);
    } catch {}
  }

  const seen = new Set();
  const formatted = [];
  for (const entity of raw) {
    if (!entity) continue;
    try {
      if (botId && entity.id === botId) continue;
    } catch {}
    const entry = formatEntityEntry(entity, botLoc);
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    formatted.push(entry);
  }

  formatted.sort((a, b) => a.dist - b.dist);
  return formatted.slice(0, maxEntities).map((e) => e.text);
}

function readRecentChat(ctx, opts, maxMessages, maxChars) {
  const source = opts.recentChat ?? ctx?.memory?.recentChat ?? ctx?.recentChat;
  if (!Array.isArray(source) || source.length === 0) return [];

  const slice = source.slice(-maxMessages);
  const out = [];
  for (const entry of slice) {
    if (typeof entry === "string") {
      const text = sanitizeText(entry, maxChars);
      if (text) out.push(text);
      continue;
    }
    if (entry && typeof entry === "object") {
      const sender = sanitizeText(entry.sender ?? entry.author ?? entry.name ?? "", 14);
      const body = sanitizeText(entry.text ?? entry.message ?? entry.content ?? "", maxChars);
      if (!body) continue;
      const line = sender ? `${sender}: ${body}` : body;
      out.push(sanitizeText(line, maxChars));
    }
  }
  return out;
}

function readSkillInfo(ctx, opts) {
  const rawSkill =
    opts.currentSkill ??
    ctx?.currentSkill?.id ??
    ctx?.currentSkill ??
    ctx?.activeSkill?.id ??
    ctx?.activeSkill ??
    ctx?.skillId ??
    "none";

  const rawFailure =
    opts.failureReason ??
    ctx?.lastFailureReason ??
    ctx?.lastFailReason ??
    ctx?.lastFailure ??
    ctx?.lastResult?.reason ??
    ctx?.skillState?.lastFailure ??
    null;

  return {
    skill: sanitizeText(rawSkill || "none", 28),
    fail: rawFailure ? sanitizeText(rawFailure, 40) : null
  };
}

/**
 * Serializes NPC ctx into an ultra-compact JSON string guaranteed <= maxTokens (default 180).
 */
export function serializeState(ctx, opts = {}) {
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const maxInventory = opts.maxInventoryItems ?? 8;
  const maxEntities = opts.maxEntities ?? 6;
  const maxChat = opts.maxChatMessages ?? 3;
  let chatMaxChars = opts.maxChatChars ?? 48;

  const { hpStr, hazards } = readHealthAndHazards(ctx);
  const pos = readPosition(ctx);
  const fd = readHunger(ctx);
  const ws = readWorkstations(ctx);
  const { items: invItems, emptySlots } = readInventory(ctx, maxInventory);
  const { skill, fail } = readSkillInfo(ctx, opts);
  const near = readNearbyEntities(ctx, maxEntities);
  const time = formatTimeOfDay(readTimeOfDay(ctx, opts));
  let chat = readRecentChat(ctx, opts, maxChat, chatMaxChars);

  const state = {
    n: sanitizeText(ctx?.name ?? ctx?.id ?? "npc", 16),
    hp: hpStr,
    t: time,
    sk: skill
  };

  if (pos) state.pos = pos;
  if (fd) state.fd = fd;
  if (hazards.length > 0) state.hz = hazards.join(",");
  if (ws) state.ws = ws;
  if (fail) state.fail = fail;
  if (invItems.length > 0) state.inv = invItems.join(",");
  if (emptySlots !== null) state.free = emptySlots;
  if (near.length > 0) state.near = near;
  if (chat.length > 0) state.chat = chat;

  let serialized = JSON.stringify(state);
  if (estimateTokens(serialized) <= maxTokens) return serialized;

  // Step 1: tighten chat message lengths, then drop oldest chat lines.
  for (const limit of [32, 20]) {
    if (chat.length === 0) break;
    chat = chat.map((line) => sanitizeText(line, limit));
    state.chat = chat;
    serialized = JSON.stringify(state);
    if (estimateTokens(serialized) <= maxTokens) return serialized;
  }
  while (state.chat && state.chat.length > 1 && estimateTokens(serialized) > maxTokens) {
    state.chat = state.chat.slice(1);
    serialized = JSON.stringify(state);
  }
  if (estimateTokens(serialized) <= maxTokens) return serialized;

  // Step 2: trim nearby entities.
  while (state.near && state.near.length > 2 && estimateTokens(serialized) > maxTokens) {
    state.near = state.near.slice(0, -1);
    serialized = JSON.stringify(state);
  }
  if (estimateTokens(serialized) <= maxTokens) return serialized;

  // Step 3: trim inventory list.
  const trimmedInv = [...invItems];
  while (trimmedInv.length > 2 && estimateTokens(serialized) > maxTokens) {
    trimmedInv.pop();
    state.inv = trimmedInv.join(",");
    serialized = JSON.stringify(state);
  }
  if (estimateTokens(serialized) <= maxTokens) return serialized;

  // Step 4: drop optional fields in lowest-signal order before dropping near/inv.
  if (state.fail) {
    state.fail = sanitizeText(state.fail, 20);
    serialized = JSON.stringify(state);
    if (estimateTokens(serialized) <= maxTokens) return serialized;
  }
  delete state.free;
  serialized = JSON.stringify(state);
  if (estimateTokens(serialized) <= maxTokens) return serialized;

  delete state.pos;
  serialized = JSON.stringify(state);
  if (estimateTokens(serialized) <= maxTokens) return serialized;

  delete state.ws;
  serialized = JSON.stringify(state);
  if (estimateTokens(serialized) <= maxTokens) return serialized;

  delete state.fd;
  if (state.chat && state.chat.length > 0) {
    state.chat = [sanitizeText(state.chat[state.chat.length - 1], 16)];
  }
  serialized = JSON.stringify(state);
  if (estimateTokens(serialized) <= maxTokens) return serialized;

  delete state.near;
  delete state.inv;
  serialized = JSON.stringify(state);
  if (estimateTokens(serialized) <= maxTokens) return serialized;

  const maxChars = Math.floor(maxTokens * CHARS_PER_TOKEN);
  return serialized.slice(0, maxChars);
}

export default serializeState;

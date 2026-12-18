import { system, world } from "@minecraft/server";
import {
  createEmptySensors,
  SkillPriority,
  SkillResult,
  SkillStatus
} from "./contracts.js";
import {
  dist,
  floorPos,
  getBlockSafe,
  getHealth,
  getHunger,
  getInventoryCounts,
  isEntityAlive,
  isEntityValid
} from "./primitives.js";
import { evaluateAutopilot } from "./autopilot.js";

const DEFAULT_MAX_NPCS_PER_TICK = 2;
const DEFAULT_MAX_SCAN_COST_PER_NPC = 24;
const DEFAULT_SENSOR_REFRESH_TICKS = 10;
const DEFAULT_DECISION_COOLDOWN_TICKS = 20;
const DEFAULT_AUTOPILOT_BACKOFF_TICKS = 120;
const DEFAULT_REFLEX_BACKOFF_TICKS = 20;
const DEFAULT_DECISION_PENDING_TIMEOUT = 200;

const HOSTILE_SCAN_RADIUS = 16;
const PLAYER_SCAN_RADIUS = 24;
const DROP_SCAN_RADIUS = 14;
const MAX_TRACKED_DROPS = 16;

// 19 offsets around bot (strictly <= 24 block checks per sensor refresh)
const LAVA_CHECK_OFFSETS = Object.freeze([
  { dx: 0, dy: 0, dz: 0 },
  { dx: 0, dy: -1, dz: 0 },
  { dx: 0, dy: 1, dz: 0 },
  { dx: 1, dy: 0, dz: 0 },
  { dx: -1, dy: 0, dz: 0 },
  { dx: 0, dy: 0, dz: 1 },
  { dx: 0, dy: 0, dz: -1 },
  { dx: 1, dy: 0, dz: 1 },
  { dx: 1, dy: 0, dz: -1 },
  { dx: -1, dy: 0, dz: 1 },
  { dx: -1, dy: 0, dz: -1 },
  { dx: 1, dy: -1, dz: 0 },
  { dx: -1, dy: -1, dz: 0 },
  { dx: 0, dy: -1, dz: 1 },
  { dx: 0, dy: -1, dz: -1 },
  { dx: 2, dy: 0, dz: 0 },
  { dx: -2, dy: 0, dz: 0 },
  { dx: 0, dy: 0, dz: 2 },
  { dx: 0, dy: 0, dz: -2 }
]);

const HOSTILE_FALLBACK_TYPES = new Set([
  "minecraft:zombie",
  "minecraft:zombie_villager",
  "minecraft:zombie_villager_v2",
  "minecraft:husk",
  "minecraft:drowned",
  "minecraft:skeleton",
  "minecraft:stray",
  "minecraft:bogged",
  "minecraft:wither_skeleton",
  "minecraft:creeper",
  "minecraft:spider",
  "minecraft:cave_spider",
  "minecraft:witch",
  "minecraft:pillager",
  "minecraft:vindicator",
  "minecraft:evocation_illager",
  "minecraft:ravager",
  "minecraft:vex",
  "minecraft:phantom",
  "minecraft:slime",
  "minecraft:magma_cube",
  "minecraft:blaze",
  "minecraft:ghast",
  "minecraft:piglin_brute",
  "minecraft:hoglin",
  "minecraft:zoglin",
  "minecraft:endermite",
  "minecraft:silverfish",
  "minecraft:breeze",
  "minecraft:warden"
]);

function getCurrentTick(fallback = 0) {
  try {
    if (typeof system?.currentTick === "number") return system.currentTick;
  } catch {}
  return fallback;
}

function isLavaBlock(block) {
  const id = block?.typeId ?? "";
  return id === "minecraft:lava" || id === "minecraft:flowing_lava";
}

function isWaterBlock(block) {
  const id = block?.typeId ?? "";
  return id === "minecraft:water" || id === "minecraft:flowing_water";
}

function detectWater(bot, dimension, botPos) {
  try {
    if (typeof bot.isInWater === "boolean") return bot.isInWater;
  } catch {}
  const feet = getBlockSafe(dimension, botPos);
  return isWaterBlock(feet);
}

function detectFire(bot) {
  try {
    return Boolean(bot.getComponent?.("minecraft:onfire"));
  } catch {
    return false;
  }
}

function detectNearLava(dimension, botPos) {
  const origin = floorPos(botPos);
  for (const off of LAVA_CHECK_OFFSETS) {
    const block = getBlockSafe(dimension, {
      x: origin.x + off.dx,
      y: origin.y + off.dy,
      z: origin.z + off.dz
    });
    if (isLavaBlock(block)) return true;
  }
  return false;
}

function findNearestHostile(bot, dimension, botPos) {
  let entities = null;
  let usedFamilyQuery = false;

  try {
    entities = dimension?.getEntities?.({
      location: botPos,
      maxDistance: HOSTILE_SCAN_RADIUS,
      families: ["monster"]
    });
    if (entities) usedFamilyQuery = true;
  } catch {}

  if (!usedFamilyQuery) {
    try {
      entities = dimension?.getEntities?.({
        location: botPos,
        maxDistance: HOSTILE_SCAN_RADIUS
      });
    } catch {
      return null;
    }
  }

  if (!entities || entities.length === 0) return null;

  let nearest = null;
  let nearestDist = Infinity;

  for (const entity of entities) {
    if (!isEntityAlive(entity)) continue;
    if (entity.id && bot.id && entity.id === bot.id) continue;
    if (!usedFamilyQuery && !HOSTILE_FALLBACK_TYPES.has(entity.typeId)) continue;

    try {
      const d = dist(botPos, entity.location);
      if (d <= HOSTILE_SCAN_RADIUS && d < nearestDist) {
        nearest = entity;
        nearestDist = d;
      }
    } catch {}
  }

  return nearest;
}

function findNearestPlayer(bot, dimension, botPos, excludeEntityIds) {
  let players = null;
  try {
    players = world.getAllPlayers();
  } catch {
    return null;
  }
  if (!players || players.length === 0) return null;

  const dimId = dimension?.id;
  let nearest = null;
  let nearestDist = Infinity;

  for (const player of players) {
    if (!isEntityValid(player)) continue;
    if (player.id && bot.id && player.id === bot.id) continue;
    if (excludeEntityIds && player.id && excludeEntityIds.has(player.id)) continue;

    try {
      if (dimId && player.dimension?.id && player.dimension.id !== dimId) continue;
      const d = dist(botPos, player.location);
      if (d <= PLAYER_SCAN_RADIUS && d < nearestDist) {
        nearest = player;
        nearestDist = d;
      }
    } catch {}
  }

  return nearest;
}

function findNearbyDrops(dimension, botPos) {
  let items;
  try {
    items = dimension?.getEntities?.({
      location: botPos,
      maxDistance: DROP_SCAN_RADIUS,
      type: "minecraft:item"
    });
  } catch {
    return [];
  }

  if (!items || items.length === 0) return [];

  const valid = [];
  for (const item of items) {
    if (!isEntityValid(item)) continue;
    try {
      valid.push({ item, d: dist(botPos, item.location) });
    } catch {}
  }

  valid.sort((a, b) => a.d - b.d);
  return valid.slice(0, MAX_TRACKED_DROPS).map((entry) => entry.item);
}

/**
 * Refreshes ctx.sensors in place with safe world/entity reads.
 */
export function refreshSensors(ctx, { excludeEntityIds = null } = {}) {
  if (!ctx) return null;
  if (!ctx.sensors) ctx.sensors = createEmptySensors();

  const sensors = ctx.sensors;
  const bot = ctx.bot;
  const tick = typeof ctx.tick === "number" ? ctx.tick : getCurrentTick();

  if (!isEntityValid(bot)) {
    sensors.updatedTick = tick;
    return sensors;
  }

  const dimension = ctx.dimension ?? bot.dimension;
  let botPos;
  try {
    botPos = bot.location;
  } catch {
    sensors.updatedTick = tick;
    return sensors;
  }

  const prevHp = sensors.hp;
  const health = getHealth(bot);
  sensors.hp = health.current;
  sensors.maxHp = health.max;

  const hunger = getHunger(bot);
  sensors.hunger = hunger.current;
  sensors.maxHunger = hunger.max;

  if (sensors.updatedTick > 0 && health.current < prevHp) {
    sensors.lastDamagedTick = tick;
  }

  sensors.isInWater = detectWater(bot, dimension, botPos);
  sensors.isOnFire = detectFire(bot);
  sensors.nearLava = detectNearLava(dimension, botPos);
  sensors.nearestHostile = findNearestHostile(bot, dimension, botPos);
  sensors.nearestPlayer = findNearestPlayer(bot, dimension, botPos, excludeEntityIds);
  sensors.nearbyDrops = findNearbyDrops(dimension, botPos);

  const { counts, emptySlots } = getInventoryCounts(bot);
  sensors.inventoryCounts = counts;
  sensors.emptySlots = emptySlots;

  if (sensors.lastAttacker && !isEntityAlive(sensors.lastAttacker)) {
    sensors.lastAttacker = null;
  }

  sensors.updatedTick = tick;
  return sensors;
}

/**
 * Caps expensive world scans across all active NPCs to maxNpcsPerTick (default 2)
 * using fair round-robin rotation with zero wasted slots under low contention.
 */
export class TickBudgetManager {
  constructor(options = {}) {
    const opts =
      typeof options === "number" ? { maxNpcsPerTick: options } : (options ?? {});
    this._maxNpcsPerTick = Math.max(
      1,
      Math.floor(opts.maxNpcsPerTick ?? DEFAULT_MAX_NPCS_PER_TICK)
    );
    this._maxScanCostPerNpc = Math.max(
      1,
      Math.floor(opts.maxScanCostPerNpc ?? DEFAULT_MAX_SCAN_COST_PER_NPC)
    );

    this._order = [];
    this._cursor = 0;
    this._pending = new Set();
    this._granted = new Set();
    this._usage = new Map();
    this._currentTick = -1;
  }

  register(npcId) {
    if (!npcId || this._order.includes(npcId)) return;
    this._order.push(npcId);
  }

  unregister(npcId) {
    const idx = this._order.indexOf(npcId);
    if (idx !== -1) {
      this._order.splice(idx, 1);
      if (this._order.length === 0) {
        this._cursor = 0;
      } else if (idx < this._cursor) {
        this._cursor = Math.max(0, this._cursor - 1);
      } else if (this._cursor >= this._order.length) {
        this._cursor = 0;
      }
    }
    this._pending.delete(npcId);
    this._granted.delete(npcId);
    this._usage.delete(npcId);
  }

  beginTick(tick = getCurrentTick(), activeNpcIds = null) {
    if (Array.isArray(activeNpcIds)) {
      const activeSet = new Set(activeNpcIds);
      for (const id of activeNpcIds) {
        this.register(id);
      }
      for (let i = this._order.length - 1; i >= 0; i--) {
        if (!activeSet.has(this._order[i])) {
          this.unregister(this._order[i]);
        }
      }
    }

    if (tick === this._currentTick) return;

    this._currentTick = tick;
    this._granted.clear();
    this._usage.clear();

    if (this._order.length === 0 || this._pending.size === 0) return;

    // Grant up to maxNpcsPerTick waiting NPCs starting from round-robin cursor
    const total = this._order.length;
    let visited = 0;
    let idx = this._cursor % total;

    while (visited < total && this._granted.size < this._maxNpcsPerTick) {
      const id = this._order[idx];
      if (this._pending.has(id)) {
        this._pending.delete(id);
        this._granted.add(id);
        this._cursor = (idx + 1) % total;
      }
      idx = (idx + 1) % total;
      visited++;
    }
  }

  _ensureTick(tick) {
    const t = typeof tick === "number" ? tick : getCurrentTick();
    if (t !== this._currentTick) {
      this.beginTick(t);
    }
  }

  canScan(npcId, tick = null) {
    if (!npcId) return false;
    this._ensureTick(tick);
    this.register(npcId);

    if (this._granted.has(npcId)) {
      return (this._usage.get(npcId) ?? 0) < this._maxScanCostPerNpc;
    }

    if (this._granted.size < this._maxNpcsPerTick) {
      this._pending.delete(npcId);
      this._granted.add(npcId);
      const idx = this._order.indexOf(npcId);
      if (idx !== -1 && this._order.length > 0) {
        this._cursor = (idx + 1) % this._order.length;
      }
      return true;
    }

    this._pending.add(npcId);
    return false;
  }

  consumeScan(npcId, cost = 1, tick = null) {
    if (!npcId) return;
    this._ensureTick(tick);
    this.register(npcId);

    const delta = Math.max(0, Number(cost) || 1);
    this._usage.set(npcId, (this._usage.get(npcId) ?? 0) + delta);

    if (!this._granted.has(npcId) && this._granted.size < this._maxNpcsPerTick) {
      this._pending.delete(npcId);
      this._granted.add(npcId);
      const idx = this._order.indexOf(npcId);
      if (idx !== -1 && this._order.length > 0) {
        this._cursor = (idx + 1) % this._order.length;
      }
    }
  }

  createBudgetFor(npcId, getTick = null) {
    return {
      canScan: () => this.canScan(npcId, getTick?.()),
      consumeScan: (cost = 1) => this.consumeScan(npcId, cost, getTick?.())
    };
  }

  getStats() {
    return {
      tick: this._currentTick,
      maxNpcsPerTick: this._maxNpcsPerTick,
      grantedCount: this._granted.size,
      grantedIds: Array.from(this._granted),
      pendingCount: this._pending.size
    };
  }
}

/**
 * Runtime scheduler that executes reflexes and skills for active NPCs.
 * Skills and reflexes are injected at init (never hardcoded).
 */
export class SkillRunner {
  constructor({
    skills = [],
    reflexes = [],
    budgetManager = null,
    sensorRefreshInterval = DEFAULT_SENSOR_REFRESH_TICKS,
    decisionCooldownTicks = DEFAULT_DECISION_COOLDOWN_TICKS,
    autopilotFailureBackoffTicks = DEFAULT_AUTOPILOT_BACKOFF_TICKS,
    reflexFailureBackoffTicks = DEFAULT_REFLEX_BACKOFF_TICKS,
    decisionPendingTimeoutTicks = DEFAULT_DECISION_PENDING_TIMEOUT,
    autopilot = evaluateAutopilot,
    onSkillFinished = null,
    onNeedDecision = null
  } = {}) {
    this.budgetManager = budgetManager ?? new TickBudgetManager();
    this._sensorRefreshInterval = Math.max(1, Math.floor(sensorRefreshInterval));
    this._decisionCooldownTicks = Math.max(1, Math.floor(decisionCooldownTicks));
    this._autopilotBackoffTicks = Math.max(0, Math.floor(autopilotFailureBackoffTicks));
    this._reflexBackoffTicks = Math.max(0, Math.floor(reflexFailureBackoffTicks));
    this._decisionPendingTimeout = Math.max(1, Math.floor(decisionPendingTimeoutTicks));
    this._autopilot = typeof autopilot === "function" ? autopilot : null;
    this._onSkillFinished = typeof onSkillFinished === "function" ? onSkillFinished : null;
    this._onNeedDecision = typeof onNeedDecision === "function" ? onNeedDecision : null;

    this._skills = new Map();
    this._reflexes = new Map();
    this._reflexesSorted = [];
    this._passiveReflexes = new Map();
    this._passiveReflexesSorted = [];
    this._npcStates = new Map();
    this._botEntityIds = new Set();
    this._nextSensorOffset = 0;

    for (const def of reflexes) {
      this.register(def, true);
    }
    for (const def of skills) {
      this.register(def);
    }
  }

  register(def, forceReflex = false) {
    if (!def?.id || typeof def.tick !== "function") {
      throw new Error(`Cannot register invalid skill: ${def?.id ?? "unnamed"}`);
    }

    if (forceReflex || def.isReflex) {
      if (def.passive) {
        if (this._reflexes.delete(def.id)) {
          this._reflexesSorted = Array.from(this._reflexes.values()).sort(
            (a, b) => (b.priority ?? 0) - (a.priority ?? 0)
          );
        }
        this._passiveReflexes.set(def.id, def);
        this._passiveReflexesSorted = Array.from(this._passiveReflexes.values()).sort(
          (a, b) => (b.priority ?? 0) - (a.priority ?? 0)
        );
      } else {
        if (this._passiveReflexes.delete(def.id)) {
          this._passiveReflexesSorted = Array.from(this._passiveReflexes.values()).sort(
            (a, b) => (b.priority ?? 0) - (a.priority ?? 0)
          );
        }
        this._reflexes.set(def.id, def);
        this._reflexesSorted = Array.from(this._reflexes.values()).sort(
          (a, b) => (b.priority ?? 0) - (a.priority ?? 0)
        );
      }
    } else {
      this._skills.set(def.id, def);
    }
  }

  registerSkill(def) {
    this.register(def, false);
  }

  registerReflex(def) {
    this.register(def, true);
  }

  getSkill(skillId) {
    return (
      this._skills.get(skillId) ??
      this._reflexes.get(skillId) ??
      this._passiveReflexes.get(skillId) ??
      null
    );
  }

  hasSkill(skillId) {
    return (
      this._skills.has(skillId) ||
      this._reflexes.has(skillId) ||
      this._passiveReflexes.has(skillId)
    );
  }

  listSkills() {
    return Array.from(this._skills.values());
  }

  listReflexes() {
    return this._reflexesSorted.slice();
  }

  listPassiveReflexes() {
    return this._passiveReflexesSorted.slice();
  }

  _getOrCreateState(npcId) {
    let state = this._npcStates.get(npcId);
    if (!state) {
      const sensorOffset = this._nextSensorOffset % this._sensorRefreshInterval;
      this._nextSensorOffset += 1;
      state = {
        activeSkill: null,
        activeArgs: {},
        activeSource: null,
        suspendedSkill: null,
        suspendedArgs: {},
        suspendedSource: null,
        suspendedSkillState: null,
        sensorsInitialized: false,
        sensorOffset,
        lastDecisionTick: -9999,
        decisionPending: false,
        decisionPendingSince: -9999,
        autopilotBackoff: new Map(),
        reflexBackoff: new Map(),
        botEntityId: null,
        lastCtx: null
      };
      this._npcStates.set(npcId, state);
      this.budgetManager.register(npcId);
    }
    return state;
  }

  _clearSuspended(state) {
    if (!state) return;
    state.suspendedSkill = null;
    state.suspendedArgs = {};
    state.suspendedSource = null;
    state.suspendedSkillState = null;
  }

  registerNpc(ctx) {
    if (!ctx?.id) return;
    const state = this._getOrCreateState(ctx.id);
    state.lastCtx = ctx;
    if (ctx.bot?.id) {
      state.botEntityId = ctx.bot.id;
      this._botEntityIds.add(ctx.bot.id);
    }
    if (!ctx.sensors) ctx.sensors = createEmptySensors();
    if (!ctx.memory) ctx.memory = {};
    if (!ctx.skillState) ctx.skillState = {};
    if (!ctx.budget) {
      ctx.budget = this.budgetManager.createBudgetFor(ctx.id, () => ctx.tick);
    }
  }

  unregisterNpc(npcId, ctx = null) {
    const state = this._npcStates.get(npcId);
    if (state) {
      const targetCtx = ctx ?? state.lastCtx;
      this._clearSuspended(state);
      if (state.activeSkill && targetCtx) {
        this._stopActive(targetCtx, state);
      }
      if (state.botEntityId) {
        this._botEntityIds.delete(state.botEntityId);
      }
      this._npcStates.delete(npcId);
    }
    this.budgetManager.unregister(npcId);
  }

  recordDamage(npcIdOrCtx, attacker = null, tick = getCurrentTick()) {
    const ctx =
      typeof npcIdOrCtx === "string"
        ? (this._npcStates.get(npcIdOrCtx)?.lastCtx ?? null)
        : npcIdOrCtx;
    if (!ctx) return;
    if (!ctx.sensors) ctx.sensors = createEmptySensors();
    if (isEntityValid(ctx.bot)) {
      const health = getHealth(ctx.bot);
      ctx.sensors.hp = health.current;
      ctx.sensors.maxHp = health.max;
    }
    ctx.sensors.lastDamagedTick = tick;
    if (attacker && attacker.id !== ctx.bot?.id) {
      ctx.sensors.lastAttacker = attacker;
    }
  }

  setDecisionPending(npcId, pending = true, tick = getCurrentTick()) {
    const state = this._getOrCreateState(npcId);
    state.decisionPending = Boolean(pending);
    state.decisionPendingSince = pending ? tick : -9999;
  }

  getActiveSkill(npcId) {
    return this._npcStates.get(npcId)?.activeSkill ?? null;
  }

  getSuspendedSkill(npcId) {
    return this._npcStates.get(npcId)?.suspendedSkill ?? null;
  }

  isIdle(npcId) {
    return !this.getActiveSkill(npcId);
  }

  _stopActive(ctx, state) {
    const prev = state.activeSkill;
    const prevArgs = state.activeArgs;
    if (!prev) return;

    try {
      prev.stop?.(ctx, prevArgs);
    } catch {}

    state.activeSkill = null;
    state.activeArgs = {};
    state.activeSource = null;
    ctx.activeSkill = null;
    ctx.args = {};
    ctx.skillState = {};
  }

  _activateSkill(ctx, state, skill, args = {}, source = "external") {
    if (state.activeSkill) {
      this._stopActive(ctx, state);
    }

    const normalizedArgs = args && typeof args === "object" ? args : {};
    ctx.skillState = {};
    ctx.args = normalizedArgs;
    ctx.activeSkill = skill;

    state.activeSkill = skill;
    state.activeArgs = normalizedArgs;
    state.activeSource = source;
    state.decisionPending = false;

    try {
      skill.start?.(ctx, normalizedArgs);
      return true;
    } catch {
      this._stopActive(ctx, state);
      return false;
    }
  }

  _resumeSuspendedSkill(
    ctx,
    state,
    suspendedSkill,
    suspendedArgs = {},
    suspendedSource = "resumed",
    savedSkillState = null
  ) {
    if (state.activeSkill) {
      this._stopActive(ctx, state);
    }

    const normalizedArgs =
      suspendedArgs && typeof suspendedArgs === "object" ? suspendedArgs : {};
    const hasSavedState = Boolean(
      savedSkillState &&
        typeof savedSkillState === "object" &&
        Object.keys(savedSkillState).length > 0
    );

    ctx.skillState =
      savedSkillState && typeof savedSkillState === "object" ? savedSkillState : {};

    if (hasSavedState) {
      if (Object.prototype.hasOwnProperty.call(ctx.skillState, "lastNavTick")) {
        ctx.skillState.lastNavTick = -999;
      }
      if (Object.prototype.hasOwnProperty.call(ctx.skillState, "lastProgressTick")) {
        ctx.skillState.lastProgressTick = ctx.tick;
      }
      if (Object.prototype.hasOwnProperty.call(ctx.skillState, "navStartTick")) {
        ctx.skillState.navStartTick = ctx.tick;
      }
      if (Object.prototype.hasOwnProperty.call(ctx.skillState, "breakingPos")) {
        ctx.skillState.breakingPos = null;
      }
      if (Object.prototype.hasOwnProperty.call(ctx.skillState, "breakStartTick")) {
        ctx.skillState.breakStartTick = ctx.tick;
      }
    }

    ctx.args = normalizedArgs;
    ctx.activeSkill = suspendedSkill;

    state.activeSkill = suspendedSkill;
    state.activeArgs = normalizedArgs;
    state.activeSource = suspendedSource ?? "resumed";
    state.decisionPending = false;

    try {
      if (hasSavedState) {
        if (typeof suspendedSkill.resume === "function") {
          suspendedSkill.resume(ctx, normalizedArgs);
        }
      } else {
        suspendedSkill.start?.(ctx, normalizedArgs);
      }
      return true;
    } catch {
      this._stopActive(ctx, state);
      return false;
    }
  }

  startSkill(ctx, skillId, args = {}, options = {}) {
    if (!ctx?.id) return { started: false, reason: "invalid_ctx" };
    const skill = this.getSkill(skillId);
    if (!skill) return { started: false, reason: "unknown_skill" };

    this.registerNpc(ctx);
    const state = this._getOrCreateState(ctx.id);
    const active = state.activeSkill;
    const force = Boolean(options.force);
    const respectCritical = Boolean(options.respectCriticalReflex);

    if (
      active &&
      (active.isReflex || this._reflexes.has(active.id)) &&
      (active.priority ?? 0) >= SkillPriority.REFLEX_CRITICAL
    ) {
      if (!force || respectCritical) {
        return { started: false, reason: "critical_reflex_active" };
      }
    }

    if (active && !force) {
      if (!active.interruptible && (skill.priority ?? 0) < SkillPriority.REFLEX_CRITICAL) {
        return { started: false, reason: "active_skill_uninterruptible" };
      }
    }

    if (!options.skipCanRun) {
      let runnable = false;
      try {
        ctx.args = args ?? {};
        runnable = Boolean(skill.canRun?.(ctx, args ?? {}));
      } catch {
        runnable = false;
      }
      if (!runnable) {
        ctx.args = state.activeArgs ?? {};
        return { started: false, reason: "cannot_run" };
      }
    }

    const isReflexSkill = Boolean(
      skill.isReflex ||
        this._reflexes.has(skill.id) ||
        this._passiveReflexes.has(skill.id)
    );
    if (!isReflexSkill) {
      this._clearSuspended(state);
    }

    const ok = this._activateSkill(
      ctx,
      state,
      skill,
      args ?? {},
      options.source ?? "external"
    );
    return ok ? { started: true, skillId: skill.id } : { started: false, reason: "start_failed" };
  }

  stopSkill(ctx) {
    if (!ctx?.id) return;
    const state = this._npcStates.get(ctx.id);
    if (!state) return;
    this._clearSuspended(state);
    this._stopActive(ctx, state);
  }

  refreshSensors(ctx, force = false) {
    if (!ctx?.id) return null;
    const state = this._getOrCreateState(ctx.id);
    const tick = typeof ctx.tick === "number" ? ctx.tick : getCurrentTick();

    let shouldRefresh = force || !state.sensorsInitialized || !ctx.sensors;
    if (!shouldRefresh) {
      const elapsed = tick - ctx.sensors.updatedTick;
      const interval = this._sensorRefreshInterval;
      const offset = state.sensorOffset ?? 0;
      shouldRefresh =
        elapsed >= interval &&
        ((tick + offset) % interval === 0 || elapsed >= interval + offset);
    }

    if (shouldRefresh) {
      refreshSensors(ctx, { excludeEntityIds: this._botEntityIds });
      state.sensorsInitialized = true;
    }

    return ctx.sensors;
  }

  _isReflexBlocked(state, reflexId, tick) {
    const until = state.reflexBackoff.get(reflexId);
    if (until === undefined) return false;
    if (tick >= until) {
      state.reflexBackoff.delete(reflexId);
      return false;
    }
    return true;
  }

  _runPassiveReflexes(ctx, state) {
    if (this._passiveReflexesSorted.length === 0) return;

    for (const passive of this._passiveReflexesSorted) {
      if (this._isReflexBlocked(state, passive.id, ctx.tick)) {
        continue;
      }

      const prevSkillState = ctx.skillState;
      const prevArgs = ctx.args;
      try {
        let shouldRun = false;
        try {
          shouldRun = Boolean(passive.canRun?.(ctx, {}));
        } catch {
          shouldRun = false;
        }
        if (!shouldRun) continue;

        ctx.skillState = {};
        ctx.args = {};

        let result = null;
        try {
          passive.start?.(ctx, {});
          result = passive.tick(ctx, {});
        } catch {
          result = SkillResult.failed("skill_exception");
        }

        if (
          result &&
          result.status === SkillStatus.FAILED &&
          this._reflexBackoffTicks > 0
        ) {
          state.reflexBackoff.set(passive.id, ctx.tick + this._reflexBackoffTicks);
        }
      } finally {
        ctx.skillState = prevSkillState;
        ctx.args = prevArgs;
      }
    }
  }

  _canReflexPreempt(active, reflex) {
    if (!active) return true;
    const reflexPriority = reflex.priority ?? SkillPriority.REFLEX_NORMAL;
    const activePriority = active.priority ?? SkillPriority.SURVIVAL;
    const isCritical = reflexPriority >= SkillPriority.REFLEX_CRITICAL;

    if (active.isReflex) {
      return reflexPriority > activePriority && (active.interruptible || isCritical);
    }

    return Boolean(active.interruptible || isCritical);
  }

  _checkReflexes(ctx, state) {
    for (const reflex of this._reflexesSorted) {
      const active = state.activeSkill;
      if (active && active.id === reflex.id) {
        // Active reflex already running; lower-priority reflexes cannot preempt it
        return false;
      }
      if (!this._canReflexPreempt(active, reflex)) {
        continue;
      }
      if (this._isReflexBlocked(state, reflex.id, ctx.tick)) {
        continue;
      }

      let shouldRun = false;
      try {
        shouldRun = Boolean(reflex.canRun?.(ctx, {}));
      } catch {
        shouldRun = false;
      }

      if (shouldRun) {
        const isPreemptingNonReflex = Boolean(
          active && !active.isReflex && (reflex.isReflex || this._reflexes.has(reflex.id))
        );
        if (
          reflex.id === "emergencyFlee" &&
          ((isPreemptingNonReflex && active.category === "combat") ||
            state.suspendedSkill?.category === "combat")
        ) {
          this._clearSuspended(state);
        } else if (isPreemptingNonReflex) {
          state.suspendedSkill = active;
          state.suspendedArgs = state.activeArgs ?? {};
          state.suspendedSource = state.activeSource ?? null;
          state.suspendedSkillState = ctx.skillState ?? {};
        }
        return this._activateSkill(ctx, state, reflex, {}, "reflex");
      }
    }

    return false;
  }

  _isAutopilotBlocked(state, skillId, tick) {
    const until = state.autopilotBackoff.get(skillId);
    if (until === undefined) return false;
    if (tick >= until) {
      state.autopilotBackoff.delete(skillId);
      return false;
    }
    return true;
  }

  _tryAutopilot(ctx, state, trigger) {
    if (!this._autopilot) return false;

    const tick = ctx.tick;
    const rejected = new Set();

    // Allow falling through to lower-priority autopilot rules if a rule cannot run
    for (let attempt = 0; attempt < 5; attempt++) {
      let proposal = null;
      try {
        proposal = this._autopilot(ctx, {
          isIdle: !state.activeSkill,
          trigger,
          blockedSkills: (id) =>
            rejected.has(id) ||
            !this.hasSkill(id) ||
            this._isAutopilotBlocked(state, id, tick)
        });
      } catch {
        return false;
      }

      if (!proposal || typeof proposal.skillId !== "string") return false;
      if (rejected.has(proposal.skillId)) return false;

      const res = this.startSkill(ctx, proposal.skillId, proposal.args ?? {}, {
        source: "autopilot"
      });
      if (res.started) return true;

      rejected.add(proposal.skillId);
    }

    return false;
  }

  _requestDecision(ctx, state, trigger, immediate = false) {
    const tick = ctx.tick;

    if (state.decisionPending) {
      if (tick - state.decisionPendingSince < this._decisionPendingTimeout) {
        return;
      }
      state.decisionPending = false;
    }

    if (!immediate && tick - state.lastDecisionTick < this._decisionCooldownTicks) {
      return;
    }

    // Check 0-token local autopilot before waking AI Stage 1
    if (this._tryAutopilot(ctx, state, trigger)) {
      return;
    }

    state.lastDecisionTick = tick;
    if (!this._onNeedDecision) return;

    let decision = null;
    try {
      decision = this._onNeedDecision(ctx, trigger);
    } catch {
      return;
    }

    // Support synchronous decision return ({ skillId, args }) in addition to async assign
    if (decision && typeof decision.skillId === "string" && !state.activeSkill) {
      this.startSkill(ctx, decision.skillId, decision.args ?? {}, { source: "decision" });
    }
  }

  tick(ctx) {
    if (!ctx?.id) return null;

    if (typeof ctx.tick !== "number") {
      ctx.tick = getCurrentTick();
    }
    if (!ctx.dimension && ctx.bot?.dimension) {
      ctx.dimension = ctx.bot.dimension;
    }

    this.registerNpc(ctx);
    const state = this._getOrCreateState(ctx.id);

    if (!isEntityValid(ctx.bot)) {
      this._clearSuspended(state);
      if (state.activeSkill) this._stopActive(ctx, state);
      return SkillResult.failed("bot_invalid");
    }

    // 1. Refresh sensors (staggered every 10 ticks)
    this.refreshSensors(ctx, false);

    // 1b. Run passive non-preempting reflexes (e.g. autoEquip)
    this._runPassiveReflexes(ctx, state);

    // 2. Check reflexes highest-priority-first (may preempt active skill)
    this._checkReflexes(ctx, state);

    // 3. Tick active skill if any
    if (state.activeSkill) {
      const active = state.activeSkill;
      const activeArgs = state.activeArgs;
      ctx.activeSkill = active;
      ctx.args = activeArgs;

      let result;
      try {
        result = active.tick(ctx, activeArgs);
      } catch {
        result = SkillResult.failed("skill_exception");
      }

      if (!result || result.status === SkillStatus.RUNNING) {
        return result ?? SkillResult.running();
      }

      const finishedResult = {
        ...result,
        skillId: active.id,
        isReflex: Boolean(active.isReflex || this._reflexes.has(active.id))
      };

      this._stopActive(ctx, state);

      if (finishedResult.status === SkillStatus.FAILED) {
        if (finishedResult.isReflex) {
          if (this._reflexBackoffTicks > 0) {
            state.reflexBackoff.set(
              finishedResult.skillId,
              ctx.tick + this._reflexBackoffTicks
            );
          }
        } else if (this._autopilotBackoffTicks > 0) {
          state.autopilotBackoff.set(
            finishedResult.skillId,
            ctx.tick + this._autopilotBackoffTicks
          );
        }
      }

      if (this._onSkillFinished) {
        try {
          this._onSkillFinished(ctx, finishedResult);
        } catch {}
      }

      // Resume suspended non-reflex skill after reflex finishes before requesting a new decision
      if (finishedResult.isReflex && !state.activeSkill && state.suspendedSkill) {
        const suspendedSkill = state.suspendedSkill;
        const suspendedArgs = state.suspendedArgs ?? {};
        const suspendedSource = state.suspendedSource ?? "resumed";
        const savedSkillState = state.suspendedSkillState;
        this._clearSuspended(state);

        let runnable = true;
        if (typeof suspendedSkill.canRun === "function") {
          const prevSkillState = ctx.skillState;
          try {
            ctx.args = suspendedArgs;
            ctx.skillState = savedSkillState ?? {};
            runnable = Boolean(suspendedSkill.canRun(ctx, suspendedArgs));
          } catch {
            runnable = false;
          } finally {
            ctx.args = state.activeArgs ?? {};
            ctx.skillState = prevSkillState;
          }
        }

        if (runnable) {
          this._resumeSuspendedSkill(
            ctx,
            state,
            suspendedSkill,
            suspendedArgs,
            suspendedSource,
            savedSkillState
          );
        }
      }

      // If onSkillFinished/resume did not start a skill, check autopilot / escalate
      if (!state.activeSkill) {
        const reason = finishedResult.isReflex
          ? "reflex_finished"
          : finishedResult.status === SkillStatus.FAILED
            ? "skill_failed"
            : "skill_finished";
        this._requestDecision(
          ctx,
          state,
          {
            reason,
            skillId: finishedResult.skillId,
            result: finishedResult,
            tick: ctx.tick
          },
          true
        );
      }

      return finishedResult;
    }

    // 4. Idle NPC -> check local autopilot, else escalate to AI decision callback
    this._requestDecision(ctx, state, { reason: "idle", tick: ctx.tick }, false);
    return null;
  }

  tickAll(contexts, tick = null) {
    if (!Array.isArray(contexts) || contexts.length === 0) return;
    const currentTick = typeof tick === "number" ? tick : getCurrentTick();
    const activeIds = contexts.filter((c) => c?.id).map((c) => c.id);
    this.budgetManager.beginTick(currentTick, activeIds);

    for (const ctx of contexts) {
      if (!ctx?.id) continue;
      ctx.tick = currentTick;
      try {
        this.tick(ctx);
      } catch {}
    }
  }
}

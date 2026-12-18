export const SkillStatus = Object.freeze({
  RUNNING: "RUNNING",
  SUCCESS: "SUCCESS",
  FAILED: "FAILED"
});

export const SkillPriority = Object.freeze({
  REFLEX_CRITICAL: 100, // lava, drowning, low-HP flee
  REFLEX_HIGH: 80,      // auto-eat, self-defense
  REFLEX_NORMAL: 60,    // auto-equip, unstuck
  COMBAT: 50,
  COMMAND: 40,          // direct player order
  SURVIVAL: 30,         // gathering, crafting, home
  SOCIAL: 20,
  IDLE: 10
});

export const SkillResult = Object.freeze({
  running: () => ({ status: SkillStatus.RUNNING }),
  success: (summary = "") => ({ status: SkillStatus.SUCCESS, summary }),
  failed: (reason = "unknown") => ({ status: SkillStatus.FAILED, reason })
});

/**
 * Validates and freezes a skill or reflex definition.
 * Every skill file must export `defineSkill({ ... })` as default.
 *
 * Expected ctx shape passed to all hooks:
 * {
 *   id: string,               // unique NPC id
 *   name: string,
 *   bot: SimulatedPlayer,
 *   test: GameTest | null,    // used by primitives for relative coord translation
 *   dimension: Dimension,
 *   tick: number,             // system.currentTick
 *   isMoving: boolean,        // set true by movement primitives, false by stopMoving
 *   lastMoveCmdTick: number,  // tick of the latest movement command
 *   sensors: {                // SensorSnapshot, refreshed every 10-20 ticks
 *     hp, maxHp, hunger, maxHunger, isInWater, isOnFire, nearLava,
 *     nearestHostile, nearestPlayer, nearbyDrops, inventoryCounts,
 *     emptySlots, lastDamagedTick, lastAttacker, updatedTick
 *   },
 *   memory: NpcMemory,        // homePos, bedPos, chestPos, ownerName, teamId, recentChat[]
 *   skillState: object,       // scratchpad reset on skill start()
 *   budget: { canScan(): boolean, consumeScan(cost?: number): void },
 *   emitChat: (text: string) => void
 * }
 */
export function defineSkill(spec) {
  if (!spec?.id || typeof spec.tick !== "function") {
    throw new Error(`Invalid skill definition: ${spec?.id ?? "unnamed"}`);
  }

  return Object.freeze({
    id: spec.id,
    category: spec.category ?? "general",
    priority: spec.priority ?? SkillPriority.SURVIVAL,
    interruptible: spec.interruptible ?? true,
    isReflex: spec.isReflex ?? false,
    passive: Boolean(spec.passive ?? false),
    description: spec.description ?? "",
    canRun: spec.canRun ?? (() => true),
    start: spec.start ?? (() => {}),
    resume: typeof spec.resume === "function" ? spec.resume : null,
    tick: spec.tick,
    stop: spec.stop ?? (() => {})
  });
}

export function createEmptySensors() {
  return {
    hp: 20,
    maxHp: 20,
    hunger: 20,
    maxHunger: 20,
    isInWater: false,
    isOnFire: false,
    nearLava: false,
    nearestHostile: null,
    nearestPlayer: null,
    nearbyDrops: [],
    inventoryCounts: {},
    emptySlots: 36,
    lastDamagedTick: -999,
    lastAttacker: null,
    updatedTick: 0
  };
}

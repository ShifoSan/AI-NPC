# AI-NPC (Bedrock Dedicated Server)

Minecraft Bedrock Dedicated Server (BDS) behavior pack that spawns autonomous `SimulatedPlayer` NPCs. Local JavaScript handles survival reflexes, movement, gathering, combat, crafting, and zero-token autopilot at 20 TPS; a 2-stage Google AI brain (Decisions API + multi-model Gemma/Gemini router) handles high-level task selection, player chat, and multi-step planning.

Read `AGENTS.md` before modifying any file.

---

## Architecture & Tick Flow

```text
20-TPS Loop (scripts/main.js)
  └─ pauses completely when 0 real players are online
  └─ SkillRunner.tickAll() (scripts/core/scheduler.js)
       ├─ 1. Refresh ctx.sensors every 10 ticks (HP, hazards, hostiles, players, drops, inventory)
       ├─ 2. Check reflexes highest-priority-first (scripts/reflexes/*)
       │      └─ preempts active skill; suspends non-reflex skill and auto-resumes it when reflex finishes
       ├─ 3. Tick active skill (scripts/skills/*)
       │      └─ returns RUNNING | SUCCESS | FAILED(reason)
       └─ 4. When idle or skill finishes:
              ├─ Continue queued plan step (ctx.memory.planQueue) if present
              ├─ Try 0-token local autopilot (scripts/core/autopilot.js)
              └─ Escalate to AI Brain (only if a real player is within 96 blocks):
                   ├─ Stage 1: decisions.js -> gemini-decision-2 (fallback: gemini-decision-1)
                   │           scores next_skill, interrupt_current, should_chat, needs_heavy_plan
                   └─ Stage 2: llmRouter.js -> fast_chat (Gemma 4 26B)
                                            -> heavy_plan (Gemini 3.5/3.1 Flash Lite)
                                            -> look_ahead (Gemma 4 31B, async background)
                                            -> memory_summary (Gemini 3.1 Flash Lite)
```

Event hooks in `scripts/main.js`:
- `world.beforeEvents.chatSend`: intercepts `!npc` fallback commands and routes player chat within 24 blocks (or directly mentioning an NPC's name) to `runAiBrain`.
- `world.afterEvents.entityHurt`: calls `runner.recordDamage(...)` immediately so `selfDefense` and `emergencyFlee` react without waiting for the 10-tick sensor refresh.
- `world.afterEvents.entityDie`: cleans up dead NPCs and fires zero-token `ambientChatter` (`killer_taunt`, `death_reaction`).

---

## Complete File Reference

### Root

| File | Purpose |
|---|---|
| `manifest.json` | Behavior pack manifest (`1.0.1`). Pack UUID `c4f8a21b-7d9e-4b32-9a10-6e5f3d8c2a11`, script module UUID `9b2e74d0-3a61-4f88-8c45-1d7e9a3b5f22`, entry `scripts/main.js`. Declares Beta dependencies: `@minecraft/server` (`2.13.0-beta`), `@minecraft/server-gametest`, `@minecraft/server-net`, `@minecraft/server-admin` (`1.0.0-beta`). |
| `AGENTS.md` | Hard isolation and API rules for agents: zero cross-skill imports, `<= 24` block checks/tick, world-space coordinates via `primitives.js`, and AI endpoint/Gemma 4 config constraints. |
| `README.md` | Repository map and technical reference (this file). |

### Entry Point

| File | Purpose |
|---|---|
| `scripts/main.js` | Wires all 6 reflexes, 19 skills, `TickBudgetManager`, `SkillRunner`, `evaluateAutopilot`, and the 2-stage AI loop. Registers native `/npc` (`ainpc:npc`) custom command + `!npc` chat fallback. Spawns bots via standalone `gametest.spawnSimulatedPlayer` (auto-falling back to the `ainpc:harness` GameTest structure on older BDS builds). Resolves generic LLM target placeholders (`"me"`, `"player"`, etc.) to real player names and maintains per-NPC `planQueue` and chat summaries. |

### Core Engine (`scripts/core/`)

| File | Purpose & Key Exports |
|---|---|
| `scripts/core/contracts.js` | Frozen skill interface and constants: `SkillStatus` (`RUNNING`, `SUCCESS`, `FAILED`), `SkillPriority` (`REFLEX_CRITICAL=100` down to `IDLE=10`), `SkillResult`, `defineSkill(spec)`, and `createEmptySensors()`. |
| `scripts/core/primitives.js` | Shared world-space wrappers around `SimulatedPlayer` and inventory APIs. Exports: `clampSpeed`, `distSq`, `dist`, `floorPos`, `steerToward`, `moveDirectTo`, `navigateTo`, `navigateToEntity`, `stopMoving`, `lookAtPos`, `isEntityValid`, `lookAtEntity`, `breakBlockAt`, `stopBreaking`, `interactBlockAt`, `getBlockSafe`, `getContainer`, `getHealth`, `getInventoryCounts`, `selectItemMatching`, `equipBestTool`, `consumeItems`, `giveOrAddItem`, `equipArmorSlot`, `EquipmentSlot`. Handles GameTest relative-coord translation when `ctx.test` is set, clamps all speeds to `[0.05, 1.0]`, falls back `navigateTo` -> `moveDirectTo` -> `steerToward` with 1-block ledge jumping, and logs errors throttled per 100 ticks via `console.warn`. |
| `scripts/core/scheduler.js` | Exports `TickBudgetManager` (round-robin cap: max 2 NPCs scanning per tick, 24 scan cost/NPC), `refreshSensors`, and `SkillRunner`. Runs sensor refreshes every 10 ticks, evaluates reflexes by priority, saves/resumes a suspended non-reflex skill across reflex interruptions (`getSuspendedSkill`), backs off failed autopilot skills (120 ticks), and invokes `onSkillFinished` / `onNeedDecision`. |
| `scripts/core/autopilot.js` | Deterministic 0-token decision layer evaluated before waking Stage 1 AI. Exports `AUTOPILOT_DEFAULTS`, `isNightTime`, `countFoodItems`, `findMissingToolCraft`, and `evaluateAutopilot`. Rule order: (1) `<= 4` empty slots + `chestPos` -> `chestInteract("deposit")`, (2) night + within 32 blocks of `bedPos` -> `sleepInBed`, (3) missing pickaxe/axe/sword with raw materials -> `virtualCraft` (iron -> stone -> wooden, crafting planks/sticks first), (4) idle + `< 4` food items -> `huntAnimal`. Returns `null` to escalate to AI. |

### AI Brain (`scripts/ai/`)

| File | Purpose & Key Exports |
|---|---|
| `scripts/ai/stateSerializer.js` | Exports `serializeState(ctx, opts)`, `estimateTokens`, and `formatTimeOfDay`. Compresses NPC state (name, HP, hazards, time phase, active skill, failure reason, top inventory counts, nearby entities with distances, last 3 chat messages) into compact JSON strictly `<= 180` tokens via progressive trimming. |
| `scripts/ai/decisions.js` | Stage 1 triage via `POST https://generativelanguage.googleapis.com/v1beta/decisions`. Exports `evaluateDecisions`, `buildSkillCriteria`, `configureDecisionBucket`, `getDecisionBucketStatus`, `PRIMARY_DECISION_MODEL` (`gemini-decision-2`), `FALLBACK_DECISION_MODEL` (`gemini-decision-1`). Evaluates `next_skill` (`choice`) + `interrupt_current`, `should_chat`, `needs_heavy_plan` (`noul`) in one pass with tick-based token bucket, 5s timeout, 429/5xx failover, and clean `null` return on HTTP 400 safety blocks. |
| `scripts/ai/llmRouter.js` | Stage 2 `generateContent` failover queue and quota manager. Exports `enqueueJob`, `requestFastChat`, `requestLookAhead`, `requestHeavyPlan`, `requestMemorySummary`, `getRouterStats`, `clearQueue`, `FAILOVER_CHAINS`, `MODEL_QUOTAS`, `LANE_PRIORITY`. Enforces per-model RPM/TPM/RPD windows, cooldown spacing, `responseMimeType: "application/json"`, and `thinkingConfig: { thinkingLevel: "MINIMAL" }` on Gemma 4. Prioritizes `fast_chat` over background `look_ahead` and coalesces stale `look_ahead` jobs per NPC. |

### Survival Reflexes (`scripts/reflexes/`)

All reflexes export `defineSkill({ ..., isReflex: true })` and preempt normal skills by priority.

| File | ID & Priority | Trigger & Behavior |
|---|---|---|
| `scripts/reflexes/hazardAvoid.js` | `hazardAvoid` (`100`) | Escapes close/hissing creepers (`< 5` blocks), sprints away from nearby lava, or swims up and moves to nearest dry solid shore when in water. |
| `scripts/reflexes/emergencyFlee.js` | `emergencyFlee` (`100`) | Triggers at HP `<= 30%` with a hostile within 12 blocks; fans 7 angles to find a safe point 18 blocks away and sprints out. |
| `scripts/reflexes/autoEat.js` | `autoEat` (`80`) | Triggers at HP `< 70%` when safe vanilla food is in inventory; equips highest-value food and calls `useItemInSlot` (~34 ticks), falling back to always-edible items (golden apple / honey) if hunger is full. |
| `scripts/reflexes/selfDefense.js` | `selfDefense` (`80`) | Triggers if damaged within last 60 ticks and HP `> 35%`; equips best sword/axe and retaliates against `sensors.lastAttacker` within 16 blocks. |
| `scripts/reflexes/autoEquip.js` | `autoEquip` (`60`) | Checks inventory every 40 ticks; equips strictly higher-tier armor into Head/Chest/Legs/Feet and moves a `minecraft:shield` into empty offhand. |
| `scripts/reflexes/unstuckRecovery.js` | `unstuckRecovery` (`60`) | Tracks 40-tick movement window while a non-holding skill is moving; if displacement `< 0.4` blocks, breaks head-height leaf/dirt obstruction or jumps and strafes sideways. Skips holding modes (`idle`, `hold`) and stationary phases (`scan`, `trace`, `smelt`, `craft`, `sleeping`). |

### Skills (`scripts/skills/`)

Skills never import other skill files. Each exports `defineSkill({ ... })` as default.

#### Movement (`scripts/skills/movement/`)

| File | ID | Args | Behavior |
|---|---|---|---|
| `scripts/skills/movement/followEntity.js` | `followEntity` | `{ targetName? }` | Case-insensitive player/entity lookup (resolves placeholders to `ownerName` / `nearestPlayer`). Keeps 1.6–3.5 block band (settles at 2.5), uses `navigateToEntity` -> `navigateTo` -> `moveDirectTo`, stops cleanly on logoff or dimension change. |
| `scripts/skills/movement/moveTo.js` | `moveTo` | `{ pos, range?, speed?, timeoutTicks? }` | Navigates to world `pos` within `range` (default `2.5`), falling back to `moveDirectTo` when pathing returns empty; fails with `path_blocked` on stall/timeout. |
| `scripts/skills/movement/wanderExplore.js` | `wanderExplore` | `{ minDist?, maxDist? }` | Incrementally scans up to 24 random columns 12–28 blocks away for dry solid ground clear of liquids, hazards, and `>= 3`-block cliffs, then walks there. |

#### Gathering (`scripts/skills/gathering/`)

| File | ID | Args | Behavior |
|---|---|---|---|
| `scripts/skills/gathering/chopTree.js` | `chopTree` | `{ count? }` | Ring-scans within 24 blocks for logs, traces connected trunk, paths to an adjacent standable air block next to `trunkBase`, equips best axe once per log, breaks bottom-to-top (default 12), and sweeps safe drops. |
| `scripts/skills/gathering/mineVein.js` | `mineVein` | `{ resource, count? }` | Scans within 20 blocks for `stone`, `coal`, `iron`, `copper`, `sand`, or `dirt`; checks tool tier (pickaxe/shovel), traces connected vein, skips blocks under feet or adjacent to lava, and mines up to `count` (default 16). |
| `scripts/skills/gathering/collectDrops.js` | `collectDrops` | `{ radius?, timeoutTicks? }` | Collects nearby `minecraft:item` entities within `radius` (default 14), skipping drops sitting in lava/fire/magma. |

#### Combat (`scripts/skills/combat/`)

| File | ID | Args | Behavior |
|---|---|---|---|
| `scripts/skills/combat/meleeEngage.js` | `meleeEngage` | `{ targetId? }` | Targets `targetId` or `sensors.nearestHostile`; equips best sword/axe, closes with sprint-jump crits, paces `attackEntity` every 10–12 ticks. |
| `scripts/skills/combat/rangedEngage.js` | `rangedEngage` | `{ targetId? }` | Requires bow + arrows; maintains 8–15 block band (kites backward if rushed `< 8` blocks), charges bow 22 ticks, releases. |
| `scripts/skills/combat/shieldGuard.js` | `shieldGuard` | `{ durationTicks?, force? }` | Requires offhand shield; faces nearby skeletons, pillagers, or creepers within 10 blocks and sneaks to block until clear or timeout. |
| `scripts/skills/combat/huntAnimal.js` | `huntAnimal` | `{ count? }` | Hunts cows, pigs, sheep, or chickens within 28 blocks until `count` (default 3) killed, collecting drops after each kill. |
| `scripts/skills/combat/areaGuard.js` | `areaGuard` | `{ center?, radius?, durationTicks? }` | Patrols 4 ring waypoints around `center` (or `memory.homePos`) within `radius` (default 14), engages intruding hostiles, and returns to center when clear. |

#### Utility (`scripts/skills/utility/`)

| File | ID | Args | Behavior |
|---|---|---|---|
| `scripts/skills/utility/virtualCraft.js` | `virtualCraft` | `{ item, count? }` | Emulates 2x2 and 3x3 crafting via `consumeItems` + `giveOrAddItem` (planks, sticks, crafting table, furnace, chest, torches, bread, shield, wooden/stone/iron tools, iron armor). Walks to nearby crafting table for 3x3 recipes or crafts/places one if planks allow. |
| `scripts/skills/utility/smeltItems.js` | `smeltItems` | `{ item?, count? }` | Finds `memory.furnacePos` or nearby furnace/blast furnace/smoker, walks within 4 blocks, consumes fuel (coal/charcoal/planks) + raw ore/meat at 40 ticks/item, adds output to inventory. |
| `scripts/skills/utility/chestInteract.js` | `chestInteract` | `{ mode?, item?, count? }` | Finds `memory.chestPos` or nearby chest/barrel; `"deposit"` stashes surplus non-essential items while keeping tool/food caps, `"withdraw"` pulls requested item/count. |
| `scripts/skills/utility/giveItem.js` | `giveItem` | `{ playerName?, item, count? }` | Walks within 3 blocks of target player, faces them, selects item, and calls `dropSelectedItem()`. |
| `scripts/skills/utility/trashCleanup.js` | `trashCleanup` | `{}` | Runs when `emptySlots <= 4`; drops low-value clutter (rotten flesh, seeds, gravel, extra dirt/stones) until 6 slots are free while protecting gear, wood, ores, and food. |
| `scripts/skills/utility/sleepInBed.js` | `sleepInBed` | `{}` | Runs at night (`12542 <= time < 23460`); finds `memory.bedPos` or nearest bed within 20 blocks, interacts with it, and waits until dawn. |

#### Social (`scripts/skills/social/`)

| File | ID | Args | Behavior |
|---|---|---|---|
| `scripts/skills/social/ambientChatter.js` | `ambientChatter` | `{ event, cooldownTicks? }` | Zero-token chat lines (`death_reaction`, `killer_taunt`, `throw_trash`, `call_help`, `broken_bed`, `missing_home_chest`) with 6s global / 15s per-event cooldowns. Excluded from the AI skill menu and triggered directly by `main.js`. |
| `scripts/skills/social/lookAndEmote.js` | `lookAndEmote` | `{ targetName? }` | Faces target player/entity, crouches twice as a greeting, and swings arm. |

---

## AI Routing & Quotas

| Stage / Lane | Model Failover Chain | Quota Profile (Primary) |
|---|---|---|
| Stage 1 Triage | `gemini-decision-2` -> `gemini-decision-1` | Local bucket capped at 180 RPM (free tier 200 RPM) |
| `fast_chat` (priority 100) | `gemma-4-26b-a4b-it` -> `gemini-3.1-flash-lite` -> `gemini-3.5-flash-lite` | 30 RPM / 16K TPM / 14K RPD |
| `heavy_plan` (priority 60) | `gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite` -> `gemini-2.5-flash-lite` | 15 RPM / 250K TPM / 500 RPD |
| `memory_summary` (priority 40) | `gemini-3.1-flash-lite` -> `gemini-3.5-flash-lite` -> `gemini-2.5-flash-lite` | 15 RPM / 250K TPM / 500 RPD |
| `look_ahead` (priority 20) | `gemma-4-31b-it` -> `gemma-4-26b-a4b-it` -> `gemini-3.1-flash-lite` | 30 RPM / 16K TPM / 14K RPD |

`gemini-2.5-flash-lite` (10 RPM / 20 RPD) is only used as the final fallback on heavy/memory lanes.

---

## Runtime `ctx` Shape

Passed to every skill/reflex hook (`canRun`, `start`, `tick`, `stop`):

```js
{
  id: "npc_1",
  name: "Alex",
  bot: SimulatedPlayer,
  test: GameTest | null,          // null under standalone spawnSimulatedPlayer
  dimension: Dimension,
  tick: number,                   // system.currentTick
  sensors: {
    hp, maxHp, isInWater, isOnFire, nearLava,
    nearestHostile, nearestPlayer, nearbyDrops,
    inventoryCounts, emptySlots,
    lastDamagedTick, lastAttacker, updatedTick
  },
  memory: {
    homePos, bedPos, chestPos, furnacePos,
    ownerName, teamId, recentChat, planQueue,
    summary, summaryPending,
    lastChatTick, lastLookAheadTick, lastDecisionFailTick,
    consecutiveFailures
  },
  skillState: {},                 // cleared on every skill start()
  activeSkill: Skill | null,
  args: {},
  lastFailureReason: string | null,
  lastResult: object | null,
  budget: { canScan(), consumeScan(cost) },
  emitChat(text)
}
```

---

## Commands

Available in-game as `/npc <action> [target]` (or `/ainpc:npc`, `!npc`) and in the BDS console as `npc <action> [target]`:

- `spawn <name>` — spawn an NPC near you (or the first online player from console) and scan nearby bed/chest/furnace.
- `remove <name|all>` — disconnect and unregister one or all NPCs.
- `home [name]` — set `homePos` to your current position and re-scan workstations within 6 blocks.
- `stop [name]` — stop the active skill, clear `suspendedSkill`, and empty `planQueue`.
- `status` — show active NPC count, spawn mode, Decisions bucket, LLM queue, HP, active skill, and queued steps.
- `debug [name]` — print live coordinates, `isOnGround`, `activeSkill`, `args`, `suspendedSkill`, `lastFailureReason`, and chat history count (also logs to BDS console).
- `help` — list commands.

---

## BDS Setup

1. Extract this repository into `development_behavior_packs/AI-NPC/` (ensure `manifest.json` is directly inside that folder).
2. Add the pack to `worlds/<world_name>/world_behavior_packs.json`:
   ```json
   [{ "pack_id": "c4f8a21b-7d9e-4b32-9a10-6e5f3d8c2a11", "version": [1, 0, 1] }]
   ```
3. Enable **Beta APIs** (`experiments.gametest = 1` in `level.dat`) and set `content-log-console-output-enabled=true` in `server.properties`.
4. In `config/9b2e74d0-3a61-4f88-8c45-1d7e9a3b5f22/` (or `config/default/`), create:
   - `permissions.json` allowing `@minecraft/server`, `@minecraft/server-gametest`, `@minecraft/server-admin`, `@minecraft/server-net` with `allowed_uris: ["https://generativelanguage.googleapis.com/"]` and `force_https: true`.
   - `secrets.json` containing `{ "GEMINI_API_KEY": "..." }`.

---

## Bedrock Quirks & Adding New Skills

Keep these platform constraints in mind when editing or adding modules:
- **Speed bounds:** `SimulatedPlayer` throws out-of-bounds errors if `speed > 1.0`. Always use `primitives.js` helpers (clamped to `[0.05, 1.0]`).
- **`moveToLocation` signature:** Expects `(location, { speed, faceTarget })`, not a numeric second argument.
- **Navigation requires ground contact:** `navigateToLocation` / `navigateToEntity` fail while airborne; `primitives.js` falls back to `moveDirectTo` / `steerToward` automatically.
- **`entity.isValid`:** Boolean property in `@minecraft/server` 2.0+, method in older builds. Always use `isEntityValid(entity)` from `primitives.js`.
- **No cross-skill imports:** A new skill goes in its category folder under `scripts/skills/`, exports `defineSkill({ ... })` as default, and is wired in `scripts/main.js` (`ALL_SKILLS`, plus `buildDefaultArgs` / `ARG_DEPENDENT_SKILLS` / `LONG_RUNNING_SKILLS` if needed).

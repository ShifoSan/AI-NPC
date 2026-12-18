# AI-NPC Stabilization & Core Strengthening Checklist

Shared execution tracker for all Gemini Agents working on `ShifoSan/AI-NPC`.
**Goal:** Make every basic survival, movement, gathering, combat, utility, and lifecycle function reliable in live Minecraft Bedrock Dedicated Server (BDS 1.26.71 / `@minecraft/server` 2.13.0-beta) gameplay.

---

## 1. Agent Operating Rules (Strict)

1. **Read `AGENTS.md` and `README.md` first.** All existing repo rules still apply:
   - ES Modules (`.js`), zero external npm packages, no `fetch` / `setTimeout` / `Buffer`.
   - **Zero cross-skill imports:** Skill and reflex files may ONLY import from `@minecraft/server`, `../../core/contracts.js` (or `../core/contracts.js`), and `../../core/primitives.js` (or `../core/primitives.js`).
   - **World coordinates everywhere:** Always pass world-space `Vector3` to `primitives.*`.
   - **Tick safety:** Strictly `<= 24` block reads per tick inside `tick()`. Never run unbounded loops.
   - **Bedrock quirks:** Speeds must be clamped to `[0.05, 1.0]`; `moveToLocation` takes `(pos, { speed, faceTarget })`; always use `isEntityValid(entity)` from `primitives.js` (boolean in 2.0+, method in older builds).
2. **Stay strictly inside your assigned Lane's files.** Do not modify files belonging to another Lane.
3. **Respect Wave dependencies:**
   - **Wave 1 (Lane A)** MUST be completed and approved before **Wave 2 (Lanes B–G)** begins, because Wave 2 depends on the shared helpers and contracts locked in Section 2.
   - **Wave 2 (Lanes B–G)** have zero overlapping files and may run concurrently once Wave 1 is merged.
4. **Update checkboxes in `CHECKLIST.md` as you work:**
   - `[ ]` Pending
   - `[~]` In Progress (add `— @Agent-<Lane>`)
   - `[x]` Implemented & self-verified by Agent
   - `[R]` Reviewed & approved by Lead Reviewer (only the Reviewer marks `[R]`)
5. **Do not invent new helper signatures.** Use the exact names, parameters, and return shapes defined in Section 2.

---

## 2. Locked Shared API Signatures (Contract Between Wave 1 and Wave 2)

Lane A MUST implement these exact exports; Lanes B–G MUST consume them rather than duplicating local copies.

### `scripts/core/contracts.js`
- `defineSkill(spec)` preserves two additional optional properties on the frozen skill object:
  - `passive: Boolean(spec.passive ?? false)` (for non-preempting background reflexes like `autoEquip`)
  - `resume: typeof spec.resume === "function" ? spec.resume : null` (called when a suspended skill resumes after a reflex)
- `createEmptySensors()` includes:
  - `hunger: 20`
  - `maxHunger: 20`

### `scripts/core/primitives.js`
- `isEntityValid(entity): boolean` (existing)
- `isEntityAlive(entity): boolean` — returns `true` iff `isEntityValid(entity)` and `minecraft:health` `currentValue > 0` (or no health component).
- `getHunger(bot): { current: number, max: number }` — reads `bot.getComponent("minecraft:player.hunger")`; safe fallback `{ current: 20, max: 20 }`.
- `WEAPON_PRIORITY: ReadonlyArray<string>` — ordered melee weapon IDs (netherite sword -> wooden axe).
- `equipBestWeapon(bot): { weaponId: string | null, slot: number }` — selects best sword/axe via `selectItemMatching`.
- `isNavEmpty(nav): boolean` — returns `true` if `!nav`, or if `Array.isArray(nav.path) && nav.path.length === 0`, or if `nav.isFullPath === false && !Array.isArray(nav.path)`.
- `navigateTo(ctx, worldPos, speed = 1.0, options = {})`
  - `options.fallbackDirect` (boolean, default `true`): when `true`, automatically falls back to `moveDirectTo` if airborne or nav fails. When `false`, does **not** move the bot and returns `null` (use for path probing).
  - Marks `ctx.isMoving = true` and `ctx.lastMoveCmdTick = ctx.tick` whenever a movement command is issued.
- `navigateToEntity(ctx, entity, speed = 1.0, options = {})` — forwards `options` to `navigateTo`; marks `ctx.isMoving = true` and `ctx.lastMoveCmdTick = ctx.tick`.
- `moveDirectTo(ctx, worldPos, speed = 1.0)` & `steerToward(ctx, worldPos, speed = 1.0)` — mark `ctx.isMoving = true` and `ctx.lastMoveCmdTick = ctx.tick`.
- `stopMoving(ctx)` — sets `ctx.isMoving = false`.
- `findAdjacentStandablePos(ctx, worldBlockPos, maxChecks = 24): { x, y, z } | null`
  - Checks 4 cardinal neighbors of `floorPos(worldBlockPos)` sorted nearest to `ctx.bot.location` across `dy in [0, 1, -1]`.
  - Requires solid non-hazard ground (`y - 1`), passable non-liquid/non-hazard feet (`y`), and passable head (`y + 1`).
  - Consumes scan budget via `ctx.budget?.consumeScan?.(checks)`; never exceeds `maxChecks`.
- `findSurfaceY(dimension, x, approxY, z, maxDelta = 4): { y: number | null, checks: number }`
  - Searches `dy` in `[0, 1, -1, 2, -2, ... ±maxDelta]` for standable `y` (solid non-hazard `y - 1`, passable dry `y` and `y + 1`).
  - Returns `{ y, checks }` so caller can account for budget (`<= 24` total checks/tick).
- `hasLineOfSight(ctx, targetPosOrEntity, maxChecks = 8): boolean`
  - Samples up to `maxChecks` points along the segment from bot eye `(x, y + 1.62, z)` to target center (skipping origin and destination block coordinates). Returns `false` if any intermediate block is solid.
- `dropItemExact(ctx, typeId, count, options = {}): number`
  - `options`: `{ targetPos?: Vector3, throwDist?: number }` (default `throwDist = 2.0`).
  - Clones matching `ItemStack`s (preserving enchantments, durability, custom names), removes up to `count` items from inventory, spawns them at `throwDist` toward `targetPos` (or along `bot.getViewDirection()`), and returns actual count dropped.

---

## 3. Execution Waves & Agent Lane Map

| Wave | Lane | Focus | Assigned Files (Exclusive) | Depends On |
| :--- | :--- | :--- | :--- | :--- |
| **Wave 1** | **Lane A** | Core Contracts & Primitives | `scripts/core/contracts.js`, `scripts/core/primitives.js` | None |
| **Wave 2** | **Lane B** | Scheduler & Autopilot | `scripts/core/scheduler.js`, `scripts/core/autopilot.js` | Wave 1 |
| **Wave 2** | **Lane C** | Survival Reflexes | `scripts/reflexes/autoEat.js`, `scripts/reflexes/autoEquip.js`, `scripts/reflexes/hazardAvoid.js`, `scripts/reflexes/emergencyFlee.js`, `scripts/reflexes/selfDefense.js`, `scripts/reflexes/unstuckRecovery.js` | Wave 1 |
| **Wave 2** | **Lane D** | Movement & Gathering | `scripts/skills/movement/moveTo.js`, `scripts/skills/movement/followEntity.js`, `scripts/skills/movement/wanderExplore.js`, `scripts/skills/gathering/chopTree.js`, `scripts/skills/gathering/mineVein.js`, `scripts/skills/gathering/collectDrops.js` | Wave 1 |
| **Wave 2** | **Lane E** | Combat Skills | `scripts/skills/combat/meleeEngage.js`, `scripts/skills/combat/rangedEngage.js`, `scripts/skills/combat/shieldGuard.js`, `scripts/skills/combat/huntAnimal.js`, `scripts/skills/combat/areaGuard.js` | Wave 1 |
| **Wave 2** | **Lane F** | Utility & Social Skills | `scripts/skills/utility/virtualCraft.js`, `scripts/skills/utility/smeltItems.js`, `scripts/skills/utility/chestInteract.js`, `scripts/skills/utility/giveItem.js`, `scripts/skills/utility/trashCleanup.js`, `scripts/skills/utility/sleepInBed.js`, `scripts/skills/social/lookAndEmote.js` | Wave 1 |
| **Wave 2** | **Lane G** | Entrypoint & AI Brain | `scripts/main.js`, `scripts/ai/stateSerializer.js`, `scripts/ai/decisions.js` | Wave 1 |

---

## 4. Detailed Task Checklist

### Wave 1 — Lane A: Core Contracts & Primitives
**Files:** `scripts/core/contracts.js`, `scripts/core/primitives.js`

- [x] **CORE-01** (`scripts/core/contracts.js`) — **Extend `defineSkill` & `createEmptySensors`**
  - Add `passive: Boolean(spec.passive ?? false)` and `resume: typeof spec.resume === "function" ? spec.resume : null` to `defineSkill`.
  - Add `hunger: 20` and `maxHunger: 20` to `createEmptySensors()`.
  - **Acceptance:** Existing skill definitions remain valid without changes; `defineSkill({ id, tick, passive: true })` exposes frozen `passive: true` and `resume: null`.

- [x] **CORE-02** (`scripts/core/primitives.js`) — **Add movement intent tracking & `fallbackDirect` option**
  - Add `isNavEmpty(nav)` export matching the Section 2 contract; make `isNavResultUsable(nav)` consistent with `!isNavEmpty(nav)`.
  - Update `navigateTo(ctx, worldPos, speed = 1.0, options = {})` and `navigateToEntity(ctx, entity, speed = 1.0, options = {})` to support `options.fallbackDirect` (default `true`). When `fallbackDirect === false`, return `null` without calling `moveDirectTo` if airborne or path is empty.
  - Set `ctx.isMoving = true` and `ctx.lastMoveCmdTick = ctx.tick ?? system.currentTick` inside `navigateTo`, `navigateToEntity`, `moveDirectTo`, and `steerToward` whenever a movement call executes. Set `ctx.isMoving = false` in `stopMoving(ctx)`.
  - **Acceptance:** Calling `navigateTo(ctx, pos, 1.0, { fallbackDirect: false })` on a blocked spot returns `null` without moving the bot; `stopMoving(ctx)` clears `ctx.isMoving`.

- [x] **CORE-03** (`scripts/core/primitives.js`) — **Add shared entity, hunger, and weapon helpers**
  - Export `isEntityAlive(entity)`, `getHunger(bot)`, `WEAPON_PRIORITY`, and `equipBestWeapon(bot)` per Section 2.
  - **Acceptance:** All helpers handle invalid/unloaded entities and missing components without throwing.

- [x] **CORE-04** (`scripts/core/primitives.js`) — **Add shared terrain, LOS, and exact drop helpers**
  - Export `findAdjacentStandablePos(ctx, worldBlockPos, maxChecks = 24)` (checks cardinal `dy in [0, 1, -1]`, respects `HAZARD_IDS`, consumes scan budget, returns center `{ x: col.x + 0.5, y: ny, z: col.z + 0.5 }` or `null`).
  - Export `findSurfaceY(dimension, x, approxY, z, maxDelta = 4)` returning `{ y, checks }`.
  - Export `hasLineOfSight(ctx, targetPosOrEntity, maxChecks = 8)` ray-stepping up to `maxChecks` intermediate blocks from eye height to target center.
  - Export `dropItemExact(ctx, typeId, count, options = {})` that clones `ItemStack`s (preserving enchantments/durability/lore), removes exact `count`, and spawns them at `throwDist` blocks away from the bot (with safe air-block clamping so items don't spawn inside solid walls).
  - **Acceptance:** Zero unbounded loops; all block reads wrapped in `getBlockSafe`; `dropItemExact` preserves item metadata and never deletes items if `spawnItem` throws.

---

### Wave 2 — Lane B: Scheduler & Autopilot
**Files:** `scripts/core/scheduler.js`, `scripts/core/autopilot.js`

- [ ] **SCHED-01** (`scripts/core/scheduler.js`) — **Sync HP & Hunger immediately in `recordDamage` and `refreshSensors`**
  - In `refreshSensors(ctx)`: also populate `sensors.hunger` and `sensors.maxHunger` via `getHunger(bot)` from `primitives.js`.
  - In `SkillRunner.recordDamage(npcIdOrCtx, attacker, tick)`: immediately update `ctx.sensors.hp` and `ctx.sensors.maxHp` via `getHealth(ctx.bot)` so `emergencyFlee` and `selfDefense` react on the exact damage tick with accurate HP.
  - Stagger 10-tick sensor refreshes across NPCs using a deterministic per-NPC tick offset so multiple NPCs do not spike the same tick.
  - **Acceptance:** On the tick an NPC takes lethal/burst damage, `ctx.sensors.hp` reflects the post-hit value before reflexes run.

- [ ] **SCHED-02** (`scripts/core/scheduler.js`) — **Support passive (non-preempting) reflexes**
  - In `SkillRunner.register(def, forceReflex)`: if `def.passive` is `true`, store in `this._passiveReflexes` instead of `this._reflexesSorted`.
  - In `SkillRunner.tick(ctx)`: after `refreshSensors` and before `_checkReflexes`, evaluate each passive reflex. If `passive.canRun(ctx, {})` returns `true`, execute `passive.tick(ctx, {})` using a separate temporary `ctx.skillState` (save/restore the active skill's `ctx.skillState` and `ctx.args` around the call) without stopping or preempting `state.activeSkill`.
  - **Acceptance:** `autoEquip` equips armor/shields while `smeltItems` or `chopTree` continues uninterrupted with its `skillState` intact.

- [ ] **SCHED-03** (`scripts/core/scheduler.js`) — **Preserve suspended `skillState` across reflex preemption & prevent suicidal combat resume**
  - When a preempting reflex interrupts a non-reflex skill:
    - If `reflex.id === "emergencyFlee"` and `active.category === "combat"`, call `this._clearSuspended(state)` (do NOT auto-resume combat after fleeing at low HP).
    - Otherwise save `state.suspendedSkillState = ctx.skillState` alongside `suspendedSkill`, `suspendedArgs`, and `suspendedSource` BEFORE calling `_stopActive`.
  - When resuming a suspended skill after a reflex finishes:
    - Restore `ctx.skillState = savedSkillState` instead of wiping it to `{}`.
    - Reset stale transient navigation/break fields on restored `skillState` if present (`lastNavTick = -999`, `lastProgressTick = ctx.tick`, `navStartTick = ctx.tick`, `breakingPos = null`, `breakStartTick = ctx.tick`) so resumed skills do not immediately time out.
    - If `typeof suspendedSkill.resume === "function"`, call `suspendedSkill.resume(ctx, suspendedArgs)`; do NOT call `suspendedSkill.start()` when restoring saved state.
  - **Acceptance:** Interrupting `chopTree` or `smeltItems` with `autoEat` or `unstuckRecovery` resumes at the same progress counters and scan cursor instead of restarting from 0; `emergencyFlee` does not resume `meleeEngage`.

- [ ] **SCHED-04** (`scripts/core/scheduler.js`) — **Respect critical reflexes on `force` & add reflex failure backoff**
  - Add `options.allowInterruptActive` (or guard `force` when `options.respectCriticalReflex === true`) so chat commands can interrupt normal skills without overriding `REFLEX_CRITICAL` (`hazardAvoid` / `emergencyFlee`).
  - Add a short per-reflex failure cooldown (e.g., `20` ticks) when a reflex returns `SkillResult.failed(...)` (stored in `state.reflexBackoff` map, checked in `_checkReflexes`) so a failing reflex cannot infinite-loop every single tick.
  - **Acceptance:** A failing reflex backs off for 20 ticks before retrying; player chat commands cannot cancel active lava/creeper/low-HP escape.

- [ ] **AUTO-01** (`scripts/core/autopilot.js`) — **Fix autopilot failure loops & night hunting**
  - Rule 1 (Full inventory, `emptySlots <= 4`): if `chestPos` is known and `chestInteract` is not blocked -> `chestInteract({ mode: "deposit" })`; **otherwise** if `trashCleanup` is not blocked -> `trashCleanup({})`.
  - Rule 3 (Missing tool craft): before proposing a 3x3 tool (`*_pickaxe`, `*_axe`, `*_sword`), verify that either `isValidPos(ctx.memory?.tablePos)`, `(counts["minecraft:crafting_table"] ?? 0) > 0`, or the bot has at least `4` spare planks (or 1 spare log) beyond recipe requirements — and if no table exists and `planks >= 4`, propose `crafting_table` first (or let `virtualCraft` craft it only when spare planks exist).
  - Rule 4 (Low food): add `!isNightTime(options.timeOfDay)` guard so autopilot never sends the NPC out hunting animals at night.
  - **Acceptance:** Full inventory without a chest triggers `trashCleanup`; autopilot never loops on `no_crafting_table`; no autonomous night hunting.

---

### Wave 2 — Lane C: Survival Reflexes
**Files:** `scripts/reflexes/autoEat.js`, `scripts/reflexes/autoEquip.js`, `scripts/reflexes/hazardAvoid.js`, `scripts/reflexes/emergencyFlee.js`, `scripts/reflexes/selfDefense.js`, `scripts/reflexes/unstuckRecovery.js`

- [ ] **REFL-01** (`scripts/reflexes/autoEat.js`) — **Fix full-hunger infinite loop, golden apple waste, and post-eat cooldown**
  - Read hunger via `ctx.sensors?.hunger ?? getHunger(ctx.bot).current`.
  - Trigger `canRun` ONLY when:
    1. Per-bot post-eat cooldown (`60` ticks after a successful eat, or `40` ticks after a failed eat) has elapsed, AND
    2. Either:
       - `hunger <= 16` and any regular food is available, OR
       - `hp < maxHp * 0.7 && hunger < 20` and any regular food is available, OR
       - `hp <= maxHp * 0.35` and an `ALWAYS_EDIBLE` item (golden apple / enchanted golden apple / honey bottle) is available.
  - Do NOT rank `golden_apple` / `enchanted_golden_apple` above regular cooked food when `hp > maxHp * 0.35`; only pick golden apples when `hp <= maxHp * 0.35` (or if no regular food exists and hunger < 20).
  - In `tick()`: only return `SkillResult.success(...)` if `currentAmount < state.initialAmount` (verified consumption). If `elapsed >= EAT_DURATION_TICKS` and stack did not decrease, return `SkillResult.failed("did_not_consume")` and set cooldown.
  - **Acceptance:** Bot at 13/20 HP with 20/20 hunger does NOT infinite-loop and does NOT burn a golden apple; bot at 6/20 HP with a golden apple eats it immediately; eating steak at 16/20 hunger succeeds once and pauses 60 ticks.

- [ ] **REFL-02** (`scripts/reflexes/autoEquip.js`) — **Convert to passive (non-preempting) reflex**
  - Set `passive: true` in `defineSkill({ ... })`.
  - Replace local `isBotValid` with `isEntityValid` from `primitives.js`.
  - Keep the 40-tick interval guard; execute armor/shield equip directly inside `tick()` without touching movement or `ctx.skillState` of the active skill.
  - **Acceptance:** `autoEquip.passive === true`; equipping armor never interrupts or resets the active skill.

- [ ] **REFL-03** (`scripts/reflexes/hazardAvoid.js`) — **Handle `isOnFire`, fix water lock & lava accumulator leak, validate escape safety**
  - Trigger `canRun` on `ctx.sensors?.isOnFire` in addition to `isInWater`, `nearLava`, and dangerous creeper.
  - **Fire handling:** When `isOnFire` and not in water: scan up to 24 blocks/tick for nearest water block within radius 10 (or if standing directly on `fire`/`soul_fire`/`campfire`/`magma`, immediately step away onto safe ground using `findSurfaceY`).
  - **Lava handling:** Reset `lavaSumX = 0; lavaSumZ = 0; lavaFound = 0;` each time `lavaCursor` wraps to `0`. Validate the computed escape point with `findSurfaceY` (avoiding lava and >=3-block drops); clamp move speed to `1.0`.
  - **Water handling:** Expand `DRY_OFFSETS` vertical checks to `dy in [0, 1, 2, -1]` so a submerged bot finds shoreline blocks above it. Keep jumping (`bot.jump()`) to stay at the surface. If `dryCursor` exhausts radius 6 without finding dry land, pick a sustained horizontal swim direction (cardinal/view vector) and swim for up to `MAX_HAZARD_TICKS` instead of returning `failed("no_dry_block")` immediately.
  - **Creeper handling:** Validate away point with `findSurfaceY` so the bot doesn't jump into lava or off a cliff; clamp speed to `1.0`.
  - Replace local `isEntityValid` with `primitives.isEntityValid`.
  - **Acceptance:** On-fire bot moves off fire/into water; bot in deep/wide river swims continuously toward shore without rapid fail-loops; lava escape vector stays accurate across ticks; all speeds `<= 1.0`.

- [ ] **REFL-04** (`scripts/reflexes/emergencyFlee.js`) — **Terrain-aware flee points & speed clamping**
  - Update `pickFleePoint()` to use `findSurfaceY(ctx.dimension, targetX, Math.floor(botPos.y), targetZ, 3)` across the fan angles (respecting `<= 24` total block checks/tick) so hills and slopes produce valid flee points instead of falling back to an unchecked vector.
  - Clamp all `navigateTo` / `moveDirectTo` speeds to `1.0` (currently passes `1.3`). Do NOT double-call `moveDirectTo` when `navigateTo` already falls back.
  - Replace local `isEntityValid` / `isEntityAlive` with `primitives.js` imports.
  - **Acceptance:** Bot fleeing across uneven hills picks valid surface blocks and never logs speed out-of-bounds warnings.

- [ ] **REFL-05** (`scripts/reflexes/selfDefense.js`) — **Prevent friendly fire, creeper yo-yo, wall-swinging, and double movement calls**
  - In `getValidAttacker(ctx)`: ignore attacker if:
    - `attacker.name?.toLowerCase() === ctx.memory?.ownerName?.toLowerCase()`
    - `attacker.typeId === "minecraft:creeper"` (let `hazardAvoid` handle creepers)
    - `ctx.memory?.allyEntityIds?.has?.(attacker.id)` or same `teamId` (ignore friendly AI NPCs).
  - Add a chase stall/timeout guard (`MAX_ENGAGE_TICKS = 160` or 3 stalls without closing distance) and verify `hasLineOfSight(ctx, target)` before attacking so the bot doesn't swing at a wall indefinitely.
  - Use `equipBestWeapon(ctx.bot)` and `isEntityAlive` from `primitives.js`.
  - Clamp `navigateTo` speed to `1.0` (currently `1.1`) and remove redundant `moveDirectTo` fallback.
  - **Acceptance:** Accidentally hitting your own NPC does not make it attack you; creepers do not cause attack/flee oscillation; attacker behind a wall times out cleanly.

- [ ] **REFL-06** (`scripts/reflexes/unstuckRecovery.js`) — **Eliminate false triggers on stationary skills/phases**
  - Primary check in `isOtherSkillMoving(ctx)`: require `ctx.isMoving === true` AND `typeof ctx.lastMoveCmdTick === "number" && ctx.tick - ctx.lastMoveCmdTick <= 20`. If false, return `false` immediately and clear `tracker.samples`.
  - Fix `STATIONARY_SKILLS` to use actual registered IDs: `"sleepInBed"`, `"virtualCraft"`, `"shieldGuard"`, `"lookAndEmote"`, `"trashCleanup"`, `"ambientChatter"`, `"autoEat"`, `"autoEquip"`, `"unstuckRecovery"`.
  - Expand `STATIONARY_PHASES` to include `"chop"`, `"mine"`, `"find_chest"`, `"find_furnace"`, `"find_bed"`, `"scan_table"`, `"transfer"`, `"face"`.
  - In `findHeadObstruction`: only attempt block breaking if `ctx.bot.isOnGround !== false`; also check feet-height breakable blocks (leaves, dirt, snow layers, tallgrass) in addition to head-height.
  - Replace local `isBotValid` with `primitives.isEntityValid`.
  - **Acceptance:** Hand-chopping a tree (60+ ticks), mining stone/ore, scanning for workstations, and blocking with a shield NEVER trigger `unstuckRecovery`. Walking into a wall/fence for 40 ticks still triggers recovery cleanly.

---

### Wave 2 — Lane D: Movement & Gathering Skills
**Files:** `scripts/skills/movement/moveTo.js`, `scripts/skills/movement/followEntity.js`, `scripts/skills/movement/wanderExplore.js`, `scripts/skills/gathering/chopTree.js`, `scripts/skills/gathering/mineVein.js`, `scripts/skills/gathering/collectDrops.js`

- [ ] **MOV-01** (`scripts/skills/movement/moveTo.js`) — **Fix airborne false nav-fails & double `moveDirectTo`**
  - Import `isEntityValid`, `isNavEmpty` from `primitives.js`.
  - Pass `{ fallbackDirect: false }` when checking `navigateTo` if you want to count `navFailCount`, and ONLY increment `navFailCount` when `ctx.bot.isOnGround !== false`; then call `moveDirectTo` once when `isNavEmpty(nav)` is true.
  - Add a `resume(ctx)` hook that resets `lastNavTick = -999`, `lastProgressTick = ctx.tick`, `lastProgressPos = { ...ctx.bot.location }`, and `stallCount = 0`.
  - **Acceptance:** Jumping over ledges never triggers `path_blocked`; `moveDirectTo` is called at most once per refresh tick.

- [ ] **MOV-02** (`scripts/skills/movement/followEntity.js`) — **Use shared primitives & clean `resume`**
  - Import `isEntityValid`, `isNavEmpty`, `navigateToEntity`, `clampSpeed` from `primitives.js` (remove duplicated local copies).
  - Simplify `issueApproachMove` to call `navigateToEntity(ctx, target, APPROACH_SPEED)` once (which already chains `navigateToEntity -> navigateTo -> moveDirectTo`).
  - Add a `resume(ctx)` hook that resets `lastNavTick = -999`, `lastProgressTick = ctx.tick`, and `stallCount = 0`.
  - **Acceptance:** Smooth following with zero redundant nav calls; resumes seamlessly after `autoEat` or `unstuckRecovery`.

- [ ] **MOV-03** (`scripts/skills/movement/wanderExplore.js`) — **Fix scan-phase side-effect movement**
  - In `phase === "scan"`, call `navigateTo(ctx, target, 1.0, { fallbackDirect: false })` and check `isNavEmpty(nav)` so rejected candidates do NOT make the bot walk toward them.
  - Import `isEntityValid`, `isNavEmpty` from `primitives.js`.
  - Add a `resume(ctx)` hook resetting `lastNavTick = -999`, `lastProgressTick = ctx.tick`, and `walkStartTick = ctx.tick`.
  - **Acceptance:** Bot stays still while evaluating blocked wander candidates and only walks once a reachable safe spot is confirmed.

- [ ] **GATH-01** (`scripts/skills/gathering/chopTree.js`) — **Diagonal trunks, shared approach helper, chop stall guard & rescan origin**
  - Use `findAdjacentStandablePos`, `isEntityValid`, `isNavEmpty`, `clampSpeed` from `primitives.js` (remove duplicated local helpers).
  - Restore 8 diagonal-up neighbor offsets in `stepTraceTrunk` (so Acacia, Oak, and Dark Oak angled branches are traced properly).
  - In `phase === "chop"`, add a stall/approach timeout (`CHOP_APPROACH_TIMEOUT = 60` ticks) when `reach > REACH_DIST` so an unreachable upper/offset log is skipped instead of locking `moveDirectTo` forever; do NOT call `moveDirectTo` twice after `navigateTo`.
  - When transitioning from `sweep` back to `scan` for a second tree, update `state.scanOrigin = floorPos(botPos)` and reset `state.scanPass = 0; state.scanRingIdx = 0;` so nearby trees around the new location are found first.
  - Add a `resume(ctx)` hook clearing `breakingPos = null` and resetting `lastNavTick = -999`, `lastProgressTick = ctx.tick`, `stallCount = 0`.
  - **Acceptance:** Chops full Acacia/Oak trunks cleanly; never hangs on unreachable canopy logs; cleanly finds next tree after sweeping drops.

- [ ] **GATH-02** (`scripts/skills/gathering/mineVein.js`) — **Fix exposed-face check, tool re-equip bug, adjacent approach, and drop sweep**
  - Import `isEntityValid`, `findAdjacentStandablePos`, `hasLineOfSight`, `isNavEmpty` from `primitives.js`.
  - **Equip tool once per phase/block** (on `start()` and when starting to break a new block), NOT on every `tick()`. Still fail fast if required tool is missing/broken.
  - **Exposed-face filter:** In `stepResourceScan` and `stepTraceVein`, only select blocks that have at least one adjacent non-solid air/passable neighbor (strictly within the `<= 24` block check budget) so the bot never targets buried blocks behind solid walls.
  - **Adjacent approach:** Compute `state.approachPos = findAdjacentStandablePos(ctx, target)` and navigate to `approachPos` instead of the solid ore coordinate. Remove redundant `moveDirectTo` calls.
  - **Verify LOS before breaking:** Check `hasLineOfSight(ctx, center)` before calling `breakBlockAt`. If blocked, move closer or skip block after timeout.
  - **Restore drop sweep phase:** After finishing a vein or hitting `targetCount`, run a bounded `sweep` phase (radius 6, max 60 ticks, skipping drops in lava/fire) before returning `SkillResult.success` or scanning next vein.
  - Add a `resume(ctx)` hook clearing `breakingPos = null` and resetting stall timers.
  - **Acceptance:** Mines exposed stone/coal/iron/sand/dirt smoothly without resetting break animation, skips buried ores behind walls, and picks up mined drops.

- [ ] **GATH-03** (`scripts/skills/gathering/collectDrops.js`) — **Fix `canRun`, speed clamping, and double movement calls**
  - In `canRun(ctx, args)`: check `ctx.sensors?.nearbyDrops?.length > 0` first, or perform a lightweight `dimension.getEntities({ type: "minecraft:item", location: ctx.bot.location, maxDistance: radius })` check so `canRun` returns `false` when no drops exist.
  - Clamp all `navigateTo` / `moveDirectTo` speeds to `1.0` (currently passes `1.1`) and remove redundant `moveDirectTo` calls after `navigateTo`.
  - Import `isEntityValid` from `primitives.js`.
  - **Acceptance:** AI cannot start `collectDrops` when no items are on the ground; speeds `<= 1.0`.

---

### Wave 2 — Lane E: Combat Skills
**Files:** `scripts/skills/combat/meleeEngage.js`, `scripts/skills/combat/rangedEngage.js`, `scripts/skills/combat/shieldGuard.js`, `scripts/skills/combat/huntAnimal.js`, `scripts/skills/combat/areaGuard.js`

- [ ] **COMB-01** (`scripts/skills/combat/meleeEngage.js`) — **LOS check, stall timeout, speed clamping, shared helpers**
  - Import `isEntityValid`, `isEntityAlive`, `equipBestWeapon`, `hasLineOfSight`, `navigateToEntity` from `primitives.js` (remove local duplicates).
  - Before calling `attackEntity`, verify `hasLineOfSight(ctx, target)`. If no LOS, treat as needing navigation instead of swinging into walls/fences.
  - Add a chase stall check (e.g. if `d > ATTACK_REACH` and no progress for 3 consecutive 25-tick windows, fail with `"target_unreachable"`).
  - Clamp all movement speeds to `1.0` (currently `1.2`) and remove redundant `moveDirectTo` calls.
  - **Acceptance:** Never swings forever through walls or chases unreachable mobs indefinitely; zero speed warnings.

- [ ] **COMB-02** (`scripts/skills/combat/rangedEngage.js`) — **LOS check, vertical arc aiming, terrain-safe kiting, speed clamping**
  - Import `isEntityValid`, `isEntityAlive`, `hasLineOfSight`, `findSurfaceY` from `primitives.js`.
  - Before drawing/releasing a shot, verify `hasLineOfSight(ctx, target)`. If blocked, reposition via `navigateTo` instead of wasting arrows into walls.
  - Compensate bow aim for gravity when `d > 6`: compute aim point `{ x: targetPos.x, y: targetPos.y + 1.0 + Math.min(2.2, (d * d) * 0.008), z: targetPos.z }` and call `lookAtPos(ctx, aimPos)` instead of flat `lookAtEntity(ctx, target)`.
  - Update `pickKitePoint()` to use `findSurfaceY` (keeping total checks `<= 24`) so kiting works on hills and avoids cliffs/lava.
  - Clamp all speeds to `1.0` (currently `1.15`). Remove redundant `moveDirectTo` after `navigateTo`.
  - **Acceptance:** Arrows hit targets at 10–15 blocks instead of hitting the ground; bot repositions around obstacles; speeds `<= 1.0`.

- [ ] **COMB-03** (`scripts/skills/combat/shieldGuard.js`) — **Shared helpers & clean LOS check**
  - Import `isEntityValid`, `isEntityAlive`, `hasLineOfSight` from `primitives.js`.
  - Only raise shield for threats with `hasLineOfSight(ctx, entity)` so a skeleton in a cave below doesn't freeze the bot in sneak mode on the surface.
  - **Acceptance:** Blocks visible skeletons/pillagers/creepers within 10 blocks; ignores underground/occluded threats.

- [ ] **COMB-04** (`scripts/skills/combat/huntAnimal.js`) — **Hazard-safe drop collection, speed clamping, stall check**
  - Import `isEntityValid`, `isEntityAlive`, `equipBestWeapon`, `getBlockSafe` from `primitives.js`.
  - In `findNearestDrop(ctx, anchorPos)`: check block at drop and `y - 0.5` for lava/fire/campfire/magma (budgeted `<= 24` checks) and skip hazardous drops.
  - Add a stall check in `hunt` phase (ignore mob and search another if bot moves `< 0.4` blocks across 3 windows while chasing).
  - Clamp all speeds to `1.0` (currently `1.2` / `1.1`) and remove redundant `moveDirectTo` calls.
  - **Acceptance:** Never walks into lava to loot porkchops; never hangs chasing a fenced-in animal; speeds `<= 1.0`.

- [ ] **COMB-05** (`scripts/skills/combat/areaGuard.js`) — **Terrain-adapted patrol points, ground check, LOS & speed clamping**
  - Import `isEntityValid`, `isEntityAlive`, `equipBestWeapon`, `findSurfaceY`, `hasLineOfSight` from `primitives.js`.
  - In `isWaypointSafe(ctx, pos)` (or `resolvePatrolWaypoint`): resolve surface height via `findSurfaceY(ctx.dimension, pos.x, Math.floor(pos.y), pos.z, 4)` and require solid non-hazard ground (`ground.isSolid`), preventing floating or buried waypoints.
  - Add `hasLineOfSight` check before melee swings during `engage` phase and a chase stall fallback back to `return_center`.
  - Clamp all speeds to `1.0` (currently `1.2`) and remove redundant `moveDirectTo` calls.
  - **Acceptance:** Patrols uneven terrain around `homePos` cleanly without getting stuck on hills/ravines or swinging through walls.

---

### Wave 2 — Lane F: Utility & Social Skills
**Files:** `scripts/skills/utility/virtualCraft.js`, `scripts/skills/utility/smeltItems.js`, `scripts/skills/utility/chestInteract.js`, `scripts/skills/utility/giveItem.js`, `scripts/skills/utility/trashCleanup.js`, `scripts/skills/utility/sleepInBed.js`, `scripts/skills/social/lookAndEmote.js`

- [ ] **UTIL-01** (`scripts/skills/utility/chestInteract.js`) — **Preserve item metadata, adjacent approach, memory caching**
  - In `transferSlot()`: replace `new ItemStack(item.typeId, take)` with `const stack = item.clone(); stack.amount = take;` so enchantments, durability, custom names, and lore are never destroyed.
  - Use `findAdjacentStandablePos(ctx, s.chestPos)` for navigation instead of pathing into the solid chest block.
  - Cache discovered `s.chestPos` into `ctx.memory.chestPos`; if cached `ctx.memory.chestPos` is no longer a chest block, clear `ctx.memory.chestPos = null` before scanning.
  - Reduce cold scan radius from `16` to `10` (Y range `3`) so an uncached scan finishes in ~4–5 seconds instead of 18+ seconds.
  - **Acceptance:** Enchanted tools/armor keep all enchantments and durability across deposit/withdraw; chest position is cached on discovery and cleared if broken.

- [ ] **UTIL-02** (`scripts/skills/utility/virtualCraft.js`) — **Prevent ingredient deletion, fix phantom table, cache `memory.tablePos`**
  - Check `ctx.memory?.tablePos` before running `TABLE_OFFSETS` scan; cache found/placed crafting table position into `ctx.memory.tablePos` (and clear it if broken). Reduce cold scan radius from `12` to `8`.
  - If `tryPlaceCraftingTable(ctx)` returns `null` (no valid adjacent air block), return `SkillResult.failed("cannot_place_table")` instead of crafting 3x3 items without a table.
  - Before consuming ingredients in `craft` phase, verify the bot has inventory space for `recipe.output` (either `emptySlots >= 1`, or an existing non-full stack of `recipe.output`, or consuming ingredients will free a slot). If `giveOrAddItem` still fails, spawn the crafted output at feet via `ctx.dimension.spawnItem` rather than silently deleting consumed ingredients.
  - Use `findAdjacentStandablePos(ctx, s.tablePos)` when navigating to an existing table.
  - **Acceptance:** Never deletes ingredients on full inventory; never crafts 3x3 recipes without a real table; caches `memory.tablePos`.

- [ ] **UTIL-03** (`scripts/skills/utility/smeltItems.js`) — **Adjacent approach, cache `memory.furnacePos`, preserve progress on interrupt**
  - Use `findAdjacentStandablePos(ctx, s.furnacePos)` for `move` phase.
  - Cache discovered `s.furnacePos` in `ctx.memory.furnacePos` and clear stale `ctx.memory.furnacePos = null` if broken. Reduce cold scan radius from `16` to `10` (Y range `3`).
  - Before finishing an item in `smelt` phase, if `giveOrAddItem` fails (inventory full), spawn the smelted output at feet via `ctx.dimension.spawnItem` instead of losing the smelted ingot/food.
  - **Acceptance:** Reliably approaches furnace, caches location, and never loses smelted items on full inventory.

- [ ] **UTIL-04** (`scripts/skills/utility/giveItem.js`) — **Drop exact requested count & speed clamp**
  - Replace the `dropSelectedItem()` loop with `dropItemExact(ctx, s.itemId, s.dropsTarget, { targetPos: player.location, throwDist: 1.8 })` from `primitives.js` so asking for `count: 3` drops exactly 3 items (preserving metadata) instead of 3 whole stacks.
  - Clamp `navigateTo` speed to `1.0` (currently `1.1`) and import `isEntityValid` from `primitives.js`.
  - **Acceptance:** Asking the NPC to give 3 oak logs from a stack of 64 drops exactly 3 logs toward the player and leaves 61 in inventory.

- [ ] **UTIL-05** (`scripts/skills/utility/trashCleanup.js`) — **Prevent immediate re-pickup of dropped trash**
  - Replace `dropSelectedItem()` / at-feet `spawnItem()` with `dropItemExact(ctx, item.typeId, dropCount, { throwDist: 2.8 })` so clutter spawns outside the bot's pickup radius (~1.5 blocks) along its look direction (preferring a clear air block).
  - After throwing clutter, optionally step 1.5 blocks backward or stop cleanly without walking forward into the dropped pile.
  - **Acceptance:** Bot drops clutter stacks and `emptySlots` actually increases to `>= TARGET_EMPTY_SLOTS` without vacuuming the items back up.

- [ ] **UTIL-06** (`scripts/skills/utility/sleepInBed.js`) — **Stop toggling out of bed, adjacent approach, cache `memory.bedPos`, hostile check**
  - Use `findAdjacentStandablePos(ctx, s.bedPos)` in `move` phase.
  - Cache found `s.bedPos` in `ctx.memory.bedPos` and clear `ctx.memory.bedPos = null` if bed is broken. Reduce cold scan radius from `20` to `12` (Y range `3`).
  - In `sleeping` phase: check `if (ctx.bot.isSleeping) return SkillResult.running();` before re-calling `interactBlockAt` so the bot never wakes itself up every 40 ticks.
  - If a hostile is within 8 blocks of the bed and interaction fails repeatedly (`interactAttempts >= 3`), return `SkillResult.failed("monsters_nearby")`.
  - **Acceptance:** Bot walks beside bed, sleeps without waking itself up, and fails cleanly with `monsters_nearby` if hostiles block sleep.

- [ ] **SOC-01** (`scripts/skills/social/lookAndEmote.js`) — **Use shared `isEntityValid` & prevent accidental hit**
  - Import `isEntityValid` from `primitives.js` (remove local duplicate).
  - Replace `ctx.bot.attack()` (which can actually punch a player standing within 3 blocks!) with a safe non-damaging wave/look animation (e.g., look slightly up/down or quick head nod + crouch twice; only call `attack()` if `dist(ctx.bot.location, target.location) > 3.5`).
  - **Acceptance:** Greeting a player standing right in front of the NPC never punches them.

---

### Wave 2 — Lane G: Entrypoint & AI Brain
**Files:** `scripts/main.js`, `scripts/ai/stateSerializer.js`, `scripts/ai/decisions.js`

- [ ] **MAIN-01** (`scripts/main.js`) — **Disconnect dead NPCs & share ally entity IDs**
  - In `world.afterEvents.entityDie`: when a tracked NPC dies, call `removeNpc(ctx)` (which calls `ctx.bot?.disconnect?.()`) instead of leaving the dead `SimulatedPlayer` connected as a ghost player.
  - Expose a shared `Set` of live NPC entity IDs (`allyEntityIds`) on `ctx.memory.allyEntityIds` (pointing to a single maintained `Set` updated on spawn/remove) so `selfDefense` never triggers friendly fire between NPCs.
  - Add `tablePos: null` to `ctx.memory` initialization in `createNpcContext()`.
  - **Acceptance:** Killing an NPC removes it cleanly from the server player list; NPCs do not retaliate against each other.

- [ ] **MAIN-02** (`scripts/main.js`) — **Make `scanHomeWorkstations` non-blocking & complete**
  - Refactor `scanHomeWorkstations(ctx, centerPos)` to run incrementally via `system.runJob(function* () { ... })` yielding every `<= 24` block reads instead of executing 845 synchronous reads in a single tick.
  - Recognize `minecraft:smoker`, `minecraft:lit_smoker`, `minecraft:lit_blast_furnace` for `furnacePos`, and `minecraft:crafting_table` for `tablePos`.
  - **Acceptance:** Running `/npc home` with 5+ NPCs causes zero tick spikes and detects beds, chests/barrels, all furnace types, and crafting tables.

- [ ] **MAIN-03** (`scripts/main.js`) — **Fix chat AI race conditions & direct player order authority**
  - Add per-NPC `ctx.memory.brainInFlight` guard (plus `ctx.memory.pendingChatTrigger`) in `runAiBrain` / `handlePlayerChat`. If a player sends a chat message while `runAiBrain` is already running for that NPC, save it as `pendingChatTrigger` and process it immediately after the current call finishes instead of running two overlapping LLM pipelines.
  - In `runAiBrain` Path B (FastChat): when `isChatTrigger` is `true` and `chatSkill` is an explicit valid skill returned by FastChat, start it even if `stage1.interruptCurrent.yes` was `false`, passing `{ source: "fast_chat", force: true, respectCriticalReflex: true }` (or check that the active skill is not `REFLEX_CRITICAL` before passing `force: true`).
  - Update `ARG_DEPENDENT_SKILLS` to also include `"followEntity"` and `"chestInteract"` when chat triggers require player/item argument extraction.
  - **Acceptance:** Rapid chat messages never race; saying "come here" or "chop wood" while the NPC is wandering/guarding executes the order instead of saying "Sure!" and ignoring it; never overrides active lava/creeper/low-HP escape.

- [ ] **AI-01** (`scripts/ai/stateSerializer.js`) — **Add compact position, hunger, equipment, and workstation context (within 180-token cap)**
  - Include compact fields in serialized state:
    - `pos`: `"x,y,z"` (rounded integers from `ctx.bot.location`)
    - `fd`: rounded `hunger/maxHunger` (when `< 20`)
    - `ws`: comma-separated known workstation flags (e.g. `"home,bed,chest,furnace,table"`) from `ctx.memory`
  - Add these optional fields to the progressive trimming cascade (Step 4) so the output remains strictly `<= 180` tokens.
  - **Acceptance:** `estimateTokens(serializeState(ctx)) <= 180` holds under worst-case inventory + chat + entities; AI knows which workstations exist before choosing utility skills.

- [ ] **AI-02** (`scripts/ai/decisions.js`) — **Fail over to `gemini-decision-1` on timeout**
  - In `callDecisionsModel()`: when `!response` (network error or timeout, `status: 0`), return `{ ok: false, status: 0, retryable: true, data: null }` so `evaluateDecisions()` retries once on `FALLBACK_DECISION_MODEL` (`gemini-decision-1`) with a short timeout (e.g., `Math.min(timeoutSec, 4)`).
  - **Acceptance:** Timeout on `gemini-decision-2` cleanly falls back to `gemini-decision-1` instead of immediately failing to wander fallback.

---

## 5. Lead Reviewer Sign-Off Gate

Before marking the milestone complete, the Lead Reviewer verifies:
- [ ] **GATE-01:** Zero syntax errors or broken ESM import paths across all modified files.
- [ ] **GATE-02:** Zero cross-skill imports (`scripts/skills/*` and `scripts/reflexes/*` only import `@minecraft/server`, `contracts.js`, `primitives.js`).
- [ ] **GATE-03:** Zero speeds `> 1.0` passed to any `SimulatedPlayer` movement API across the entire codebase.
- [ ] **GATE-04:** Every `tick()` block scan is bounded to `<= 24` reads/tick and accounts for `ctx.budget`.
- [ ] **GATE-05:** Live BDS smoke test passes: `/npc spawn`, follow player, chop tree by hand (60+ ticks without unstuck reset), mine exposed stone & pick up drops, take damage at full hunger (no eat loop), auto-equip armor mid-task (no reset), deposit/withdraw enchanted gear (metadata intact), give exact count `3`, drop trash without re-pickup, sleep at night without self-waking, kill NPC (no ghost player).

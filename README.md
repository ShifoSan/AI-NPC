# Smart NPC Bedrock (BDS) — Agent Rulebook

## Target Environment
- Minecraft Bedrock Dedicated Server (BDS) with Beta APIs enabled.
- Modules: `@minecraft/server`, `@minecraft/server-gametest`, `@minecraft/server-net`, `@minecraft/server-admin`.
- ES Modules (`.js`), zero external npm packages, no Node/browser globals (`fetch`, `setTimeout`, `Buffer`). Use `system.currentTick` for timers and `@minecraft/server-net` for HTTP.

## Hard Rules (Multi-Agent Isolation)
1. **Stay in your lane:** Only create or edit files inside the exact paths assigned in your task prompt. Never touch `scripts/core/contracts.js`, `scripts/core/primitives.js`, or `scripts/main.js`.
2. **Zero cross-skill imports:** A skill file MUST NOT import any other skill file. Only import from `@minecraft/server`, `../../core/contracts.js`, and `../../core/primitives.js`.
3. **Export format:** Every reflex and skill file exports a single `default` object created via `defineSkill(...)` from `contracts.js`.
4. **World coordinates everywhere:** Always pass world-space `Vector3` to `primitives.*`. Never manually convert GameTest-relative coordinates.
5. **Tick safety:** Never run unbounded block scans inside `tick()`. Cap block checks to `<= 24` blocks per tick using cursor/slice state stored on `ctx.skillState`.
6. **Fail gracefully:** Wrap world/entity reads in safe checks (chunks may unload, entities may die). Return `SkillResult.failed("short_reason")` when blocked so the AI router knows why.
7. **Clean code:** Keep comments short and practical. No boilerplate narration.

## AI Endpoint Reference (Agent 5 Only)
- Auth header: `x-goog-api-key` loaded via `secrets.get("GEMINI_API_KEY")`.
- Decisions API (Stage 1 triage): `POST https://generativelanguage.googleapis.com/v1beta/decisions`
  - Primary model: `gemini-decision-2` (fallback: `gemini-decision-1`).
  - Note: `gemini-decision-2` returns `noul` across `[0, 1]`; `gemini-decision-1` returns `[0.01, 0.99]`. Handle HTTP 400 safety blocks cleanly.
- Generative API (Stage 2 chat & planning): `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`
  - Fast chat/quick picks: `gemma-4-26b-a4b-it` (30 RPM / 16K TPM / 14K RPD)
  - Async look-ahead: `gemma-4-31b-it` (30 RPM / 16K TPM / 14K RPD)
  - Heavy planning: `gemini-3.5-flash-lite` (15 RPM / 250K TPM / 500 RPD)
  - Memory/squad summary: `gemini-3.1-flash-lite` (15 RPM / 250K TPM / 500 RPD)
  - Last-resort backup: `gemini-2.5-flash-lite` (10 RPM / 250K TPM / 20 RPD)
  - For Gemma 4 models, always set `generationConfig.thinkingConfig = { thinkingLevel: "MINIMAL" }` (never `include_thoughts: false`).

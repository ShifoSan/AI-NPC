import { system } from "@minecraft/server";
import { http, HttpRequest, HttpHeader, HttpRequestMethod } from "@minecraft/server-net";
import { secrets } from "@minecraft/server-admin";

const GENERATE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";

const TICKS_PER_SECOND = 20;
const TICKS_PER_MINUTE = 1200;
const TICKS_PER_DAY = 1728000;

const DEFAULT_TIMEOUT_SEC = 10;
const DEFAULT_MAX_WAIT_TICKS = 200; // 10s max wait in queue
const DEFAULT_429_COOLDOWN_TICKS = 600; // 30s
const DEFAULT_5XX_COOLDOWN_TICKS = 200; // 10s
const MAX_QUEUE_SIZE = 24;
const MAX_CONCURRENCY = 2;

export const FAILOVER_CHAINS = Object.freeze({
  fast_chat: Object.freeze([
    "gemma-4-26b-a4b-it",
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash-lite"
  ]),
  look_ahead: Object.freeze([
    "gemma-4-31b-it",
    "gemma-4-26b-a4b-it",
    "gemini-3.1-flash-lite"
  ]),
  heavy_plan: Object.freeze([
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-2.5-flash-lite"
  ]),
  memory_summary: Object.freeze([
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash-lite"
  ])
});

export const MODEL_QUOTAS = Object.freeze({
  "gemma-4-26b-a4b-it": Object.freeze({
    rpm: 30,
    tpm: 16000,
    rpd: 14000,
    minGapTicks: 40, // 2.0s spacing
    isGemma4: true
  }),
  "gemma-4-31b-it": Object.freeze({
    rpm: 30,
    tpm: 16000,
    rpd: 14000,
    minGapTicks: 40, // 2.0s spacing
    isGemma4: true
  }),
  "gemini-3.5-flash-lite": Object.freeze({
    rpm: 15,
    tpm: 250000,
    rpd: 500,
    minGapTicks: 80, // 4.0s spacing
    isGemma4: false
  }),
  "gemini-3.1-flash-lite": Object.freeze({
    rpm: 15,
    tpm: 250000,
    rpd: 500,
    minGapTicks: 80, // 4.0s spacing
    isGemma4: false
  }),
  "gemini-2.5-flash-lite": Object.freeze({
    rpm: 10,
    tpm: 250000,
    rpd: 20,
    minGapTicks: 120, // 6.0s spacing
    isGemma4: false
  })
});

export const LANE_PRIORITY = Object.freeze({
  fast_chat: 100,
  heavy_plan: 60,
  memory_summary: 40,
  look_ahead: 20
});

function currentTickSafe() {
  try {
    return system.currentTick ?? 0;
  } catch {
    return 0;
  }
}

function getApiKey() {
  try {
    return secrets.get("GEMINI_API_KEY") ?? null;
  } catch {
    return null;
  }
}

const modelState = new Map();
for (const modelId of Object.keys(MODEL_QUOTAS)) {
  modelState.set(modelId, {
    minuteWindow: [], // Array<{ tick: number, tokens: number }>
    dayStartTick: currentTickSafe(),
    rpdCount: 0,
    lastRequestTick: -999999,
    cooldownUntilTick: 0
  });
}

function pruneCounters(modelId, now) {
  const st = modelState.get(modelId);
  if (!st) return null;

  const cutoff = now - TICKS_PER_MINUTE;
  while (st.minuteWindow.length > 0 && st.minuteWindow[0].tick <= cutoff) {
    st.minuteWindow.shift();
  }

  if (now - st.dayStartTick >= TICKS_PER_DAY) {
    st.dayStartTick = now;
    st.rpdCount = 0;
  }
  return st;
}

function getMinuteTokens(st) {
  let sum = 0;
  for (let i = 0; i < st.minuteWindow.length; i++) {
    sum += st.minuteWindow[i].tokens;
  }
  return sum;
}

function estimatePromptTokens(job) {
  if (typeof job.estimatedTokens === "number" && job.estimatedTokens > 0) {
    return job.estimatedTokens;
  }
  let chars = 0;
  if (typeof job.systemInstruction === "string") chars += job.systemInstruction.length;
  if (typeof job.prompt === "string") chars += job.prompt.length;
  if (Array.isArray(job.contents)) {
    try {
      chars += JSON.stringify(job.contents).length;
    } catch {}
  }
  return Math.max(64, Math.ceil(chars / 3.5) + 128);
}

/**
 * Returns 0 if model can be called right now, Infinity if daily quota exhausted,
 * or the number of ticks until it becomes eligible again.
 */
function ticksUntilModelReady(modelId, now, estTokens) {
  const quota = MODEL_QUOTAS[modelId];
  const st = pruneCounters(modelId, now);
  if (!quota || !st) return Infinity;

  if (st.rpdCount >= quota.rpd) return Infinity;

  let wait = 0;

  if (now < st.cooldownUntilTick) {
    wait = Math.max(wait, st.cooldownUntilTick - now);
  }

  const gapReadyTick = st.lastRequestTick + quota.minGapTicks;
  if (now < gapReadyTick) {
    wait = Math.max(wait, gapReadyTick - now);
  }

  if (st.minuteWindow.length >= quota.rpm && st.minuteWindow.length > 0) {
    const oldestExpiry = st.minuteWindow[0].tick + TICKS_PER_MINUTE + 1;
    wait = Math.max(wait, oldestExpiry - now);
  }

  if (getMinuteTokens(st) + estTokens > quota.tpm && st.minuteWindow.length > 0) {
    const oldestExpiry = st.minuteWindow[0].tick + TICKS_PER_MINUTE + 1;
    wait = Math.max(wait, oldestExpiry - now);
  }

  return Math.max(0, wait);
}

function recordModelDispatch(modelId, now, estTokens) {
  const st = pruneCounters(modelId, now);
  if (!st) return null;
  const entry = { tick: now, tokens: estTokens };
  st.minuteWindow.push(entry);
  st.rpdCount += 1;
  st.lastRequestTick = now;
  return entry;
}

function applyModelCooldown(modelId, now, ticks) {
  const st = modelState.get(modelId);
  if (!st) return;
  st.cooldownUntilTick = Math.max(st.cooldownUntilTick, now + ticks);
}

function parseRetryAfterTicks(headers) {
  if (!Array.isArray(headers)) return null;
  for (const h of headers) {
    const key = String(h?.key ?? "").toLowerCase();
    if (key !== "retry-after") continue;
    const secs = Number(h?.value);
    if (!Number.isNaN(secs) && secs > 0) {
      return Math.min(secs * TICKS_PER_SECOND, 2400); // cap at 120s
    }
  }
  return null;
}

function buildGeneratePayload(modelId, job) {
  const contents = Array.isArray(job.contents)
    ? job.contents
    : [{ role: "user", parts: [{ text: String(job.prompt ?? "") }] }];

  const generationConfig = { ...(job.generationConfig ?? {}) };
  generationConfig.responseMimeType = "application/json";

  if (job.responseSchema) {
    generationConfig.responseSchema = job.responseSchema;
  }

  const isGemma4 = Boolean(MODEL_QUOTAS[modelId]?.isGemma4 || modelId.startsWith("gemma-4-"));
  if (isGemma4) {
    // Gemma 4 requires thinkingLevel: "MINIMAL" (never include_thoughts: false).
    generationConfig.thinkingConfig = { thinkingLevel: "MINIMAL" };
  } else if (generationConfig.thinkingConfig) {
    const tc = { ...generationConfig.thinkingConfig };
    delete tc.include_thoughts;
    if (modelId.startsWith("gemini-2.5-")) {
      delete tc.thinkingLevel;
    }
    if (Object.keys(tc).length > 0) {
      generationConfig.thinkingConfig = tc;
    } else {
      delete generationConfig.thinkingConfig;
    }
  }

  const payload = { contents, generationConfig };

  if (typeof job.systemInstruction === "string" && job.systemInstruction.trim()) {
    payload.systemInstruction = {
      parts: [{ text: job.systemInstruction.trim() }]
    };
  } else if (job.systemInstruction && typeof job.systemInstruction === "object") {
    payload.systemInstruction = job.systemInstruction;
  }

  return payload;
}

function requestWithTimeout(req, timeoutSec) {
  const timeoutTicks = Math.max(1, Math.ceil(timeoutSec * TICKS_PER_SECOND));
  return new Promise((resolve) => {
    let settled = false;
    let timerId = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timerId !== null) {
        try {
          system.clearRun(timerId);
        } catch {}
      }
      resolve(value);
    };

    try {
      timerId = system.runTimeout(() => finish(null), timeoutTicks);
    } catch {
      timerId = null;
    }

    try {
      http
        .request(req)
        .then((res) => finish(res ?? null))
        .catch(() => finish(null));
    } catch {
      finish(null);
    }
  });
}

function parseJsonResponseText(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {}

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }
  return null;
}

function extractCandidateText(bodyJson) {
  const parts = bodyJson?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  const chunks = [];
  for (const part of parts) {
    if (part?.thought) continue;
    if (typeof part?.text === "string") chunks.push(part.text);
  }
  return chunks.join("");
}

async function callGenerateContent(modelId, job, apiKey) {
  const url = `${GENERATE_BASE_URL}/${modelId}:generateContent`;
  const timeoutSec = job.timeoutSec ?? DEFAULT_TIMEOUT_SEC;

  const req = new HttpRequest(url);
  req.method = HttpRequestMethod.Post;
  req.timeout = timeoutSec;
  req.headers = [
    new HttpHeader("Content-Type", "application/json"),
    new HttpHeader("x-goog-api-key", apiKey)
  ];
  req.body = JSON.stringify(buildGeneratePayload(modelId, job));

  const res = await requestWithTimeout(req, timeoutSec);
  const now = currentTickSafe();

  if (!res) {
    applyModelCooldown(modelId, now, DEFAULT_5XX_COOLDOWN_TICKS);
    return { ok: false, retryable: true, status: 0 };
  }

  const status = res.status ?? 0;
  if (status === 429) {
    const retryTicks = parseRetryAfterTicks(res.headers) ?? DEFAULT_429_COOLDOWN_TICKS;
    applyModelCooldown(modelId, now, retryTicks);
    return { ok: false, retryable: true, status };
  }
  if (status >= 500 && status <= 599) {
    applyModelCooldown(modelId, now, DEFAULT_5XX_COOLDOWN_TICKS);
    return { ok: false, retryable: true, status };
  }
  if (status < 200 || status >= 300) {
    // 400 safety block / invalid argument or 401/403 auth error: fail cleanly.
    return { ok: false, retryable: false, status };
  }

  let parsedBody;
  try {
    parsedBody = JSON.parse(res.body);
  } catch {
    return { ok: false, retryable: true, status };
  }

  if (parsedBody?.promptFeedback?.blockReason) {
    return { ok: false, retryable: false, status };
  }

  const rawText = extractCandidateText(parsedBody);
  const data = parseJsonResponseText(rawText);
  if (data === null) {
    return { ok: false, retryable: true, status };
  }

  return {
    ok: true,
    retryable: false,
    status,
    result: {
      model: modelId,
      lane: job.lane,
      data,
      rawText,
      usage: parsedBody.usageMetadata ?? null
    }
  };
}

const jobQueue = [];
let inFlightCount = 0;
let wakeTimerId = null;

function sortQueue() {
  jobQueue.sort((a, b) => b.priority - a.priority || a.enqueuedTick - b.enqueuedTick);
}

function scheduleWake(delayTicks) {
  const ticks = Math.max(1, Math.ceil(delayTicks));
  if (wakeTimerId !== null) {
    try {
      system.clearRun(wakeTimerId);
    } catch {}
    wakeTimerId = null;
  }
  try {
    wakeTimerId = system.runTimeout(() => {
      wakeTimerId = null;
      pumpQueue();
    }, ticks);
  } catch {
    wakeTimerId = null;
  }
}

function getReservedModelsForHighPriority(now) {
  // Prevent background look_ahead jobs from consuming a model needed by a waiting player-chat job.
  const reserved = new Set();
  for (const j of jobQueue) {
    if (j.priority >= LANE_PRIORITY.fast_chat) {
      for (const m of j.chain) {
        if (ticksUntilModelReady(m, now, j.estTokens) < Infinity) {
          reserved.add(m);
        }
      }
    }
  }
  return reserved;
}

function findNextDispatchableJob(now) {
  const reserved = getReservedModelsForHighPriority(now);
  let minWait = Infinity;

  for (let i = 0; i < jobQueue.length; i++) {
    const job = jobQueue[i];
    const isBackground = job.priority < LANE_PRIORITY.fast_chat;
    let jobMinWait = Infinity;

    for (const modelId of job.chain) {
      if (job.tried.has(modelId)) continue;
      if (isBackground && reserved.has(modelId)) {
        jobMinWait = Math.min(jobMinWait, 20);
        continue;
      }
      const wait = ticksUntilModelReady(modelId, now, job.estTokens);
      if (wait === 0) {
        return { index: i, modelId, minWait: 0 };
      }
      if (wait < jobMinWait) jobMinWait = wait;
    }

    if (jobMinWait === Infinity) {
      // Every remaining model in this job's chain is RPD-exhausted.
      jobQueue.splice(i, 1);
      job.resolve(null);
      i--;
      continue;
    }

    if (jobMinWait < minWait) minWait = jobMinWait;
  }

  return { index: -1, modelId: null, minWait };
}

async function runJobOnModel(job, initialModelId) {
  inFlightCount++;
  try {
    const apiKey = getApiKey();
    if (!apiKey) {
      job.resolve(null);
      return;
    }

    let candidate = initialModelId;
    while (candidate) {
      const now = currentTickSafe();
      job.tried.add(candidate);
      const ledgerEntry = recordModelDispatch(candidate, now, job.estTokens);

      const attempt = await callGenerateContent(candidate, job, apiKey);
      if (attempt.ok) {
        if (ledgerEntry && typeof attempt.result.usage?.totalTokenCount === "number") {
          ledgerEntry.tokens = attempt.result.usage.totalTokenCount;
        }
        job.resolve(attempt.result);
        return;
      }

      if (!attempt.retryable) {
        job.resolve(null);
        return;
      }

      // Fail over immediately to the next ready model in the chain.
      const afterTick = currentTickSafe();
      candidate = null;
      let anyPending = false;
      for (const nextModel of job.chain) {
        if (job.tried.has(nextModel)) continue;
        const wait = ticksUntilModelReady(nextModel, afterTick, job.estTokens);
        if (wait === 0) {
          candidate = nextModel;
          break;
        }
        if (wait < Infinity) anyPending = true;
      }

      // If remaining fallback models are only briefly cooling down and job hasn't expired, re-queue.
      if (!candidate && anyPending && afterTick < job.deadlineTick) {
        jobQueue.push(job);
        sortQueue();
        return;
      }
    }

    job.resolve(null);
  } catch {
    job.resolve(null);
  } finally {
    inFlightCount--;
    pumpQueue();
  }
}

function pumpQueue() {
  const now = currentTickSafe();

  // Drop expired jobs cleanly.
  for (let i = jobQueue.length - 1; i >= 0; i--) {
    if (now > jobQueue[i].deadlineTick) {
      const [expired] = jobQueue.splice(i, 1);
      expired.resolve(null);
    }
  }

  while (inFlightCount < MAX_CONCURRENCY && jobQueue.length > 0) {
    sortQueue();
    const pick = findNextDispatchableJob(now);
    if (pick.index === -1) {
      if (pick.minWait < Infinity && jobQueue.length > 0) {
        scheduleWake(pick.minWait);
      }
      return;
    }
    const [job] = jobQueue.splice(pick.index, 1);
    runJobOnModel(job, pick.modelId);
  }
}

/**
 * Enqueues a Stage 2 generateContent job onto the prioritized failover router.
 * Always requests JSON output and enforces Gemma 4 MINIMAL thinkingConfig.
 */
export function enqueueJob(opts = {}) {
  const lane = opts.lane ?? "fast_chat";
  const chain = FAILOVER_CHAINS[lane];
  if (!chain) return Promise.resolve(null);

  if (!getApiKey()) return Promise.resolve(null);

  const now = currentTickSafe();
  const basePriority = LANE_PRIORITY[lane] ?? LANE_PRIORITY.look_ahead;
  const priority =
    typeof opts.priority === "number"
      ? opts.priority
      : opts.isPlayerChat
        ? Math.max(basePriority, LANE_PRIORITY.fast_chat)
        : basePriority;

  return new Promise((resolve) => {
    // Coalesce stale background look_ahead jobs for the same NPC.
    if (lane === "look_ahead" && opts.npcId) {
      for (let i = jobQueue.length - 1; i >= 0; i--) {
        if (jobQueue[i].lane === "look_ahead" && jobQueue[i].npcId === opts.npcId) {
          const [stale] = jobQueue.splice(i, 1);
          stale.resolve(null);
        }
      }
    }

    if (jobQueue.length >= MAX_QUEUE_SIZE) {
      sortQueue();
      const lowest = jobQueue[jobQueue.length - 1];
      if (!lowest || priority <= lowest.priority) {
        resolve(null);
        return;
      }
      jobQueue.pop();
      lowest.resolve(null);
    }

    const job = {
      lane,
      chain,
      priority,
      npcId: opts.npcId ?? null,
      prompt: opts.prompt ?? "",
      contents: opts.contents ?? null,
      systemInstruction: opts.systemInstruction ?? null,
      generationConfig: opts.generationConfig ?? null,
      responseSchema: opts.responseSchema ?? null,
      timeoutSec: opts.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
      enqueuedTick: now,
      deadlineTick: now + (opts.maxWaitTicks ?? DEFAULT_MAX_WAIT_TICKS),
      estTokens: estimatePromptTokens(opts),
      tried: new Set(),
      resolve
    };

    jobQueue.push(job);
    sortQueue();
    pumpQueue();
  });
}

export function requestFastChat(opts = {}) {
  return enqueueJob({ ...opts, lane: "fast_chat", isPlayerChat: true });
}

export function requestLookAhead(opts = {}) {
  return enqueueJob({ ...opts, lane: "look_ahead" });
}

export function requestHeavyPlan(opts = {}) {
  return enqueueJob({ ...opts, lane: "heavy_plan" });
}

export function requestMemorySummary(opts = {}) {
  return enqueueJob({ ...opts, lane: "memory_summary" });
}

export function getRouterStats() {
  const now = currentTickSafe();
  const models = {};
  for (const [modelId, quota] of Object.entries(MODEL_QUOTAS)) {
    const st = pruneCounters(modelId, now);
    models[modelId] = {
      rpmUsed: st.minuteWindow.length,
      rpmLimit: quota.rpm,
      tpmUsed: getMinuteTokens(st),
      tpmLimit: quota.tpm,
      rpdUsed: st.rpdCount,
      rpdLimit: quota.rpd,
      cooldownTicksRemaining: Math.max(0, st.cooldownUntilTick - now)
    };
  }
  return {
    queued: jobQueue.length,
    inFlight: inFlightCount,
    models
  };
}

export function clearQueue() {
  while (jobQueue.length > 0) {
    const job = jobQueue.pop();
    job.resolve(null);
  }
  if (wakeTimerId !== null) {
    try {
      system.clearRun(wakeTimerId);
    } catch {}
    wakeTimerId = null;
  }
}

export default enqueueJob;

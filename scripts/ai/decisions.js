import { system } from "@minecraft/server";
import { http, HttpRequest, HttpHeader, HttpRequestMethod } from "@minecraft/server-net";
import { secrets } from "@minecraft/server-admin";
import { serializeState } from "./stateSerializer.js";

const DECISIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const PRIMARY_DECISION_MODEL = "gemini-decision-2";
export const FALLBACK_DECISION_MODEL = "gemini-decision-1";

const TICKS_PER_SECOND = 20;
const TICKS_PER_MINUTE = 1200;
const DEFAULT_TIMEOUT_SEC = 5;
const MAX_CHOICE_OPTIONS = 255;

const DEFAULT_THRESHOLDS = Object.freeze({
  interruptCurrent: 0.65,
  shouldChat: 0.6,
  needsHeavyPlan: 0.7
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

class TickTokenBucket {
  constructor(capacity = 8, refillPerMinute = 30) {
    this.capacity = capacity;
    this.refillPerMinute = refillPerMinute;
    this.tokens = capacity;
    this.lastTick = currentTickSafe();
  }

  _refill(now) {
    if (now <= this.lastTick) return;
    const elapsed = now - this.lastTick;
    const added = (elapsed * this.refillPerMinute) / TICKS_PER_MINUTE;
    this.tokens = Math.min(this.capacity, this.tokens + added);
    this.lastTick = now;
  }

  tryConsume(cost = 1) {
    const now = currentTickSafe();
    this._refill(now);
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }

  configure({ capacity, refillPerMinute } = {}) {
    const now = currentTickSafe();
    this._refill(now);
    if (typeof capacity === "number" && capacity > 0) {
      this.capacity = capacity;
      this.tokens = Math.min(this.tokens, capacity);
    }
    if (typeof refillPerMinute === "number" && refillPerMinute > 0) {
      this.refillPerMinute = refillPerMinute;
    }
  }

  status() {
    const now = currentTickSafe();
    this._refill(now);
    return {
      tokens: Number(this.tokens.toFixed(2)),
      capacity: this.capacity,
      refillPerMinute: this.refillPerMinute
    };
  }
}

const decisionBucket = new TickTokenBucket(8, 30);

export function configureDecisionBucket(config) {
  decisionBucket.configure(config);
}

export function getDecisionBucketStatus() {
  return decisionBucket.status();
}

function sanitizeChoiceKey(key) {
  return String(key ?? "").trim().slice(0, 64);
}

function sanitizeDesc(desc) {
  return String(desc ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
}

/**
 * Normalizes a plain object map, Map, or array of defineSkill() objects into
 * a Decisions API choice criteria map { skillId: shortDescription }.
 */
export function buildSkillCriteria(skillMap) {
  const criteria = {};
  let count = 0;

  const addEntry = (id, desc) => {
    if (count >= MAX_CHOICE_OPTIONS) return;
    const key = sanitizeChoiceKey(id);
    if (!key || Object.prototype.hasOwnProperty.call(criteria, key)) return;
    criteria[key] = sanitizeDesc(desc);
    count++;
  };

  if (Array.isArray(skillMap)) {
    for (const skill of skillMap) {
      if (!skill || !skill.id) continue;
      addEntry(skill.id, skill.description || skill.id);
    }
  } else if (skillMap instanceof Map) {
    for (const [id, val] of skillMap.entries()) {
      if (typeof val === "string") addEntry(id, val);
      else if (val && typeof val === "object") addEntry(val.id ?? id, val.description || id);
    }
  } else if (skillMap && typeof skillMap === "object") {
    for (const [id, val] of Object.entries(skillMap)) {
      if (typeof val === "string") addEntry(id, val);
      else if (val && typeof val === "object") addEntry(val.id ?? id, val.description || id);
    }
  }

  return { criteria, count };
}

function buildQuestions(criteria, count) {
  const questions = {
    interrupt_current: {
      type: "noul",
      instructions:
        "Should the NPC interrupt its currently running skill right now to switch tasks?",
      criteria: {
        true_description:
          "A new player command, danger, repeated failure, or urgent need requires stopping the current skill immediately.",
        false_description:
          "No skill is running, or the current skill is progressing fine and should keep running."
      }
    },
    should_chat: {
      type: "noul",
      instructions:
        "Should the NPC send a brief chat message to nearby players right now?",
      criteria: {
        true_description:
          "A player recently addressed or asked the NPC something, or an important status/failure should be reported.",
        false_description:
          "No player expects a reply, or the NPC spoke recently and chatting would be spammy."
      }
    },
    needs_heavy_plan: {
      type: "noul",
      instructions:
        "Does the NPC need a multi-step strategic plan from a larger reasoning model right now?",
      criteria: {
        true_description:
          "Complex multi-step player request, crafting/resource dependency chain, or repeated failure needing recovery.",
        false_description:
          "Simple immediate action or routine skill choice that needs no multi-step plan."
      }
    }
  };

  // Decisions API requires 2..255 options for choice questions.
  if (count >= 2) {
    questions.next_skill = {
      type: "choice",
      instructions:
        "Based on the NPC state, HP, inventory, nearby entities, failures, time, and recent chat, which registered skill should run next?",
      criteria
    };
  } else if (count === 1) {
    const onlyKey = Object.keys(criteria)[0];
    const fallbackKey = onlyKey === "idle" ? "wait" : "idle";
    questions.next_skill = {
      type: "choice",
      instructions:
        "Based on the NPC state, HP, inventory, nearby entities, failures, time, and recent chat, which registered skill should run next?",
      criteria: {
        ...criteria,
        [fallbackKey]: "Wait and observe surroundings."
      }
    };
  }

  return questions;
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

async function callDecisionsModel(model, input, questions, apiKey, timeoutSec) {
  const req = new HttpRequest(DECISIONS_ENDPOINT);
  req.method = HttpRequestMethod.Post;
  req.timeout = timeoutSec;
  req.headers = [
    new HttpHeader("Content-Type", "application/json"),
    new HttpHeader("x-goog-api-key", apiKey)
  ];
  req.body = JSON.stringify({ model, input, questions });

  const response = await requestWithTimeout(req, timeoutSec);
  if (!response) {
    return { ok: false, status: 0, retryable: true, data: null };
  }

  const status = response.status ?? 0;
  // HTTP 400 includes safety blocks; return null cleanly without fallback.
  if (status === 400) {
    return { ok: false, status, retryable: false, safetyBlocked: true, data: null };
  }
  if (status === 429 || (status >= 500 && status <= 599)) {
    return { ok: false, status, retryable: true, data: null };
  }
  if (status < 200 || status >= 300) {
    return { ok: false, status, retryable: false, data: null };
  }

  try {
    const parsed = JSON.parse(response.body);
    if (!parsed || typeof parsed !== "object" || !parsed.answers) {
      return { ok: false, status, retryable: false, data: null };
    }
    return { ok: true, status, retryable: false, data: parsed };
  } catch {
    return { ok: false, status, retryable: false, data: null };
  }
}

function readNoul(answer, threshold) {
  const raw = typeof answer?.noul === "number" ? answer.noul : 0;
  const probability = Math.max(0, Math.min(1, raw));
  const confidence =
    typeof answer?.confidence === "number"
      ? answer.confidence
      : Math.max(probability, 1 - probability);
  return {
    probability,
    confidence,
    yes: probability >= threshold
  };
}

/**
 * Stage 1 triage: evaluates next_skill, interrupt_current, should_chat, and needs_heavy_plan
 * in a single Decisions API pass with gemini-decision-2 -> gemini-decision-1 failover.
 * Returns null cleanly on bucket limit, missing key, HTTP 400 safety block, timeout, or network error.
 */
export async function evaluateDecisions(stateOrCtx, skillMap, opts = {}) {
  const apiKey = getApiKey();
  if (!apiKey) return null;

  if (!opts.bypassBucket && !decisionBucket.tryConsume(1)) {
    return null;
  }

  const input =
    typeof stateOrCtx === "string"
      ? stateOrCtx
      : serializeState(stateOrCtx, opts.serializeOpts);

  if (!input) return null;

  const { criteria, count } = buildSkillCriteria(skillMap);
  const questions = buildQuestions(criteria, count);
  const timeoutSec = opts.timeoutSec ?? DEFAULT_TIMEOUT_SEC;

  let usedModel = PRIMARY_DECISION_MODEL;
  let result = await callDecisionsModel(usedModel, input, questions, apiKey, timeoutSec);

  if (!result.ok && result.retryable) {
    usedModel = FALLBACK_DECISION_MODEL;
    result = await callDecisionsModel(
      usedModel,
      input,
      questions,
      apiKey,
      Math.min(timeoutSec, 4)
    );
  }

  if (!result.ok || !result.data) return null;

  const answers = result.data.answers;
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds ?? {}) };
  const nextSkillAns = answers.next_skill;

  return {
    model: usedModel,
    nextSkill: {
      id: nextSkillAns?.choice ?? null,
      confidence: typeof nextSkillAns?.confidence === "number" ? nextSkillAns.confidence : 0,
      probabilities: nextSkillAns?.probabilities ?? {}
    },
    interruptCurrent: readNoul(answers.interrupt_current, thresholds.interruptCurrent),
    shouldChat: readNoul(answers.should_chat, thresholds.shouldChat),
    needsHeavyPlan: readNoul(answers.needs_heavy_plan, thresholds.needsHeavyPlan),
    answers,
    usage: result.data.usage ?? null
  };
}

export default evaluateDecisions;

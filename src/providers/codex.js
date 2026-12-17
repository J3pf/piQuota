/**
 * OpenAI Codex quota from a Pi OAuth access token.
 *
 * Endpoint: GET https://chatgpt.com/backend-api/wham/usage
 * Required headers: Bearer token, `chatgpt-account-id` (taken from the JWT claim
 * `https://api.openai.com/auth.chatgpt_account_id`) and the Codex originator.
 *
 * Windows: `rate_limit.primary_window` (5h) and `rate_limit.secondary_window`
 * (weekly), each `{ used_percent, limit_window_seconds, reset_after_seconds, reset_at }`.
 *
 * No refresh is attempted: OpenAI rotates the refresh token, so refreshing here
 * would invalidate the copy Pi has stored.
 */

import { createHash } from "node:crypto";
import {
  asRecord,
  buildWindow,
  clampPercent,
  degradedResult,
  displayIdentity,
  finiteNumber,
  parseReset,
  parseResetSeconds,
  SECONDS_EPOCH_CEILING,
  stringValue,
  windowFromSeconds,
} from "../model.js";
import { redact, requestJson } from "../http.js";
import { extractChatGptAccountId } from "../auth/jwt.js";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const RESET_CREDITS_MAX_TIMEOUT_MS = 4_000;
const MAX_MEMO_KEYS = 64;

/** @type {Set<string>} */
const defaultUnsupportedResetCredits = new Set();
/** @type {WeakMap<Function, Set<string>>} */
const scopedUnsupportedResetCredits = new WeakMap();

/**
 * @param {typeof fetch | undefined} fetchFn
 * @returns {Set<string>}
 */
function unsupportedCacheFor(fetchFn) {
  if (typeof fetchFn !== "function") return defaultUnsupportedResetCredits;
  let set = scopedUnsupportedResetCredits.get(fetchFn);
  if (!set) {
    set = new Set();
    scopedUnsupportedResetCredits.set(fetchFn, set);
  }
  return set;
}

/** @param {string} token */
function tokenKey(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/** Clear in-memory reset-credits 404/403 memoization (used by tests). */
export function clearCodexCache() {
  defaultUnsupportedResetCredits.clear();
}

/**
 * Normalize an ISO timestamp string or Unix epoch (seconds/ms) into an ISO
 * timestamp string. Rejects small relative numbers and arbitrary text.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function parseExpirationTimestamp(value) {
  const numeric = finiteNumber(value);
  if (numeric !== null) {
    if (numeric > 1e9) {
      const ms = numeric > SECONDS_EPOCH_CEILING ? numeric : numeric * 1000;
      const date = new Date(ms);
      return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    }
    return null;
  }
  const text = stringValue(value);
  if (!text) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Wrap a fetch function so an external `AbortSignal` immediately cancels the
 * underlying request and lets `requestJson` clear its internal timer.
 *
 * @param {typeof fetch | undefined} baseFetch
 * @param {AbortSignal} externalSignal
 * @returns {typeof fetch}
 */
function createAbortableFetch(baseFetch, externalSignal) {
  const fn = baseFetch ?? fetch;
  return (input, init = {}) => {
    const inner = init.signal;
    let signal = externalSignal;
    if (inner) {
      if (typeof AbortSignal.any === "function") {
        signal = AbortSignal.any([inner, externalSignal]);
      } else {
        const merged = new AbortController();
        const onAbort = () => merged.abort();
        if (inner.aborted || externalSignal.aborted) {
          merged.abort();
        } else {
          inner.addEventListener("abort", onAbort, { once: true });
          externalSignal.addEventListener("abort", onAbort, { once: true });
        }
        signal = merged.signal;
      }
    }
    const call = Promise.resolve().then(() => fn(input, { ...init, signal }));
    if (externalSignal.aborted) {
      call.catch(() => {});
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        call.catch(() => {});
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        reject(err);
      };
      externalSignal.addEventListener("abort", onAbort, { once: true });
      call.then(
        (res) => {
          externalSignal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        (err) => {
          externalSignal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  };
}

/**
 * Parse a Codex `/backend-api/wham/rate-limit-reset-credits` response into a
 * canonical `{ available, nextExpiresAt, expirations }` object, or `null` when
 * no credits are available or the body is unrecognized.
 *
 * @param {unknown} raw
 * @param {number} [now]
 * @returns {import("../model.js").ResetCredits | null}
 */
export function parseResetCredits(raw, now) {
  if (!raw || typeof raw !== "object") return null;

  const obj = Array.isArray(raw) ? null : asRecord(raw);
  if (obj?.available === false) return null;

  const hasNow = typeof now === "number" && Number.isFinite(now);
  /** @param {string | null} ts */
  const isExpired = (ts) => Boolean(ts && hasNow && Date.parse(ts) <= /** @type {number} */ (now));

  const rawItems = Array.isArray(raw)
    ? raw
    : Array.isArray(obj?.items)
      ? obj.items
      : Array.isArray(obj?.credits)
        ? obj.credits
        : Array.isArray(obj?.reset_credits)
          ? obj.reset_credits
          : null;

  /** @type {Set<string>} */
  const expirationSet = new Set();
  let activeItemsCount = /** @type {number | null} */ (null);

  if (rawItems) {
    let activeCount = 0;
    for (const entry of rawItems) {
      if (typeof entry === "string" || typeof entry === "number") {
        const ts = parseExpirationTimestamp(entry);
        if (ts && !isExpired(ts)) {
          expirationSet.add(ts);
          activeCount += 1;
        }
        continue;
      }
      const item = asRecord(entry);
      if (!item) continue;
      const status = (stringValue(item.status) ?? "").toLowerCase();
      const ts = parseExpirationTimestamp(item.expires_at ?? item.expiresAt ?? item.expiration);
      const consumed =
        item.used === true ||
        item.consumed === true ||
        item.available === false ||
        status === "used" ||
        status === "expired" ||
        status === "redeemed" ||
        status === "consumed" ||
        isExpired(ts);
      if (consumed) continue;
      activeCount += 1;
      if (ts) expirationSet.add(ts);
    }
    activeItemsCount = activeCount;
  }

  if (obj && Array.isArray(obj.expirations)) {
    for (const entry of obj.expirations) {
      const ts =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? parseExpirationTimestamp(
              /** @type {Record<string, unknown>} */ (entry).expires_at ??
                /** @type {Record<string, unknown>} */ (entry).expiresAt ??
                /** @type {Record<string, unknown>} */ (entry).expiration,
            )
          : parseExpirationTimestamp(entry);
      if (ts && !isExpired(ts)) expirationSet.add(ts);
    }
  }

  let explicitCount = /** @type {number | null} */ (null);
  if (obj) {
    for (const candidate of [
      obj.available,
      obj.available_credits,
      obj.availableCredits,
      obj.count,
      !Array.isArray(obj.credits) ? obj.credits : undefined,
    ]) {
      const n = finiteNumber(candidate);
      if (n !== null) {
        explicitCount = n;
        break;
      }
    }
  }

  const available =
    explicitCount !== null
      ? Math.floor(explicitCount)
      : activeItemsCount !== null
        ? activeItemsCount
        : obj && Array.isArray(obj.expirations)
          ? expirationSet.size
          : 0;

  if (!Number.isFinite(available) || available <= 0) return null;

  const expirations = [...expirationSet].sort((a, b) => Date.parse(a) - Date.parse(b));
  const rawExplicitNext = obj
    ? parseExpirationTimestamp(obj.next_expires_at ?? obj.nextExpiresAt ?? obj.expires_at ?? obj.expiresAt)
    : null;
  const explicitNext = rawExplicitNext && !isExpired(rawExplicitNext) ? rawExplicitNext : null;
  const nextExpiresAt = explicitNext ?? expirations[0] ?? null;

  return {
    available,
    nextExpiresAt,
    expirations,
  };
}

/**
 * @param {Record<string, unknown>} window
 * @param {string} fallbackId
 * @param {number} now
 * @param {{ id?: string, label?: string, env?: Record<string, string | undefined> }} [overrides]
 * @returns {import("../model.js").QuotaWindow | null}
 */
function windowFromRateLimit(window, fallbackId, now, overrides = {}) {
  const used = clampPercent(window.used_percent ?? window.usedPercent);
  if (used === null) return null;

  const rawWindowSeconds = finiteNumber(window.limit_window_seconds);
  const windowSeconds = rawWindowSeconds !== null && rawWindowSeconds > 0 ? rawWindowSeconds : null;
  const derived = windowSeconds !== null ? windowFromSeconds(windowSeconds) : null;
  const id = overrides.id ?? (derived ? derived.id : fallbackId);
  const label =
    overrides.label ??
    (derived
      ? derived.label
      : (fallbackId === "5h" ? "5h window" : "Weekly window"));

  const rawResetAt = finiteNumber(window.reset_at);
  const explicitReset = rawResetAt === 0
    ? { resetsAt: null, resetsInSec: null }
    : parseReset(window.reset_at, now);
  const resets = explicitReset.resetsAt !== null
    ? explicitReset
    : parseResetSeconds(window.reset_after_seconds, now);

  return buildWindow({
    id,
    label,
    usedPercent: used,
    resetsAt: resets.resetsAt,
    windowSeconds,
    now,
    env: overrides.env,
  });
}

/**
 * @param {import("../auth/pi-auth.js").PiCredential} credential
 * @param {{ now?: number, fetchFn?: typeof fetch, timeoutMs?: number, expiresInMin?: number | null, fetchResetCredits?: boolean, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<import("../model.js").QuotaResult>}
 */
export async function fetchQuota(credential, options = {}) {
  const now = options.now ?? Date.now();
  const accountId = credential.accountId ?? (credential.access ? extractChatGptAccountId(credential.access) : null);
  const base = {
    family: "codex",
    label: "Codex (Pi)",
    account: displayIdentity({ ...credential, accountId }),
    plan: credential.planType,
    source: credential.source,
    sourceKind: credential.sourceKind ?? "pi",
    expiresInMin: options.expiresInMin ?? null,
  };

  if (!credential.access) {
    return degradedResult({ ...base, error: "Pi store has no openai-codex access token; run /login openai-codex in Pi", now });
  }

  /** @type {Record<string, string>} */
  const headers = {
    Authorization: `Bearer ${credential.access}`,
    accept: "application/json",
    originator: "codex_cli_rs",
  };
  if (accountId) headers["chatgpt-account-id"] = accountId;

  const unsupported = unsupportedCacheFor(options.fetchFn);
  const memoKey = tokenKey(credential.access);
  const tokenKnownExpired = typeof options.expiresInMin === "number" && options.expiresInMin <= 0;
  const shouldFetchResetCredits =
    options.fetchResetCredits !== false && !tokenKnownExpired && !unsupported.has(memoKey);

  const fetchResetCreditsSafe = async (abortSignal) => {
    try {
      const creditsResponse = await requestJson(RESET_CREDITS_URL, {
        headers,
        fetchFn: createAbortableFetch(options.fetchFn, abortSignal),
        timeoutMs: Math.min(options.timeoutMs ?? 15_000, RESET_CREDITS_MAX_TIMEOUT_MS),
      });
      if (creditsResponse.ok) {
        return { credits: parseResetCredits(creditsResponse.body, now), status: creditsResponse.status };
      }
      return { credits: null, status: creditsResponse.status ?? null };
    } catch {
      // Non-fatal: missing/404/403/5xx/timeout/unmocked reset-credits must never degrade healthy quota.
      return { credits: null, status: null };
    }
  };

  const usagePromise = requestJson(USAGE_URL, { headers, fetchFn: options.fetchFn, timeoutMs: options.timeoutMs });
  const creditsAbort = shouldFetchResetCredits ? new AbortController() : null;
  const creditsPromise = creditsAbort ? fetchResetCreditsSafe(creditsAbort.signal) : null;

  const response = await usagePromise;

  if (!response.ok) {
    creditsAbort?.abort();
    const error = response.authError
      ? "Codex token expired or rejected; use any Codex model in Pi to refresh it"
      : `Codex usage request failed: ${response.error}`;
    return degradedResult({ ...base, error, now });
  }

  const body = asRecord(response.body) ?? {};
  const inlineResetCredits = parseResetCredits(body.reset_credits ?? body.resetCredits, now);
  /** @type {{ credits: import("../model.js").ResetCredits | null, status: number | null }} */
  let resetCreditsOutcome = { credits: null, status: null };
  if (inlineResetCredits) {
    creditsAbort?.abort();
  } else if (creditsPromise) {
    resetCreditsOutcome = await creditsPromise;
    if (resetCreditsOutcome.status === 404 || resetCreditsOutcome.status === 403) {
      if (unsupported.size >= MAX_MEMO_KEYS) {
        const oldest = unsupported.values().next().value;
        if (oldest !== undefined) unsupported.delete(oldest);
      }
      unsupported.add(memoKey);
    }
  }
  const remoteResetCredits = resetCreditsOutcome.credits;

  const rateLimit = asRecord(body.rate_limit) ?? {};
  const plan = stringValue(body.plan_type) ?? credential.planType ?? null;

  /** @type {import("../model.js").QuotaWindow[]} */
  const windows = [];
  const primary = asRecord(rateLimit.primary_window);
  const secondary = asRecord(rateLimit.secondary_window);
  if (primary) {
    const window = windowFromRateLimit(primary, "5h", now, { env: options.env });
    if (window) windows.push(window);
  }
  if (secondary) {
    const window = windowFromRateLimit(secondary, "weekly", now, { env: options.env });
    if (window) {
      const existingIds = new Set(windows.map((w) => w.id));
      if (existingIds.has(window.id)) {
        let suffix = 2;
        while (existingIds.has(`${window.id}-${suffix}`)) suffix += 1;
        windows.push({ ...window, id: `${window.id}-${suffix}` });
      } else {
        windows.push(window);
      }
    }
  }

  const codeReviewRateLimit = asRecord(body.code_review_rate_limit);
  const codeReviewPrimary = asRecord(codeReviewRateLimit?.primary_window);
  if (codeReviewPrimary) {
    const window = windowFromRateLimit(codeReviewPrimary, "code-review", now, {
      id: "code-review",
      label: "Code review",
      env: options.env,
    });
    if (window) windows.push(window);
  }

  if (Array.isArray(body.additional_rate_limits)) {
    const usedIds = new Set(windows.map((window) => window.id));
    for (const rawEntry of body.additional_rate_limits) {
      const entry = asRecord(rawEntry);
      if (!entry) continue;
      const rawName = stringValue(entry.limit_name) ?? stringValue(entry.name) ?? stringValue(entry.metered_feature);
      if (!rawName) continue;
      const safeName = redact(rawName);
      const slug = safeName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "limit";
      const extraRate = asRecord(entry.rate_limit) ?? entry;
      for (const [slot, fallbackId] of [
        ["primary_window", "5h"],
        ["secondary_window", "weekly"],
      ]) {
        const rawWin = asRecord(extraRate[slot]);
        if (!rawWin) continue;
        const rawWinSec = finiteNumber(rawWin.limit_window_seconds);
        const winSec = rawWinSec !== null && rawWinSec > 0 ? rawWinSec : null;
        const derived = winSec !== null ? windowFromSeconds(winSec) : { id: fallbackId, label: fallbackId };
        const kindTag =
          derived.id === "5h" || derived.id === "weekly" || derived.id === "monthly" ? derived.id : derived.label;
        let id = `extra-${slug}-${derived.id}`;
        if (usedIds.has(id)) {
          let suffix = 2;
          while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
          id = `${id}-${suffix}`;
        }
        const window = windowFromRateLimit(rawWin, fallbackId, now, {
          id,
          label: `${safeName} · ${kindTag}`,
          env: options.env,
        });
        if (window) {
          usedIds.add(id);
          windows.push(window);
        }
      }
    }
  }

  const credits = asRecord(body.credits);
  if (credits && credits.has_credits === true && credits.unlimited !== true) {
    const balance = finiteNumber(credits.balance);
    if (balance !== null && balance > 0) {
      windows.push(
        buildWindow({
          id: "credits",
          label: "Credits",
          usedPercent: null,
          remainingPercent: null,
          note: `${balance} credits available`,
          now,
        }),
      );
    }
  }

  if (windows.length === 0) {
    return degradedResult({
      ...base,
      plan,
      error: "Codex usage response had no primary/secondary window (API shape may have changed)",
      now,
    });
  }

  const resetCredits = inlineResetCredits ?? remoteResetCredits;

  return {
    ...base,
    plan,
    windows,
    ...(resetCredits ? { resetCredits } : {}),
    error: null,
    ok: true,
    provenance: "live-api",
    updatedAt: new Date(now).toISOString(),
  };
}

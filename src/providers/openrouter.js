/**
 * OpenRouter quota from Pi's `openrouter` API key (`auth.json`).
 *
 * Endpoint: GET https://openrouter.ai/api/v1/key
 * Optional fallback: GET https://openrouter.ai/api/v1/credits (when no per-key limit is set
 * and the key has credit-read permissions).
 */

import { createHash } from "node:crypto";

import {
  asRecord,
  buildWindow,
  calendarMonthSeconds,
  clampPercent,
  degradedResult,
  displayIdentity,
  finiteNumber,
  parseReset,
  remainingTimeoutMs,
  stringValue,
} from "../model.js";
import { requestJson } from "../http.js";

const KEY_URL = "https://openrouter.ai/api/v1/key";
const CREDITS_URL = "https://openrouter.ai/api/v1/credits";
const DEFAULT_TIMEOUT_MS = 15_000;
const CREDITS_MAX_TIMEOUT_MS = 4_000;
const MAX_KEY_META_ENTRIES = 64;

/** @type {Map<string, { hasLimit?: boolean, creditsForbidden?: boolean }>} */
const defaultKeyMetaCache = new Map();

/** @type {WeakMap<Function, Map<string, { hasLimit?: boolean, creditsForbidden?: boolean }>>} */
const scopedKeyMetaCaches = new WeakMap();

/**
 * @param {typeof fetch | undefined} fetchFn
 * @returns {Map<string, { hasLimit?: boolean, creditsForbidden?: boolean }>}
 */
function keyMetaCacheFor(fetchFn) {
  if (!fetchFn || fetchFn === fetch) return defaultKeyMetaCache;
  let scoped = scopedKeyMetaCaches.get(fetchFn);
  if (!scoped) {
    scoped = new Map();
    scopedKeyMetaCaches.set(fetchFn, scoped);
  }
  return scoped;
}

/**
 * Clear the in-memory OpenRouter per-key capability cache.
 *
 * @param {typeof fetch} [fetchFn]
 */
export function clearOpenRouterCache(fetchFn) {
  if (fetchFn && fetchFn !== fetch) {
    scopedKeyMetaCaches.delete(fetchFn);
    return;
  }
  defaultKeyMetaCache.clear();
}

/**
 * Parse OpenRouter's `limit_reset` field (`"daily"`, `"weekly"`, `"monthly"`,
 * or an explicit ISO/epoch reset timestamp) into canonical reset and window
 * semantics.
 *
 * @param {string | null} limitReset
 * @param {number} now
 * @returns {{ resetsAt: string | null, windowSeconds: number | null, labelSuffix: string | null }}
 */
function parseLimitReset(limitReset, now) {
  if (!limitReset) return { resetsAt: null, windowSeconds: null, labelSuffix: null };
  const normalized = limitReset.trim().toLowerCase();
  const d = new Date(now);
  if (normalized === "daily") {
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
    return { resetsAt: next.toISOString(), windowSeconds: 86_400, labelSuffix: "daily" };
  }
  if (normalized === "weekly") {
    // Next Monday 00:00:00 UTC.
    const daysUntilMonday = ((8 - d.getUTCDay()) % 7) || 7;
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysUntilMonday));
    return { resetsAt: next.toISOString(), windowSeconds: 7 * 86_400, labelSuffix: "weekly" };
  }
  if (normalized === "monthly") {
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    return { resetsAt: next.toISOString(), windowSeconds: calendarMonthSeconds(now), labelSuffix: "monthly" };
  }
  const explicit = parseReset(limitReset, now);
  return { resetsAt: explicit.resetsAt, windowSeconds: null, labelSuffix: null };
}

/**
 * Format a USD figure cleanly (e.g. "$4.25").
 *
 * @param {number} amount
 * @returns {string}
 */
function usd(amount) {
  return `$${amount.toFixed(2)}`;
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
 * @param {import("../auth/pi-auth.js").PiCredential} credential
 * @param {{ now?: number, fetchFn?: typeof fetch, timeoutMs?: number, deadlineMs?: number, expiresInMin?: number | null }} [options]
 * @returns {Promise<import("../model.js").QuotaResult>}
 */
export async function fetchQuota(credential, options = {}) {
  const now = options.now ?? Date.now();
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const deadlineMs =
    typeof options.deadlineMs === "number" && Number.isFinite(options.deadlineMs)
      ? options.deadlineMs
      : Date.now() + timeoutMs;
  const base = {
    family: "openrouter",
    label: credential.label ?? "OpenRouter (Pi)",
    account: displayIdentity(credential),
    source: credential.source,
    sourceKind: credential.sourceKind ?? "pi",
    expiresInMin: options.expiresInMin ?? null,
  };

  const token = stringValue(credential.key) ?? stringValue(credential.access);
  if (!token) {
    return degradedResult({
      ...base,
      error: "Pi store has no openrouter API key; configure openrouter in Pi",
      now,
    });
  }

  const headers = { Authorization: `Bearer ${token}` };
  const metaCache = keyMetaCacheFor(options.fetchFn);
  const metaKey = createHash("sha256").update(token).digest("hex");
  const cachedMeta = metaCache.get(metaKey);
  const skipParallelCredits = cachedMeta?.hasLimit === true || cachedMeta?.creditsForbidden === true;

  const keyBudgetMs = remainingTimeoutMs(deadlineMs, timeoutMs);
  if (keyBudgetMs <= 0) {
    return degradedResult({
      ...base,
      error: `OpenRouter key request failed: timed out after ${timeoutMs}ms`,
      now,
    });
  }

  const keyPromise = requestJson(KEY_URL, {
    headers,
    fetchFn: options.fetchFn,
    timeoutMs: keyBudgetMs,
  });

  const creditsAbort = !skipParallelCredits ? new AbortController() : null;
  const parallelCreditsBudgetMs = Math.min(keyBudgetMs, CREDITS_MAX_TIMEOUT_MS);
  const creditsPromise =
    creditsAbort && parallelCreditsBudgetMs > 0
      ? requestJson(CREDITS_URL, {
          headers,
          fetchFn: createAbortableFetch(options.fetchFn, creditsAbort.signal),
          timeoutMs: parallelCreditsBudgetMs,
        }).catch(() => null)
      : null;

  const keyResp = await keyPromise;

  if (!keyResp.ok) {
    creditsAbort?.abort();
    const error = keyResp.authError
      ? "OpenRouter API key rejected; check your openrouter key in Pi"
      : `OpenRouter key request failed: ${keyResp.error}`;
    return degradedResult({ ...base, error, now });
  }

  const keyBody = asRecord(keyResp.body) ?? {};
  const data = asRecord(keyBody.data) ?? keyBody;
  const limit = finiteNumber(data.limit);
  const limitRemaining = finiteNumber(data.limit_remaining);
  const usage = finiteNumber(data.usage);
  const usageMonthly = finiteNumber(data.usage_monthly);
  const usageWeekly = finiteNumber(data.usage_weekly);
  const usageDaily = finiteNumber(data.usage_daily);
  const isFreeTier = data.is_free_tier === true;
  const keyLabel = stringValue(data.label);
  const limitReset = stringValue(data.limit_reset);

  const nextMeta = { ...(cachedMeta ?? {}) };

  /** @type {import("../model.js").QuotaWindow[]} */
  const windows = [];
  /** @type {import("../model.js").QuotaSpend | null} */
  let spend = null;
  /** @type {import("../http.js").HttpResult | null} */
  let creditsResp = null;

  if (limit !== null && limit > 0) {
    creditsAbort?.abort();
    nextMeta.hasLimit = true;
    const resets = parseLimitReset(limitReset, now);
    const periodUsage =
      resets.labelSuffix === "daily"
        ? usageDaily
        : resets.labelSuffix === "weekly"
          ? usageWeekly
          : resets.labelSuffix === "monthly"
            ? usageMonthly
            : null;
    const fallbackUsed = periodUsage ?? usage ?? 0;
    const usedAmount = Math.round((limitRemaining !== null ? Math.max(0, limit - limitRemaining) : fallbackUsed) * 10000) / 10000;
    const usedPct = clampPercent((usedAmount / limit) * 100);
    spend = { amount: usedAmount, cap: limit, currency: "USD" };
    windows.push(
      buildWindow({
        id: "limit",
        label: resets.labelSuffix ? `Key limit (${resets.labelSuffix})` : "Key limit",
        usedPercent: usedPct,
        resetsAt: resets.resetsAt,
        windowSeconds: resets.windowSeconds,
        note: `${usd(usedAmount)} / ${usd(limit)}`,
        now,
      }),
    );
  } else {
    nextMeta.hasLimit = false;
    if (creditsPromise) {
      creditsResp = await creditsPromise;
    } else if (nextMeta.creditsForbidden !== true) {
      // If we previously skipped `/credits` because a limit was cached, fetch it now
      // within the shared deadline and 4s credits cap unless 403 is already memoized.
      const fallbackBudgetMs = Math.min(remainingTimeoutMs(deadlineMs, timeoutMs), CREDITS_MAX_TIMEOUT_MS);
      if (fallbackBudgetMs > 0) {
        creditsResp = await requestJson(CREDITS_URL, {
          headers,
          fetchFn: options.fetchFn,
          timeoutMs: fallbackBudgetMs,
        });
      }
    }
    if (creditsResp?.status === 403) {
      nextMeta.creditsForbidden = true;
    } else if (creditsResp?.ok) {
      nextMeta.creditsForbidden = false;
    }

    const creditsData = creditsResp?.ok ? asRecord(asRecord(creditsResp.body)?.data) : null;
    const totalCredits = creditsData ? finiteNumber(creditsData.total_credits) : null;
    const totalUsage = creditsData ? finiteNumber(creditsData.total_usage) : null;

    if (totalCredits !== null && totalCredits > 0 && totalUsage !== null) {
      const usedPct = clampPercent((totalUsage / totalCredits) * 100);
      spend = { amount: totalUsage, cap: totalCredits, currency: "USD" };
      windows.push(
        buildWindow({
          id: "credits",
          label: "Credits",
          usedPercent: usedPct,
          note: `${usd(totalUsage)} / ${usd(totalCredits)}`,
          now,
        }),
      );
    } else if (totalCredits !== null && totalCredits === 0 && totalUsage !== null) {
      spend = { amount: totalUsage, cap: 0, currency: "USD" };
      windows.push(
        buildWindow({
          id: "credits",
          label: "Credits",
          usedPercent: null,
          remainingPercent: null,
          note: `${usd(totalUsage)} / ${usd(totalCredits)}`,
          now,
        }),
      );
    } else if (usageMonthly !== null || usageWeekly !== null || usageDaily !== null || usage !== null) {
      const parts = [];
      if (usageDaily !== null) parts.push(`today ${usd(usageDaily)}`);
      if (usageWeekly !== null) parts.push(`7d ${usd(usageWeekly)}`);
      if (usageMonthly !== null) parts.push(`30d ${usd(usageMonthly)}`);
      else if (usage !== null) parts.push(`total ${usd(usage)}`);
      const spendAmount = usageMonthly ?? usage ?? usageWeekly ?? usageDaily;
      if (spendAmount !== null) {
        spend = { amount: spendAmount, cap: null, currency: "USD" };
      }
      windows.push(
        buildWindow({
          id: "spend",
          label: "Spend (no cap)",
          usedPercent: null,
          remainingPercent: null,
          note: parts.join(" · ") || "unlimited key",
          now,
        }),
      );
    }
  }

  if (!metaCache.has(metaKey) && metaCache.size >= MAX_KEY_META_ENTRIES) {
    const oldestKey = metaCache.keys().next().value;
    if (oldestKey !== undefined) metaCache.delete(oldestKey);
  }
  metaCache.set(metaKey, nextMeta);

  if (windows.length === 0) {
    return degradedResult({
      ...base,
      error: "OpenRouter response had no recognizable key limit or usage fields",
      now,
    });
  }

  return {
    ...base,
    account: keyLabel ?? base.account,
    plan: isFreeTier ? "free" : "paid",
    windows,
    error: null,
    ok: true,
    provenance: "live-api",
    ...(spend ? { spend } : {}),
    updatedAt: new Date(now).toISOString(),
  };
}

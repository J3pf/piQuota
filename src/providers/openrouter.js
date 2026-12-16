/**
 * OpenRouter quota from Pi's `openrouter` API key (`auth.json`).
 *
 * Endpoint: GET https://openrouter.ai/api/v1/key
 * Optional fallback: GET https://openrouter.ai/api/v1/credits (when no per-key limit is set
 * and the key has credit-read permissions).
 */

import { createHash } from "node:crypto";

import { buildWindow, clampPercent, degradedResult, displayIdentity, finiteNumber, parseReset, stringValue } from "../model.js";
import { requestJson } from "../http.js";

const KEY_URL = "https://openrouter.ai/api/v1/key";
const CREDITS_URL = "https://openrouter.ai/api/v1/credits";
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
    return { resetsAt: next.toISOString(), windowSeconds: 30 * 86_400, labelSuffix: "monthly" };
  }
  const explicit = parseReset(limitReset, now);
  return { resetsAt: explicit.resetsAt, windowSeconds: null, labelSuffix: null };
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function record(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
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
 * @param {import("../auth/pi-auth.js").PiCredential} credential
 * @param {{ now?: number, fetchFn?: typeof fetch, timeoutMs?: number, expiresInMin?: number | null }} [options]
 * @returns {Promise<import("../model.js").QuotaResult>}
 */
export async function fetchQuota(credential, options = {}) {
  const now = options.now ?? Date.now();
  const base = {
    family: "openrouter",
    label: credential.label ?? "OpenRouter (Pi)",
    account: displayIdentity(credential),
    source: credential.source,
    sourceKind: credential.sourceKind ?? "pi",
    expiresInMin: options.expiresInMin ?? null,
  };

  const token = stringValue(credential.key ?? credential.access);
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

  let keyResp;
  /** @type {import("../http.js").HttpResult | null} */
  let creditsResp = null;

  if (skipParallelCredits) {
    keyResp = await requestJson(KEY_URL, {
      headers,
      fetchFn: options.fetchFn,
      timeoutMs: options.timeoutMs,
    });
  } else {
    [keyResp, creditsResp] = await Promise.all([
      requestJson(KEY_URL, {
        headers,
        fetchFn: options.fetchFn,
        timeoutMs: options.timeoutMs,
      }),
      requestJson(CREDITS_URL, {
        headers,
        fetchFn: options.fetchFn,
        timeoutMs: options.timeoutMs,
      }),
    ]);
  }

  if (!keyResp.ok) {
    const error = keyResp.authError
      ? "OpenRouter API key rejected; check your openrouter key in Pi"
      : `OpenRouter key request failed: ${keyResp.error}`;
    return degradedResult({ ...base, error, now });
  }

  const keyBody = record(keyResp.body) ?? {};
  const data = record(keyBody.data) ?? keyBody;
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

  if (limit !== null && limit > 0) {
    nextMeta.hasLimit = true;
    const usedAmount = Math.round((limitRemaining !== null ? Math.max(0, limit - limitRemaining) : (usage ?? 0)) * 10000) / 10000;
    const usedPct = clampPercent((usedAmount / limit) * 100);
    const resets = parseLimitReset(limitReset, now);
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
    // If we previously skipped `/credits` because a limit was cached, fetch it now
    // unless `/credits` is already memoized as 403 Forbidden for this key.
    if (!creditsResp && nextMeta.creditsForbidden !== true) {
      creditsResp = await requestJson(CREDITS_URL, {
        headers,
        fetchFn: options.fetchFn,
        timeoutMs: options.timeoutMs,
      });
    }
    if (creditsResp?.status === 403) {
      nextMeta.creditsForbidden = true;
    } else if (creditsResp?.ok) {
      nextMeta.creditsForbidden = false;
    }

    const creditsData = creditsResp?.ok ? record(record(creditsResp.body)?.data) : null;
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

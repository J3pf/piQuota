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

import { buildWindow, clampPercent, degradedResult, displayIdentity, finiteNumber, parseReset, parseResetSeconds, stringValue, windowFromSeconds } from "../model.js";
import { redact, requestJson } from "../http.js";
import { extractChatGptAccountId } from "../auth/jwt.js";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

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
 * @param {Record<string, unknown>} window
 * @param {string} fallbackId
 * @param {number} now
 * @param {{ id?: string, label?: string }} [overrides]
 * @returns {import("../model.js").QuotaWindow | null}
 */
function windowFromRateLimit(window, fallbackId, now, overrides = {}) {
  const used = clampPercent(window.used_percent ?? window.usedPercent);
  if (used === null) return null;

  const windowSeconds = finiteNumber(window.limit_window_seconds);
  const derived = windowFromSeconds(windowSeconds);
  const id = overrides.id ?? (windowSeconds === null ? fallbackId : derived.id);
  const label =
    overrides.label ??
    (windowSeconds === null
      ? (fallbackId === "5h" ? "5h window" : "Weekly window")
      : derived.label);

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
  });
}

/**
 * @param {import("../auth/pi-auth.js").PiCredential} credential
 * @param {{ now?: number, fetchFn?: typeof fetch, timeoutMs?: number, expiresInMin?: number | null }} [options]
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

  const response = await requestJson(USAGE_URL, { headers, fetchFn: options.fetchFn, timeoutMs: options.timeoutMs });
  if (!response.ok) {
    const error = response.authError
      ? "Codex token expired or rejected; use any Codex model in Pi to refresh it"
      : `Codex usage request failed: ${response.error}`;
    return degradedResult({ ...base, error, now });
  }

  const body = record(response.body) ?? {};
  const rateLimit = record(body.rate_limit) ?? {};
  const plan = stringValue(body.plan_type) ?? credential.planType ?? null;

  /** @type {import("../model.js").QuotaWindow[]} */
  const windows = [];
  const primary = record(rateLimit.primary_window);
  const secondary = record(rateLimit.secondary_window);
  if (primary) {
    const window = windowFromRateLimit(primary, "5h", now);
    if (window) windows.push(window);
  }
  if (secondary) {
    const window = windowFromRateLimit(secondary, "weekly", now);
    if (window) windows.push(window);
  }

  const codeReviewRateLimit = record(body.code_review_rate_limit);
  const codeReviewPrimary = record(codeReviewRateLimit?.primary_window);
  if (codeReviewPrimary) {
    const window = windowFromRateLimit(codeReviewPrimary, "code-review", now, {
      id: "code-review",
      label: "Code review",
    });
    if (window) windows.push(window);
  }

  if (Array.isArray(body.additional_rate_limits)) {
    const usedIds = new Set(windows.map((window) => window.id));
    for (const rawEntry of body.additional_rate_limits) {
      const entry = record(rawEntry);
      if (!entry) continue;
      const rawName = stringValue(entry.limit_name) ?? stringValue(entry.name) ?? stringValue(entry.metered_feature);
      if (!rawName) continue;
      const safeName = redact(rawName);
      const slug = safeName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "limit";
      const extraRate = record(entry.rate_limit) ?? entry;
      for (const [slot, fallbackId] of [
        ["primary_window", "5h"],
        ["secondary_window", "weekly"],
      ]) {
        const rawWin = record(extraRate[slot]);
        if (!rawWin) continue;
        const winSec = finiteNumber(rawWin.limit_window_seconds);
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
        });
        if (window) {
          usedIds.add(id);
          windows.push(window);
        }
      }
    }
  }

  const credits = record(body.credits);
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

  return {
    ...base,
    plan,
    windows,
    error: null,
    ok: true,
    provenance: "live-api",
    updatedAt: new Date(now).toISOString(),
  };
}

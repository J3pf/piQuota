/**
 * Shared quota model.
 *
 * Every provider normalizes its own API response into `QuotaWindow[]` so the
 * terminal renderer, the Pi TUI extension and JSON consumers receive a single
 * canonical shape.
 */

import { createHash } from "node:crypto";

import { redact } from "./http.js";

/**
 * @typedef {Object} WindowPace
 * @property {number} elapsedPercent       Percent of the window elapsed (0-100, 1 decimal).
 * @property {number} deltaPercent         usedPercent - elapsedPercent (positive = burning ahead).
 * @property {"reserve" | "on-pace" | "deficit"} status
 * @property {number | null} runsOutInSec  Projected seconds until 100% exhaustion before reset, or null.
 * @property {boolean} lastsUntilReset     True when current burn rate is projected to last until reset.
 * @property {"workdays"} [mode]           Present when Mon-Fri work-days pacing was applied.
 */

/**
 * @typedef {Object} QuotaHistorySample
 * @property {number} ts                   Unix epoch milliseconds.
 * @property {number} used                 Consumed percentage (0-100).
 */

/**
 * @typedef {Object} QuotaWindow
 * @property {string} id                   Stable id, e.g. "5h", "weekly", "monthly".
 * @property {string} label                Human label, e.g. "5h window".
 * @property {number | null} usedPercent   Percent consumed (0-100).
 * @property {number | null} remainingPercent
 * @property {string | null} resetsAt      ISO timestamp.
 * @property {number | null} resetsInSec   Seconds until reset.
 * @property {number | null} windowSeconds Length of the window when known.
 * @property {string | null} note          Provider-specific extra context.
 * @property {WindowPace | null} [pace]    Computed burn-rate pace metadata, when derivable.
 * @property {string | null} [sparkline]   Compact Unicode sparkline of recent usage samples.
 * @property {number | null} [recentBurnPctPerHour]  Recent burn velocity in % per hour.
 * @property {QuotaHistorySample[]} [history]        Optional bounded numeric usage samples.
 */

/**
 * @typedef {Object} ResetCredits
 * @property {number} available            Count of available rate-limit reset credits.
 * @property {string | null} nextExpiresAt Earliest ISO expiration timestamp, if known.
 * @property {string[]} expirations        Sorted ISO expiration timestamps.
 */

/**
 * @typedef {Object} QuotaSpend
 * @property {number} amount
 * @property {number | null} cap
 * @property {string} currency
 */

/**
 * @typedef {Object} QuotaExtraUsage
 * @property {number} used
 * @property {number | null} limit
 * @property {string | null} currency
 * @property {number | null} utilization
 */

/**
 * @typedef {Object} ProviderIncident
 * @property {string} indicator
 * @property {string} description
 */

/**
 * @typedef {Object} QuotaResult
 * @property {string} family
 * @property {string} label
 * @property {string} account              Display identity (email or short id).
 * @property {string | null} plan
 * @property {QuotaWindow[]} windows
 * @property {string | null} error         Degradation message; null when healthy.
 * @property {boolean} ok
 * @property {string} updatedAt            ISO timestamp.
 * @property {string} source               Credential source description.
 * @property {"pi" | "claude-code" | "codex-cli" | "agy-cli"} [sourceKind]  Which kind of store produced it.
 * @property {"live-api" | "cli-usage" | "statusline" | "sticky-cache"} [provenance]  How the snapshot was obtained.
 * @property {number | null} [staleAgeSec] Age in seconds when served from sticky cache.
 * @property {QuotaSpend | null} [spend]   Structured pay-as-you-go / overage spend summary.
 * @property {{ amount: number, currency: string } | null} [balance]  Prepaid USD balance, when available.
 * @property {QuotaExtraUsage | null} [extraUsage]  Provider overage detail (e.g. Claude extra usage).
 * @property {ResetCredits | null} [resetCredits]   Available free rate-limit reset credits (e.g. Codex).
 * @property {ProviderIncident | null} [providerIncident]  Upstream statuspage incident when degraded.
 * @property {boolean} [notConfigured]     True when no credential exists for the family.
 * @property {string | null} [primaryWindowId]  Canonical window id representing this provider.
 * @property {string | null} [note]        Optional status note (e.g. sticky snapshot age).
 * @property {number | null} expiresInMin  Credential freshness, when known.
 */

/**
 * Clamp to the inclusive 0-100 percent range.
 *
 * A missing value stays missing: `Number(null)` is 0, and turning "no data" into
 * "0% used" would render as a full bar.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function clampPercent(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.min(100, Math.max(0, number));
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
export function finiteNumber(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function stringValue(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Narrow an unknown value to a plain non-array object record.
 *
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
export function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
}

/**
 * Epoch values below this are seconds, above are milliseconds.
 */
export const SECONDS_EPOCH_CEILING = 1e11;

/**
 * Compute remaining wall-clock timeout in milliseconds from a shared `deadlineMs`.
 *
 * Returns `fallbackMs` when `deadlineMs` is not finite, or
 * `Math.max(minMs, Math.floor(deadlineMs - Date.now()))` otherwise.
 *
 * @param {number | undefined} deadlineMs
 * @param {number} [fallbackMs=15000]
 * @param {number} [minMs=0]
 * @returns {number}
 */
export function remainingTimeoutMs(deadlineMs, fallbackMs = 15_000, minMs = 0) {
  if (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs)) {
    return typeof fallbackMs === "number" && Number.isFinite(fallbackMs) && fallbackMs > 0
      ? fallbackMs
      : 15_000;
  }
  const floor = typeof minMs === "number" && Number.isFinite(minMs) && minMs >= 0 ? minMs : 0;
  return Math.max(floor, Math.floor(deadlineMs - Date.now()));
}

/**
 * Exact duration in seconds of the UTC calendar month containing `now`.
 *
 * @param {number} [now]
 * @returns {number}
 */
export function calendarMonthSeconds(now = Date.now()) {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  return (Date.UTC(year, month + 1, 1) - Date.UTC(year, month, 1)) / 1000;
}

/**
 * Parse a reset value into an ISO timestamp plus a countdown.
 *
 * Accepts ISO strings, epoch seconds/ms numbers and explicit second counts.
 *
 * @param {unknown} value
 * @param {number} now
 * @returns {{ resetsAt: string | null, resetsInSec: number | null }}
 */
export function parseReset(value, now = Date.now()) {
  const numeric = finiteNumber(value);
  if (numeric !== null) {
    if (numeric > 1e9) {
      const ms = numeric > SECONDS_EPOCH_CEILING ? numeric : numeric * 1000;
      const date = new Date(ms);
      if (!Number.isFinite(date.getTime())) return { resetsAt: null, resetsInSec: null };
      return { resetsAt: date.toISOString(), resetsInSec: Math.max(0, Math.round((ms - now) / 1000)) };
    }
    if (numeric >= 0) {
      return parseResetSeconds(numeric, now);
    }
    return { resetsAt: null, resetsInSec: null };
  }
  const text = stringValue(value);
  if (text) {
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) {
      const date = new Date(parsed);
      if (Number.isFinite(date.getTime())) {
        return { resetsAt: date.toISOString(), resetsInSec: Math.max(0, Math.round((parsed - now) / 1000)) };
      }
    }
  }
  return { resetsAt: null, resetsInSec: null };
}

/**
 * Derive a reset timestamp purely from a remaining-seconds count.
 *
 * @param {unknown} seconds
 * @param {number} now
 * @returns {{ resetsAt: string | null, resetsInSec: number | null }}
 */
export function parseResetSeconds(seconds, now = Date.now()) {
  const numeric = finiteNumber(seconds);
  if (numeric === null || numeric < 0) return { resetsAt: null, resetsInSec: null };
  const rounded = Math.round(numeric);
  const date = new Date(now + rounded * 1000);
  if (!Number.isFinite(date.getTime())) return { resetsAt: null, resetsInSec: null };
  return { resetsAt: date.toISOString(), resetsInSec: rounded };
}

/**
 * Estimate total window duration in seconds for pace (burn-rate) comparison.
 *
 * @param {QuotaWindow | null | undefined} window
 * @param {number} [now]
 * @returns {number | null}
 */
export function inferWindowSeconds(window, now) {
  if (!window || typeof window !== "object") return null;
  const explicit = finiteNumber(window.windowSeconds);
  if (explicit !== null && explicit > 0) return explicit;
  const text = `${window.id ?? ""} ${window.label ?? ""}`;
  if (window.id === "daily" || /\bdaily\b|\b24-?h(?:our)?s?\b|\b1-?day\b/i.test(text)) {
    return 86_400;
  }
  if (window.id === "weekly" || /week|7d|7-day|seven[_\s-]?day|\bseven\b/i.test(text)) {
    return 7 * 86_400;
  }
  if (window.id === "monthly" || /month|30d|30-day|thirty/i.test(text)) {
    return typeof now === "number" && Number.isFinite(now) ? calendarMonthSeconds(now) : 30 * 86_400;
  }
  if (window.id === "5h" || /\b5-?h(?:our)?s?\b|session|\bfive[_\s-]?hour\b/i.test(text)) {
    return 5 * 3600;
  }
  const hourMatch = text.match(/\b(\d+)-?h(?:our)?s?\b/i);
  if (hourMatch) {
    const hours = Number(hourMatch[1]);
    if (Number.isFinite(hours) && hours > 0) return hours * 3600;
  }
  if (/\bhour(?:ly)?\b/i.test(text)) return 3600;
  return null;
}

const MS_PER_DAY = 86_400_000;
const WORKDAYS_MIN_WINDOW_SEC = 5 * 86_400;
const SPARKLINE_RE = /^[▁▂▃▄▅▆▇█]{1,64}$/;
const MAX_EXPORT_HISTORY_SAMPLES = 48;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTruthyFlag(value) {
  return typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim());
}

/**
 * Validate and normalize an ISO timestamp string, rejecting arbitrary text.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function sanitizeIsoTimestamp(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Count UTC Monday-Friday (`getUTCDay() >= 1 && <= 5`) seconds inside
 * `[startMs, endMs]`.
 *
 * @param {number} startMs
 * @param {number} endMs
 * @returns {number}
 */
export function workingSecondsBetween(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  const weekMs = 7 * MS_PER_DAY;
  const fullWeeks = Math.floor((endMs - startMs) / weekMs);
  let totalMs = fullWeeks * 5 * MS_PER_DAY;
  let cursor = startMs + fullWeeks * weekMs;
  while (cursor < endMs) {
    const dayStart = Math.floor(cursor / MS_PER_DAY) * MS_PER_DAY;
    const nextMidnight = dayStart + MS_PER_DAY;
    const segmentEnd = Math.min(endMs, nextMidnight);
    const utcDay = new Date(dayStart).getUTCDay();
    if (utcDay >= 1 && utcDay <= 5) {
      totalMs += segmentEnd - cursor;
    }
    cursor = segmentEnd;
  }
  return totalMs / 1000;
}

/**
 * Build a normalized `WindowPace` object from elapsed, total, and remaining
 * seconds (calendar or workdays).
 *
 * @param {number} usedPercent
 * @param {number} elapsedSec
 * @param {number} totalSec
 * @param {number} remainingSec
 * @param {"workdays"} [mode]
 * @returns {WindowPace}
 */
function buildPaceResult(usedPercent, elapsedSec, totalSec, remainingSec, mode) {
  const elapsedPercent = Math.round((elapsedSec / totalSec) * 1000) / 10;
  const deltaPercent = Math.round((usedPercent - elapsedPercent) * 10) / 10;
  const status = deltaPercent >= 5 ? "deficit" : deltaPercent <= -5 ? "reserve" : "on-pace";

  let lastsUntilReset = true;
  /** @type {number | null} */
  let runsOutInSec = null;

  if (usedPercent >= 100) {
    lastsUntilReset = false;
    runsOutInSec = 0;
  } else if (usedPercent >= 5 && elapsedPercent >= 5 && elapsedSec > 0) {
    const burnRatePerSec = usedPercent / elapsedSec;
    const projectedRemainingSec = Math.round((100 - usedPercent) / burnRatePerSec);
    lastsUntilReset = projectedRemainingSec >= remainingSec;
    runsOutInSec = lastsUntilReset ? null : Math.max(1, projectedRemainingSec);
  }

  return {
    elapsedPercent,
    deltaPercent,
    status,
    runsOutInSec,
    lastsUntilReset,
    ...(mode ? { mode } : {}),
  };
}

/**
 * Compute linear burn-rate pace and exhaustion ETA for one quota window.
 *
 * Suppresses noisy early-window exhaustion projections until at least 5% of
 * both the window duration and quota allowance have elapsed/been consumed.
 *
 * When `options.workdays` (or `PI_QUOTA_PACE_WORKDAYS`) is enabled for
 * multi-day windows (`>= 5 days`), elapsed and remaining fractions are
 * measured in UTC Monday-Friday working seconds instead of 7-day calendar time.
 *
 * @param {QuotaWindow | null | undefined} window
 * @param {number} [now]
 * @param {{ workdays?: boolean, env?: Record<string, string | undefined> }} [options]
 * @returns {WindowPace | null}
 */
export function computeWindowPace(window, now = Date.now(), options = {}) {
  if (!window || typeof window !== "object") return null;
  const rawUsed = clampPercent(window.usedPercent);
  const rawRemaining = clampPercent(window.remainingPercent);
  const usedPercent = rawUsed ?? (rawRemaining !== null ? 100 - rawRemaining : null);
  const totalSec = inferWindowSeconds(window, now);

  let resetsAtMs = null;
  if (window.resetsAt !== undefined && window.resetsAt !== null) {
    const parsed = Date.parse(String(window.resetsAt));
    if (Number.isFinite(parsed)) {
      resetsAtMs = parsed;
    } else {
      const fromReset = parseReset(window.resetsAt, now);
      if (fromReset.resetsAt !== null) {
        const parsedIso = Date.parse(fromReset.resetsAt);
        if (Number.isFinite(parsedIso)) resetsAtMs = parsedIso;
      }
    }
  }

  const resetsInSec =
    resetsAtMs !== null
      ? Math.max(0, Math.round((resetsAtMs - now) / 1000))
      : finiteNumber(window.resetsInSec);
  if (
    usedPercent === null ||
    totalSec === null ||
    totalSec <= 0 ||
    resetsInSec === null ||
    resetsInSec < 0 ||
    resetsInSec > totalSec + 60
  ) {
    return null;
  }

  const env = options?.env ?? process.env;
  const workdays =
    typeof options?.workdays === "boolean"
      ? options.workdays
      : isTruthyFlag(env?.PI_QUOTA_PACE_WORKDAYS);

  if (workdays && totalSec >= WORKDAYS_MIN_WINDOW_SEC) {
    const effectiveResetsAtMs = resetsAtMs ?? now + resetsInSec * 1000;
    const startMs = effectiveResetsAtMs - totalSec * 1000;
    const totalWorkSec = workingSecondsBetween(startMs, effectiveResetsAtMs);
    if (totalWorkSec > 0) {
      const elapsedWorkSec = workingSecondsBetween(startMs, Math.min(now, effectiveResetsAtMs));
      const remainingWorkSec = Math.max(0, totalWorkSec - elapsedWorkSec);
      return buildPaceResult(usedPercent, elapsedWorkSec, totalWorkSec, remainingWorkSec, "workdays");
    }
  }

  const elapsedSec = Math.max(0, totalSec - resetsInSec);
  return buildPaceResult(usedPercent, elapsedSec, totalSec, resetsInSec);
}

/**
 * Build a window from a used-percent value.
 *
 * @param {{
 *   id: string,
 *   label: string,
 *   usedPercent?: unknown,
 *   remainingPercent?: unknown,
 *   resetsAt?: unknown,
 *   resetsInSec?: unknown,
 *   windowSeconds?: unknown,
 *   note?: string | null,
 *   now?: number,
 *   workdays?: boolean,
 *   env?: Record<string, string | undefined>,
 * }} input
 * @returns {QuotaWindow}
 */
export function buildWindow(input) {
  const now = input.now ?? Date.now();
  let used = clampPercent(input.usedPercent);
  let remaining = clampPercent(input.remainingPercent);
  if (used === null && remaining !== null) {
    used = 100 - remaining;
  } else if (remaining === null && used !== null) {
    remaining = 100 - used;
  }

  let resets = { resetsAt: null, resetsInSec: null };
  if (input.resetsAt !== undefined && input.resetsAt !== null) {
    resets = parseReset(input.resetsAt, now);
  }
  if (resets.resetsAt === null && input.resetsInSec !== undefined && input.resetsInSec !== null) {
    resets = parseResetSeconds(input.resetsInSec, now);
  }

  const win = {
    id: input.id,
    label: input.label,
    usedPercent: used,
    remainingPercent: remaining,
    resetsAt: resets.resetsAt,
    resetsInSec: resets.resetsInSec,
    windowSeconds: finiteNumber(input.windowSeconds),
    note: input.note ?? null,
  };
  return {
    ...win,
    pace: computeWindowPace(win, now, { workdays: input.workdays, env: input.env }),
  };
}

/**
 * Map a window length in seconds onto a canonical id/label pair.
 *
 * @param {number | null} seconds
 * @returns {{ id: string, label: string }}
 */
export function windowFromSeconds(seconds) {
  if (seconds === null || typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return { id: "window", label: "Window" };
  }
  if (seconds <= 8 * 3600) return { id: "5h", label: "5h window" };
  if (seconds <= 36 * 3600) return { id: "daily", label: "Daily window" };
  if (seconds <= 14 * 86400) return { id: "weekly", label: "Weekly window" };
  if (seconds <= 31 * 86400) return { id: "monthly", label: "Monthly window" };
  return { id: "window", label: "Window" };
}

/**
 * Map a provider-supplied window name onto a canonical id/label pair.
 *
 * @param {unknown} name
 * @returns {{ id: string, label: string }}
 */
export function windowFromName(name) {
  const text = (stringValue(name) ?? "").toLowerCase();
  if (text.includes("week") || text.includes("7d") || text.includes("7-day") || text.includes("seven")) {
    return { id: "weekly", label: "Weekly window" };
  }
  if (text.includes("month") || text.includes("30d") || text.includes("30-day") || text.includes("thirty")) {
    return { id: "monthly", label: "Monthly window" };
  }
  if (text.includes("day") && !text.includes("week")) return { id: "daily", label: "Daily window" };
  if (text.includes("5h") || text.includes("five") || text.includes("session") || text.includes("hour")) {
    return { id: "5h", label: "5h window" };
  }
  return { id: text || "window", label: text || "Window" };
}

/**
 * Format a second count as a short human duration, e.g. "3h 12m".
 *
 * @param {number | null} seconds
 * @returns {string}
 */
export function humanDuration(seconds) {
  if (seconds === null || !Number.isFinite(seconds)) return "unknown";
  if (seconds <= 0) return "now";
  const total = Math.round(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${total}s`;
}

/**
 * Format a reset countdown for a UI string.
 *
 * @param {number | null} seconds
 * @returns {string}
 */
export function humanReset(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "reset unknown";
  if (seconds <= 0) return "resetting now";
  return `reset in ${humanDuration(seconds)}`;
}

/**
 * Build a complete degraded result for one family.
 *
 * @param {{
 *   family: string,
 *   label: string,
 *   account?: string | null,
 *   plan?: string | null,
 *   error: string,
 *   source: string,
 *   sourceKind?: "pi" | "claude-code" | "codex-cli" | "agy-cli",
 *   notConfigured?: boolean,
 *   now?: number,
 *   expiresInMin?: number | null,
 *   windows?: QuotaWindow[],
 * }} input
 * @returns {QuotaResult}
 */
export function degradedResult(input) {
  const notConfigured = Boolean(
    input.notConfigured ??
      (typeof input.error === "string" && input.error.startsWith("no ") && input.error.includes("credential in the Pi store")),
  );
  return {
    family: input.family,
    label: input.label,
    account: input.account ?? "unknown",
    plan: input.plan ?? null,
    windows: input.windows ?? [],
    error: input.error,
    ok: false,
    notConfigured,
    updatedAt: new Date(input.now ?? Date.now()).toISOString(),
    source: input.source,
    sourceKind: input.sourceKind,
    expiresInMin: input.expiresInMin ?? null,
  };
}

/**
 * Pick a display identity without leaking full secrets.
 *
 * @param {{ email?: string | null, accountId?: string | null, projectId?: string | null, identity?: string }} credential
 * @returns {string}
 */
export function displayIdentity(credential) {
  if (credential.email) return credential.email;
  if (credential.accountId) return `${credential.accountId.slice(0, 8)}…`;
  if (credential.projectId) return `project ${credential.projectId.slice(0, 8)}…`;
  return credential.identity ? `id ${credential.identity.slice(0, 8)}…` : "unknown";
}

/**
 * Rank a window by how soon it constrains you: 0 = shortest (5h/session),
 * then daily, weekly, monthly, and finally anything unrecognized.
 *
 * @param {QuotaWindow} window
 * @returns {number}
 */
export function windowRank(window) {
  const seconds = finiteNumber(window?.windowSeconds);
  if (seconds !== null && seconds > 0) {
    if (seconds <= 6 * 3600) return 0;
    if (seconds <= 36 * 3600) return 1;
    if (seconds <= 8 * 86400) return 2;
    if (seconds <= 31 * 86400) return 3;
  }
  const id = String(window?.id ?? "").toLowerCase();
  if (id.includes("weekly") || id.includes("week") || /\b7-?d(?:ay)?\b|seven[_\s-]?day/.test(id)) return 2;
  if (id.includes("monthly") || id.includes("month") || /\b30-?d(?:ay)?\b|thirty/.test(id)) return 3;
  if (id.includes("daily") || /\b24-?h(?:our)?s?\b|\b1-?day\b/.test(id) || id.includes("day")) return 1;
  if (id.includes("5h") || id.includes("session") || id.includes("hour") || id.includes("rolling")) return 0;
  return 4;
}

/**
 * Whether a window represents a secondary/auxiliary sub-limit (e.g. per-model
 * Claude buckets, Codex code review, or Codex additional rate limits) rather
 * than a provider's main 5h/weekly quota window.
 *
 * @param {QuotaWindow | null | undefined} window
 * @returns {boolean}
 */
export function isAuxiliaryWindow(window) {
  const id = String(window?.id ?? "");
  return id === "code-review" || id.startsWith("extra-") || /^weekly-(?:opus|sonnet|oauth)$/.test(id);
}

/**
 * The window that represents a provider at a glance.
 *
 * Shortest first, because that is the limit you hit first: a 5h window at 3%
 * used tells you far more about "can I keep working" than a weekly window at
 * 69%. Ties inside the same rank go to the tightest one, so Antigravity's two
 * 5h groups resolve to whichever is more consumed. Auxiliary sub-limits (such as
 * Codex code-review or per-model Claude caps) only win when no primary window
 * is present.
 *
 * @param {QuotaWindow[]} windows
 * @returns {QuotaWindow | null}
 */
export function selectPrimaryWindow(windows) {
  const list = Array.isArray(windows) ? windows : [];
  const scored = list.filter((window) => window?.remainingPercent !== null && window?.remainingPercent !== undefined);
  if (scored.length === 0) return list[0] ?? null;
  const primaryPool = scored.filter((window) => !isAuxiliaryWindow(window));
  const candidates = primaryPool.length > 0 ? primaryPool : scored;
  return candidates.reduce((best, window) => {
    const bestRank = windowRank(best);
    const rank = windowRank(window);
    if (rank !== bestRank) return rank < bestRank ? window : best;
    return /** @type {number} */ (window.remainingPercent) < /** @type {number} */ (best.remainingPercent) ? window : best;
  });
}

/**
 * Compute deterministic, redaction-invariant account suffixes for multi-account
 * `(family, sourceKind)` groups across ALL non-`notConfigured` providers.
 *
 * Raw e-mail addresses are never written into persisted keys, and unsanitized
 * and sanitized reports resolve identical keys for `history.js` and `notify.js`.
 *
 * @param {QuotaResult[]} providers
 * @returns {Map<number, string>}
 */
export function buildGroupAccountSuffixes(providers) {
  /** @type {Map<string, Array<{ provider: QuotaResult, providerIndex: number }>>} */
  const groups = new Map();
  for (let providerIndex = 0; providerIndex < providers.length; providerIndex += 1) {
    const provider = providers[providerIndex];
    if (!provider || provider.notConfigured === true) continue;
    const groupKey = `${provider.family}:${provider.sourceKind ?? "pi"}`;
    let list = groups.get(groupKey);
    if (!list) {
      list = [];
      groups.set(groupKey, list);
    }
    list.push({ provider, providerIndex });
  }

  /** @type {Map<number, string>} */
  const suffixes = new Map();
  for (const members of groups.values()) {
    if (members.length <= 1) continue;
    const identities = members.map(({ provider }) => {
      const redactedAccount = typeof provider.account === "string" ? redact(provider.account).trim() : "";
      const source = typeof provider.source === "string" ? redact(provider.source).trim() : "";
      const validAccount =
        redactedAccount !== "" && redactedAccount !== "unknown" && redactedAccount !== "<email>";
      return {
        validAccount,
        identity: `${redactedAccount}|${source}`,
      };
    });
    const allValid = identities.every((item) => item.validAccount);
    const allUnique = allValid && new Set(identities.map((item) => item.identity)).size === members.length;
    if (allUnique) {
      const hashes = identities.map((item) =>
        createHash("sha256").update(item.identity).digest("hex").slice(0, 8),
      );
      if (new Set(hashes).size === members.length) {
        for (let i = 0; i < members.length; i += 1) {
          suffixes.set(members[i].providerIndex, hashes[i]);
        }
        continue;
      }
    }
    for (let i = 0; i < members.length; i += 1) {
      suffixes.set(members[i].providerIndex, `idx${i}`);
    }
  }
  return suffixes;
}

/**
 * Clone one quota result with emails and secret-looking substrings redacted.
 * Non-email display identifiers (e.g. `"agy CLI"`, `"acct_1234…"`, `"KoralisFut, J3pf"`)
 * remain intact.
 *
 * @param {QuotaResult} result
 * @returns {QuotaResult}
 */
export function sanitizeQuotaResultForExport(result) {
  if (!result || typeof result !== "object") return result;
  const sanitized = {
    ...result,
    account: typeof result.account === "string" ? redact(result.account) : result.account,
    ...(typeof result.source === "string" ? { source: redact(result.source) } : {}),
    ...(typeof result.plan === "string" ? { plan: redact(result.plan) } : {}),
    error: typeof result.error === "string" ? redact(result.error) : result.error,
    windows: Array.isArray(result.windows)
      ? result.windows.map((win) => {
          if (!win || typeof win !== "object") return win;
          const cleanWin = {
            ...win,
            ...(typeof win.label === "string" ? { label: redact(win.label) } : {}),
            note: typeof win.note === "string" ? redact(win.note) : win.note,
            ...(win.pace && typeof win.pace === "object" ? { pace: { ...win.pace } } : {}),
          };
          if ("sparkline" in win) {
            cleanWin.sparkline =
              typeof win.sparkline === "string" && SPARKLINE_RE.test(win.sparkline)
                ? win.sparkline
                : null;
          }
          if ("recentBurnPctPerHour" in win) {
            const burn = finiteNumber(win.recentBurnPctPerHour);
            cleanWin.recentBurnPctPerHour = burn !== null && burn >= 0 ? Math.round(burn * 10) / 10 : null;
          }
          if ("history" in win) {
            cleanWin.history = Array.isArray(win.history)
              ? win.history
                  .map((sample) => {
                    if (!sample || typeof sample !== "object") return null;
                    const ts = finiteNumber(sample.ts);
                    const used = clampPercent(sample.used);
                    if (ts === null || used === null) return null;
                    return { ts: Math.round(ts), used: Math.round(used * 10) / 10 };
                  })
                  .filter((sample) => sample !== null)
                  .slice(-MAX_EXPORT_HISTORY_SAMPLES)
              : [];
          }
          return cleanWin;
        })
      : result.windows,
  };
  if ("note" in result) {
    sanitized.note = typeof result.note === "string" ? redact(result.note) : result.note;
  }
  if (result.spend && typeof result.spend === "object") {
    sanitized.spend = {
      ...result.spend,
      ...(typeof result.spend.currency === "string" ? { currency: redact(result.spend.currency) } : {}),
    };
  }
  if (result.balance && typeof result.balance === "object") {
    sanitized.balance = {
      ...result.balance,
      ...(typeof result.balance.currency === "string" ? { currency: redact(result.balance.currency) } : {}),
    };
  }
  if (result.extraUsage && typeof result.extraUsage === "object") {
    sanitized.extraUsage = {
      ...result.extraUsage,
      ...(typeof result.extraUsage.currency === "string"
        ? { currency: redact(result.extraUsage.currency) }
        : {}),
    };
  }
  if ("resetCredits" in result) {
    if (result.resetCredits && typeof result.resetCredits === "object") {
      const available = finiteNumber(result.resetCredits.available);
      const floored = available !== null ? Math.floor(available) : 0;
      const expirations = Array.isArray(result.resetCredits.expirations)
        ? result.resetCredits.expirations
            .map(sanitizeIsoTimestamp)
            .filter((ts) => ts !== null)
        : [];
      const nextExpiresAt = sanitizeIsoTimestamp(result.resetCredits.nextExpiresAt) ?? expirations[0] ?? null;
      sanitized.resetCredits =
        floored > 0
          ? {
              available: floored,
              nextExpiresAt,
              expirations,
            }
          : null;
    } else {
      sanitized.resetCredits = null;
    }
  }
  if (result.providerIncident && typeof result.providerIncident === "object") {
    sanitized.providerIncident = {
      ...result.providerIncident,
      indicator:
        typeof result.providerIncident.indicator === "string"
          ? redact(result.providerIncident.indicator)
          : result.providerIncident.indicator,
      description:
        typeof result.providerIncident.description === "string"
          ? redact(result.providerIncident.description)
          : result.providerIncident.description,
    };
  }
  return sanitized;
}

/**
 * Clone a report for JSON export or on-disk persistence with raw emails and
 * secret-looking tokens redacted across providers and warnings.
 *
 * @template {Record<string, any>} T
 * @param {T} report
 * @returns {T}
 */
export function sanitizeReportForExport(report) {
  if (!report || typeof report !== "object") return report;
  const seen = new Map();
  const sanitizeOne = (item) => {
    if (!item || typeof item !== "object") return item;
    if (!seen.has(item)) seen.set(item, sanitizeQuotaResultForExport(item));
    return seen.get(item);
  };
  const providers = Array.isArray(report.providers) ? report.providers.map(sanitizeOne) : report.providers;
  const byFamily =
    report.byFamily && typeof report.byFamily === "object"
      ? Object.fromEntries(
          Object.entries(report.byFamily).map(([family, list]) => [
            family,
            Array.isArray(list) ? list.map(sanitizeOne) : list,
          ]),
        )
      : report.byFamily;
  const warnings = Array.isArray(report.warnings)
    ? report.warnings.map((warning) => (typeof warning === "string" ? redact(warning) : warning))
    : report.warnings;
  const sources = Array.isArray(report.sources)
    ? report.sources.map((src) => (typeof src === "string" ? redact(src) : src))
    : report.sources;
  const claudeSource =
    report.claudeSource && typeof report.claudeSource === "object"
      ? {
          ...report.claudeSource,
          ...(Array.isArray(report.claudeSource.paths)
            ? {
                paths: report.claudeSource.paths.map((p) => (typeof p === "string" ? redact(p) : p)),
              }
            : {}),
          ...(typeof report.claudeSource.unavailable === "string"
            ? { unavailable: redact(report.claudeSource.unavailable) }
            : {}),
        }
      : report.claudeSource;
  return {
    ...report,
    ...("sources" in report ? { sources } : {}),
    ...("claudeSource" in report ? { claudeSource } : {}),
    providers,
    byFamily,
    warnings,
  };
}

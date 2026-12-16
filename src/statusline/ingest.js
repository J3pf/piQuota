/**
 * Passive statusline snapshot ingestion for Claude Code and Antigravity (`agy`).
 *
 * External CLIs that support `statusLine` hooks pipe session JSON snapshots to
 * `piquota ingest <claude-statusline|agy-statusline>`. Storing a normalized,
 * redacted snapshot under `~/.local/state/pi-quota/statusline/` lets `piquota`
 * serve fresh quota with zero extra HTTP calls or CLI spawns, while never
 * touching any credential store.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { writeFileAtomically } from "../fs-utils.js";
import { redact } from "../http.js";
import {
  buildWindow,
  clampPercent,
  computeWindowPace,
  finiteNumber,
  inferWindowSeconds,
  parseReset,
  sanitizeQuotaResultForExport,
  selectPrimaryWindow,
  stringValue,
  windowFromName,
} from "../model.js";
import { windowsFromQuotaGroups } from "../providers/antigravity.js";

/** Default statusline snapshot freshness TTL (3 minutes). */
export const DEFAULT_STATUSLINE_TTL_MS = 180_000;

/** Environment variable overriding the statusline snapshot TTL in seconds. */
export const STATUSLINE_TTL_ENV = "PI_QUOTA_STATUSLINE_TTL_SEC";

/** Maximum payload size accepted on stdin for statusline ingestion (256 KB). */
export const MAX_STATUSLINE_BYTES = 256 * 1024;

const FIVE_HOURS_SEC = 5 * 3600;
const SEVEN_DAYS_SEC = 7 * 86_400;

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
 * Resolve the directory holding passive statusline snapshots.
 *
 * Precedence:
 * 1. Explicit `options.statuslineDir`
 * 2. `${options.home}/.local/state/pi-quota/statusline`
 * 3. `${env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state")}/pi-quota/statusline`
 *
 * @param {{
 *   statuslineDir?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {string}
 */
export function resolveStatuslineDir(options = {}) {
  const explicit = stringValue(options.statuslineDir);
  if (explicit) return explicit;
  const env = options.env ?? process.env;
  if (stringValue(options.home)) {
    return join(/** @type {string} */ (stringValue(options.home)), ".local", "state", "pi-quota", "statusline");
  }
  const xdgStateHome = stringValue(env.XDG_STATE_HOME);
  const homeDir = stringValue(env.HOME) ?? homedir();
  const stateHome = xdgStateHome ?? join(homeDir, ".local", "state");
  return join(stateHome, "pi-quota", "statusline");
}

/**
 * Resolve the snapshot file path for one provider family.
 *
 * @param {string} family
 * @param {{
 *   statuslineDir?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {string}
 */
export function resolveStatuslinePath(family, options = {}) {
  const safeFamily = String(family).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "unknown";
  return join(resolveStatuslineDir(options), `${safeFamily}.json`);
}

/**
 * Resolve the statusline freshness TTL in milliseconds.
 *
 * @param {{ ttlMs?: number, env?: Record<string, string | undefined> }} [options]
 * @returns {number}
 */
export function resolveStatuslineTtlMs(options = {}) {
  if (typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0) {
    return options.ttlMs;
  }
  const env = options.env ?? process.env;
  const rawSec = stringValue(env[STATUSLINE_TTL_ENV]);
  if (rawSec !== null) {
    const parsedSec = Number(rawSec);
    if (Number.isFinite(parsedSec) && parsedSec > 0) {
      return parsedSec * 1000;
    }
  }
  return DEFAULT_STATUSLINE_TTL_MS;
}

/**
 * Coerce raw input (string or object) into a plain object record.
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function parseJsonRecord(raw) {
  if (typeof raw === "string") {
    try {
      return record(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return record(raw);
}

/**
 * Build one Claude statusline rate-limit window with explicit windowSeconds
 * so burn-rate pace metadata is computed.
 *
 * @param {Record<string, unknown>} rawWindow
 * @param {string} id
 * @param {string} label
 * @param {number} windowSeconds
 * @param {number} now
 * @returns {import("../model.js").QuotaWindow | null}
 */
function buildClaudeStatuslineWindow(rawWindow, id, label, windowSeconds, now) {
  const used = clampPercent(
    rawWindow.used_percentage ??
      rawWindow.usedPercentage ??
      rawWindow.used_percent ??
      rawWindow.usedPercent ??
      rawWindow.utilization ??
      rawWindow.percent,
  );
  const remaining = clampPercent(
    rawWindow.remaining_percentage ??
      rawWindow.remainingPercentage ??
      rawWindow.remaining_percent ??
      rawWindow.remainingPercent,
  );
  if (used === null && remaining === null) return null;

  const rawReset = rawWindow.resets_at ?? rawWindow.resetsAt ?? rawWindow.reset_at ?? rawWindow.resetAt;
  const resets = rawReset !== undefined && rawReset !== null ? parseReset(rawReset, now) : { resetsAt: null, resetsInSec: null };

  return buildWindow({
    id,
    label,
    usedPercent: used,
    remainingPercent: remaining,
    resetsAt: resets.resetsAt,
    windowSeconds,
    now,
  });
}

/**
 * Parse a Claude Code v2.1.80+ `statusLine` JSON payload into a normalized
 * `QuotaResult`, or `null` when no recognizable rate-limit windows are present.
 *
 * @param {unknown} raw
 * @param {number} [now]
 * @returns {import("../model.js").QuotaResult | null}
 */
export function parseClaudeStatusline(raw, now = Date.now()) {
  const data = parseJsonRecord(raw);
  if (!data) return null;

  const limits = record(data.rate_limits) ?? record(data.rateLimits) ?? data;
  /** @type {import("../model.js").QuotaWindow[]} */
  const windows = [];

  /** @type {Array<[string, string, string, number]>} */
  const specs = [
    ["five_hour", "5h", "5h window", FIVE_HOURS_SEC],
    ["seven_day", "weekly", "Weekly window", SEVEN_DAYS_SEC],
    ["seven_day_opus", "weekly-opus", "Opus · weekly", SEVEN_DAYS_SEC],
    ["seven_day_sonnet", "weekly-sonnet", "Sonnet · weekly", SEVEN_DAYS_SEC],
    ["seven_day_oauth_apps", "weekly-oauth", "OAuth · weekly", SEVEN_DAYS_SEC],
  ];

  for (const [key, id, label, windowSeconds] of specs) {
    const rawWin = record(limits[key]);
    if (!rawWin) continue;
    const win = buildClaudeStatuslineWindow(rawWin, id, label, windowSeconds, now);
    if (win) windows.push(win);
  }

  if (windows.length === 0) return null;

  const modelObj = record(data.model);
  const modelDisplayName =
    stringValue(modelObj?.display_name) ?? stringValue(modelObj?.displayName);
  const rawPlan =
    stringValue(data.plan) ??
    stringValue(data.subscription_type) ??
    stringValue(data.subscriptionType) ??
    stringValue(record(data.account)?.plan);

  /** @type {import("../model.js").QuotaResult} */
  const result = {
    family: "claude",
    label: "Claude (Claude Code statusline)",
    account: "Claude Code",
    plan: rawPlan ? redact(rawPlan) : null,
    windows,
    error: null,
    ok: true,
    updatedAt: new Date(now).toISOString(),
    source: "claude-code statusline",
    sourceKind: "claude-code",
    provenance: "statusline",
    primaryWindowId: selectPrimaryWindow(windows)?.id ?? null,
    expiresInMin: null,
  };
  if (modelDisplayName) {
    result.note = redact(`model ${modelDisplayName}`);
  }
  return result;
}

/**
 * Extract quota groups from Antigravity statusline JSON shapes:
 * `groups[]`, `data.groups[]`, `command.data.groups[]`,
 * `result.command.data.groups[]`, or `quota.groups[]`.
 *
 * @param {Record<string, unknown>} data
 * @returns {Array<Record<string, unknown>> | null}
 */
function extractAgyRawGroups(data) {
  const candidates = [
    data.groups,
    record(data.data)?.groups,
    record(record(data.command)?.data)?.groups,
    record(record(record(data.result)?.command)?.data)?.groups,
    record(record(data.result)?.data)?.groups,
    record(data.quota)?.groups,
    record(data.usage)?.groups,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      return candidate
        .map((item) => record(item))
        .filter(/** @returns {g is Record<string, unknown>} */ (g) => g !== null);
    }
  }
  return null;
}

/**
 * Normalize one raw Antigravity bucket into the shape `windowsFromQuotaGroups` consumes.
 *
 * @param {Record<string, unknown>} bucket
 * @param {number} now
 * @returns {Record<string, unknown> | null}
 */
function normalizeAgyBucket(bucket, now) {
  let remainingFraction = finiteNumber(
    bucket.remainingFraction ?? bucket.remaining_fraction ?? bucket.remaining,
  );
  if (remainingFraction === null) {
    const remainingPct = clampPercent(
      bucket.remainingPercent ?? bucket.remaining_percent ?? bucket.remaining_percentage,
    );
    const usedPct = clampPercent(
      bucket.usedPercent ?? bucket.used_percent ?? bucket.used_percentage ?? bucket.utilization ?? bucket.percent,
    );
    if (remainingPct !== null) {
      remainingFraction = remainingPct / 100;
    } else if (usedPct !== null) {
      remainingFraction = (100 - usedPct) / 100;
    }
  }
  if (remainingFraction === null) return null;
  if (remainingFraction > 1 && remainingFraction <= 100) {
    remainingFraction = remainingFraction / 100;
  }
  remainingFraction = Math.min(1, Math.max(0, remainingFraction));

  const rawReset = bucket.resetTime ?? bucket.reset_time ?? bucket.resetsAt ?? bucket.resets_at;
  const resetIso =
    rawReset !== undefined && rawReset !== null ? parseReset(rawReset, now).resetsAt : null;

  const rawDisplayName = stringValue(bucket.displayName) ?? stringValue(bucket.name);
  const rawDescription = stringValue(bucket.description);
  const rawWindow = stringValue(bucket.window) ?? stringValue(bucket.id) ?? stringValue(bucket.bucketId);
  const rawBucketId = stringValue(bucket.bucketId) ?? stringValue(bucket.id);

  return {
    bucketId: rawBucketId ? redact(rawBucketId) : null,
    displayName: rawDisplayName ? redact(rawDisplayName) : null,
    description: rawDescription ? redact(rawDescription) : null,
    window: rawWindow ? redact(rawWindow) : null,
    remainingFraction,
    resetTime: resetIso,
  };
}

/**
 * Parse a `limits[]` array from an Antigravity statusline payload.
 *
 * @param {unknown[]} rawLimits
 * @param {number} now
 * @returns {import("../model.js").QuotaWindow[]}
 */
function windowsFromAgyLimits(rawLimits, now) {
  /** @type {import("../model.js").QuotaWindow[]} */
  const windows = [];
  /** @type {Set<string>} */
  const usedIds = new Set();

  for (const entry of rawLimits) {
    const item = record(entry);
    if (!item || item.is_active === false) continue;

    const used = clampPercent(
      item.used_percentage ?? item.usedPercentage ?? item.used_percent ?? item.usedPercent ?? item.utilization ?? item.percent,
    );
    const remainingPct = clampPercent(
      item.remaining_percentage ?? item.remainingPercentage ?? item.remaining_percent ?? item.remainingPercent,
    );
    const remainingFrac = finiteNumber(item.remaining_fraction ?? item.remainingFraction);
    const remaining =
      remainingPct ?? (remainingFrac !== null ? clampPercent(remainingFrac <= 1 ? remainingFrac * 100 : remainingFrac) : null);

    if (used === null && remaining === null) continue;

    const rawName = redact(
      stringValue(item.window) ??
        stringValue(item.kind) ??
        stringValue(item.label) ??
        stringValue(item.name) ??
        stringValue(item.id) ??
        "window",
    );
    const mapped = windowFromName(rawName);
    const rawExplicitId = stringValue(item.id);
    const explicitId = rawExplicitId ? redact(rawExplicitId) : null;
    const baseId = explicitId ? explicitId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") : mapped.id;
    let id = baseId || "window";
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);

    const label = redact(stringValue(item.label) ?? stringValue(item.name) ?? mapped.label);
    const rawReset = item.resets_at ?? item.resetsAt ?? item.reset_time ?? item.resetTime;
    const resets = rawReset !== undefined && rawReset !== null ? parseReset(rawReset, now) : { resetsAt: null, resetsInSec: null };
    const windowSeconds =
      finiteNumber(item.window_seconds ?? item.windowSeconds) ??
      inferWindowSeconds({ id, label, usedPercent: used, remainingPercent: remaining, resetsAt: resets.resetsAt, resetsInSec: resets.resetsInSec, windowSeconds: null, note: null });
    const rawNote = stringValue(item.note) ?? stringValue(item.description);

    windows.push(
      buildWindow({
        id,
        label,
        usedPercent: used,
        remainingPercent: remaining,
        resetsAt: resets.resetsAt,
        windowSeconds,
        note: rawNote ? redact(rawNote) : null,
        now,
      }),
    );
  }
  return windows;
}

/**
 * Parse a `rate_limits` object from an Antigravity statusline payload.
 *
 * @param {Record<string, unknown>} rawRateLimits
 * @param {number} now
 * @returns {import("../model.js").QuotaWindow[]}
 */
function windowsFromAgyRateLimits(rawRateLimits, now) {
  /** @type {import("../model.js").QuotaWindow[]} */
  const windows = [];
  /** @type {Set<string>} */
  const usedIds = new Set();

  for (const [key, value] of Object.entries(rawRateLimits)) {
    const item = record(value);
    if (!item) continue;
    const used = clampPercent(
      item.used_percentage ?? item.usedPercentage ?? item.used_percent ?? item.usedPercent ?? item.utilization ?? item.percent,
    );
    const remainingPct = clampPercent(
      item.remaining_percentage ?? item.remainingPercentage ?? item.remaining_percent ?? item.remainingPercent,
    );
    const remainingFrac = finiteNumber(item.remaining_fraction ?? item.remainingFraction);
    const remaining =
      remainingPct ?? (remainingFrac !== null ? clampPercent(remainingFrac <= 1 ? remainingFrac * 100 : remainingFrac) : null);
    if (used === null && remaining === null) continue;

    const safeKey = redact(key);
    const mapped = windowFromName(safeKey);
    let id =
      key === "five_hour"
        ? "5h"
        : key === "seven_day"
          ? "weekly"
          : mapped.id !== "window"
            ? mapped.id
            : safeKey.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "window";
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);

    const label =
      key === "five_hour"
        ? "5h window"
        : key === "seven_day"
          ? "Weekly window"
          : redact(stringValue(item.label) ?? stringValue(item.name) ?? mapped.label);
    const rawReset = item.resets_at ?? item.resetsAt ?? item.reset_time ?? item.resetTime;
    const resets = rawReset !== undefined && rawReset !== null ? parseReset(rawReset, now) : { resetsAt: null, resetsInSec: null };
    const windowSeconds =
      finiteNumber(item.window_seconds ?? item.windowSeconds) ??
      inferWindowSeconds({ id, label, usedPercent: used, remainingPercent: remaining, resetsAt: resets.resetsAt, resetsInSec: resets.resetsInSec, windowSeconds: null, note: null });
    const rawNote = stringValue(item.note) ?? stringValue(item.description);

    windows.push(
      buildWindow({
        id,
        label,
        usedPercent: used,
        remainingPercent: remaining,
        resetsAt: resets.resetsAt,
        windowSeconds,
        note: rawNote ? redact(rawNote) : null,
        now,
      }),
    );
  }
  return windows;
}

/**
 * Parse an Antigravity (`agy`) CLI statusline JSON snapshot into a normalized
 * `QuotaResult`, or `null` when no recognizable windows are present.
 *
 * Supports `groups[].buckets[]`, `command.data.groups[]`, `limits[]`, and
 * `rate_limits` payload shapes.
 *
 * @param {unknown} raw
 * @param {number} [now]
 * @returns {import("../model.js").QuotaResult | null}
 */
export function parseAgyStatusline(raw, now = Date.now()) {
  const data = parseJsonRecord(raw);
  if (!data) return null;

  /** @type {import("../model.js").QuotaWindow[]} */
  let windows = [];

  const rawGroups = extractAgyRawGroups(data);
  if (rawGroups) {
    const normalizedGroups = rawGroups
      .map((group) => {
        const groupName = redact(stringValue(group.displayName) ?? stringValue(group.name) ?? "Models");
        const buckets = (Array.isArray(group.buckets) ? group.buckets : [])
          .map((item) => record(item))
          .filter(/** @returns {b is Record<string, unknown>} */ (b) => b !== null)
          .map((bucket) => normalizeAgyBucket(bucket, now))
          .filter(/** @returns {b is Record<string, unknown>} */ (b) => b !== null);
        return { groupName, buckets };
      })
      .filter((group) => group.buckets.length > 0);
    windows = windowsFromQuotaGroups(normalizedGroups, now);
  }

  if (windows.length === 0) {
    const rawLimits =
      (Array.isArray(data.limits) ? data.limits : null) ??
      (Array.isArray(record(data.quota)?.limits) ? /** @type {unknown[]} */ (record(data.quota)?.limits) : null) ??
      (Array.isArray(record(data.usage)?.limits) ? /** @type {unknown[]} */ (record(data.usage)?.limits) : null);
    if (rawLimits) {
      windows = windowsFromAgyLimits(rawLimits, now);
    }
  }

  if (windows.length === 0) {
    const rawRateLimits = record(data.rate_limits) ?? record(data.rateLimits);
    if (rawRateLimits) {
      windows = windowsFromAgyRateLimits(rawRateLimits, now);
    }
  }

  if (windows.length === 0) return null;

  const rawPlan =
    stringValue(data.plan) ??
    stringValue(data.paidTier) ??
    stringValue(data.currentTier) ??
    stringValue(data.tier);

  return {
    family: "antigravity",
    label: "Antigravity (agy statusline)",
    account: "agy CLI",
    plan: rawPlan ? redact(rawPlan) : null,
    windows,
    error: null,
    ok: true,
    updatedAt: new Date(now).toISOString(),
    source: "agy statusline",
    sourceKind: "agy-cli",
    provenance: "statusline",
    primaryWindowId: selectPrimaryWindow(windows)?.id ?? null,
    expiresInMin: null,
  };
}

/**
 * Persist one sanitized statusline snapshot atomically to disk.
 *
 * @param {string} family
 * @param {import("../model.js").QuotaResult} result
 * @param {{
 *   statuslineDir?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 *   now?: number,
 * }} [options]
 * @returns {{ ok: boolean, path: string, error?: string }}
 */
export function writeStatuslineSnapshot(family, result, options = {}) {
  const path = resolveStatuslinePath(family, options);
  const now = options.now ?? Date.now();
  const payload = JSON.stringify({
    savedAt: now,
    result: sanitizeQuotaResultForExport(result),
  });
  try {
    writeFileAtomically(path, payload, { mode: 0o600, dirMode: 0o700 });
    return { ok: true, path };
  } catch (error) {
    return {
      ok: false,
      path,
      error: redact(/** @type {{ message?: string }} */ (error)?.message ?? String(error)),
    };
  }
}

/**
 * Read a fresh statusline snapshot for `family`, recomputing each window's
 * `resetsInSec` and `pace` against `now`. Returns `null` when missing,
 * corrupt, invalid, or older than the configured TTL.
 *
 * @param {string} family
 * @param {{
 *   statuslineDir?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 *   ttlMs?: number,
 *   now?: number,
 * }} [options]
 * @returns {import("../model.js").QuotaResult | null}
 */
export function readStatuslineSnapshot(family, options = {}) {
  const path = resolveStatuslinePath(family, options);
  const now = options.now ?? Date.now();
  const ttlMs = resolveStatuslineTtlMs(options);

  let raw;
  try {
    raw = readFileSync(path, { encoding: "utf-8", flag: "r" });
  } catch {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const envelope = record(parsed);
  if (!envelope) return null;

  const savedAt = finiteNumber(envelope.savedAt);
  if (savedAt === null || now - savedAt > ttlMs) return null;

  const result = record(envelope.result);
  if (!result || result.ok !== true || !Array.isArray(result.windows) || result.windows.length === 0) {
    return null;
  }

  const windows = result.windows
    .map((rawWin) => {
      const win = record(rawWin);
      if (!win) return null;
      /** @type {import("../model.js").QuotaWindow} */
      const next = /** @type {import("../model.js").QuotaWindow} */ ({ ...win });
      if (typeof next.resetsAt === "string" && next.resetsAt) {
        const parsedMs = Date.parse(next.resetsAt);
        if (!Number.isNaN(parsedMs)) {
          next.resetsInSec = Math.max(0, Math.round((parsedMs - now) / 1000));
        }
      }
      next.pace = computeWindowPace(next, now, { env: options.env });
      return next;
    })
    .filter(/** @returns {w is import("../model.js").QuotaWindow} */ (w) => w !== null);

  if (windows.length === 0) return null;

  return /** @type {import("../model.js").QuotaResult} */ ({
    ...result,
    windows,
    provenance: "statusline",
    primaryWindowId: selectPrimaryWindow(windows)?.id ?? null,
  });
}

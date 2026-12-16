/**
 * Antigravity (Google AI Pro / Cloud Code) quota from a Pi OAuth access token.
 *
 * Endpoint: POST https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary
 * Body:     { "project": "<cloudaicompanionProject>" }
 *
 * The CLI `User-Agent` is mandatory: without it the Cloud Code backend answers
 * 403 "You do not have a valid license of this product" even for a healthy
 * token. Verbose but verified.
 *
 * Response shape: `groups[].buckets[]` with
 * `{ bucketId, displayName, window, resetTime, remainingFraction, description }`.
 *
 * Google does not rotate this refresh token, so the access token may be
 * refreshed in memory when expired; the refreshed token is never written back
 * to disk.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { writeFileAtomically } from "../fs-utils.js";
import { buildWindow, clampPercent, degradedResult, displayIdentity, finiteNumber, stringValue, windowFromName } from "../model.js";
import { requestJson } from "../http.js";
import { describeOAuthClient, ensureFreshAccessToken, resolveOAuthClient } from "./antigravity-oauth.js";

const CLOUD_CODE_BASES = [
  "https://daily-cloudcode-pa.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
];
const DEFAULT_TIMEOUT_MS = 15_000;
const CLI_USER_AGENT =
  "antigravity/cli/1.1.13 (aidev_client; os_type=linux; arch=amd64; cl=964361259; auth_method=consumer)";

/**
 * @param {number} deadlineMs
 * @param {number} fallbackMs
 * @returns {number}
 */
function remainingTimeoutMs(deadlineMs, fallbackMs) {
  if (!Number.isFinite(deadlineMs)) return fallbackMs;
  return Math.max(0, Math.floor(deadlineMs - Date.now()));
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
 * Non-reversible cache key so raw email identities are never written to disk.
 *
 * @param {string} identity
 * @returns {string}
 */
function cacheKeyForIdentity(identity) {
  return createHash("sha256").update(identity).digest("hex").slice(0, 16);
}

/**
 * Resolve the state file used to cache discovered Cloud Code project IDs by
 * credential identity so accounts without `projectId` in `auth.json` avoid a
 * redundant `loadCodeAssist` round-trip on every poll.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string, fetchFn?: typeof fetch }} [options]
 * @returns {string | null}
 */
function resolveProjectCachePath(options = {}) {
  const env = options.env ?? process.env;
  if (options.fetchFn && !options.home && !env.PI_QUOTA_STATE_DIR) {
    return null;
  }
  const stateHome = options.home
    ? join(options.home, ".local", "state")
    : (stringValue(env.XDG_STATE_HOME) ?? join(homedir(), ".local", "state"));
  const baseDir = stringValue(env.PI_QUOTA_STATE_DIR) ?? join(stateHome, "pi-quota");
  return join(baseDir, "antigravity-projects.json");
}

/** @type {Map<string, { mtimeMs: number, ctimeMs: number, ino: number, size: number, data: Record<string, unknown> }>} */
const projectInfoMemCache = new Map();

/**
 * @param {string | undefined} identity
 * @param {{ env?: Record<string, string | undefined>, home?: string, fetchFn?: typeof fetch }} [options]
 * @returns {{ projectId: string | null, base: string | null }}
 */
function readCachedProjectInfo(identity, options = {}) {
  if (!identity) return { projectId: null, base: null };
  const cachePath = resolveProjectCachePath(options);
  if (!cachePath) return { projectId: null, base: null };
  try {
    const st = statSync(cachePath);
    const cached = projectInfoMemCache.get(cachePath);
    let parsed =
      cached &&
      cached.mtimeMs === st.mtimeMs &&
      cached.ctimeMs === st.ctimeMs &&
      cached.ino === st.ino &&
      cached.size === st.size
        ? cached.data
        : null;
    if (!parsed) {
      parsed = record(JSON.parse(readFileSync(cachePath, { encoding: "utf-8", flag: "r" })));
      if (!parsed) return { projectId: null, base: null };
      projectInfoMemCache.set(cachePath, {
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        ino: st.ino,
        size: st.size,
        data: parsed,
      });
    }
    const raw = parsed[cacheKeyForIdentity(identity)] ?? parsed[identity];
    if (typeof raw === "string") return { projectId: stringValue(raw), base: null };
    const entry = record(raw);
    return {
      projectId: stringValue(entry?.projectId),
      base: stringValue(entry?.base),
    };
  } catch {
    projectInfoMemCache.delete(cachePath);
    return { projectId: null, base: null };
  }
}

/**
 * @param {string | undefined} identity
 * @param {{ projectId?: string | null, base?: string | null }} info
 * @param {{ env?: Record<string, string | undefined>, home?: string, fetchFn?: typeof fetch }} [options]
 */
function writeCachedProjectInfo(identity, info, options = {}) {
  if (!identity || (!info.projectId && !info.base)) return;
  const cachePath = resolveProjectCachePath(options);
  if (!cachePath) return;
  try {
    /** @type {Record<string, unknown>} */
    let current = {};
    if (existsSync(cachePath)) {
      try {
        current = record(JSON.parse(readFileSync(cachePath, { encoding: "utf-8", flag: "r" }))) ?? {};
      } catch {
        current = {};
      }
    }
    const key = cacheKeyForIdentity(identity);
    const rawExisting = current[key] ?? current[identity];
    const existing = record(rawExisting);
    const prevProjectId = typeof rawExisting === "string" ? stringValue(rawExisting) : stringValue(existing?.projectId);
    const prevBase = stringValue(existing?.base);
    const nextProjectId = info.projectId ?? prevProjectId ?? null;
    const nextBase = info.base ?? prevBase ?? null;
    const hasLegacyKey = key !== identity && Object.prototype.hasOwnProperty.call(current, identity);
    if (!hasLegacyKey && record(current[key]) && prevProjectId === nextProjectId && prevBase === nextBase) return;
    if (hasLegacyKey) delete current[identity];
    current[key] = { projectId: nextProjectId, base: nextBase };
    writeFileAtomically(cachePath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
    try {
      const st = statSync(cachePath);
      projectInfoMemCache.set(cachePath, {
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        ino: st.ino,
        size: st.size,
        data: current,
      });
    } catch {
      projectInfoMemCache.delete(cachePath);
    }
  } catch {
    // Best-effort cache write; never fail quota collection.
  }
}

/**
 * Resolve a Cloud Code project id through loadCodeAssist.
 *
 * @param {string} access
 * @param {string} base
 * @param {typeof fetch | undefined} fetchFn
 * @param {number | undefined} timeoutMs
 * @returns {Promise<{ projectId: string | null, status: number, authError: boolean, error: string | null }>}
 */
async function resolveProjectId(access, base, fetchFn, timeoutMs) {
  const response = await requestJson(`${base}/v1internal:loadCodeAssist`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": CLI_USER_AGENT,
    },
    body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    fetchFn,
    timeoutMs,
  });
  if (!response.ok) {
    return {
      projectId: null,
      status: response.status,
      authError: Boolean(response.authError),
      error: response.error ?? `HTTP ${response.status}`,
    };
  }
  const body = record(response.body);
  const project = body?.cloudaicompanionProject;
  if (typeof project === "string" && project) return { projectId: project, status: response.status, authError: false, error: null };
  const projectRecord = record(project);
  return {
    projectId: stringValue(projectRecord?.id) ?? stringValue(projectRecord?.name),
    status: response.status,
    authError: false,
    error: null,
  };
}

/**
 * Short group tag so multi-group accounts read as "Gemini · 5h window" and
 * "Claude/GPT · 5h window" instead of two identical rows.
 *
 * Exported for the `agy` CLI provider: both sources report the same groups.
 *
 * @param {string} groupName
 * @returns {string}
 */
export function shortGroup(groupName) {
  const text = groupName.toLowerCase();
  if (text.includes("gemini")) return "Gemini";
  if (text.includes("claude") || text.includes("gpt")) return "Claude/GPT";
  return groupName.split(/\s+/)[0] || "Models";
}

/**
 * @param {Record<string, unknown>} bucket
 * @param {{ groupName: string, multiGroup: boolean, groupTag?: string }} context
 * @param {number} now
 * @returns {import("../model.js").QuotaWindow | null}
 */
export function windowFromBucket(bucket, context, now) {
  const remainingFraction = finiteNumber(bucket.remainingFraction ?? bucket.remaining_fraction);
  if (remainingFraction === null) return null;

  const windowName = stringValue(bucket.window) ?? stringValue(bucket.bucketId) ?? "";
  const mapped = windowFromName(windowName.replace(/^(?:gemini|claude|gpt|models)-/i, ""));
  const displayName = stringValue(bucket.displayName);
  const description = stringValue(bucket.description);
  const groupLabel = context.groupTag ?? shortGroup(context.groupName);
  const tag = context.multiGroup ? `${groupLabel} · ` : "";
  // Short, uniform vocabulary so Antigravity's windows read like the other
  // providers'; the API's own wording is preserved in the note.
  const kind = mapped.id === "5h" || mapped.id === "weekly" || mapped.id === "monthly" ? mapped.id : mapped.label;
  const slug = groupLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "models";

  return buildWindow({
    id: context.multiGroup ? `${slug}-${mapped.id}` : mapped.id,
    label: `${tag}${kind}`,
    remainingPercent: clampPercent(remainingFraction * 100),
    resetsAt: stringValue(bucket.resetTime),
    note: [displayName, description].filter(Boolean).join(" — ") || null,
    now,
  });
}

/**
 * Convert non-empty quota groups into windows with guaranteed-unique window IDs
 * even when multiple groups share the same `shortGroup` tag.
 *
 * @param {Array<{ groupName: string, buckets: Array<Record<string, unknown>> }>} groups
 * @param {number} now
 * @returns {import("../model.js").QuotaWindow[]}
 */
export function windowsFromQuotaGroups(groups, now) {
  const nonEmpty = groups.filter((group) => Array.isArray(group.buckets) && group.buckets.length > 0);
  const multiGroup = nonEmpty.length > 1;
  /** @type {Map<string, number>} */
  const tagCounts = new Map();
  for (const group of nonEmpty) {
    const tag = shortGroup(group.groupName);
    tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }

  /** @type {import("../model.js").QuotaWindow[]} */
  const windows = [];
  /** @type {Set<string>} */
  const usedIds = new Set();

  for (const group of nonEmpty) {
    const shortTag = shortGroup(group.groupName);
    const groupTag = (tagCounts.get(shortTag) ?? 0) > 1 ? group.groupName.trim() || shortTag : shortTag;
    for (const bucket of group.buckets) {
      const window = windowFromBucket(bucket, { groupName: group.groupName, multiGroup, groupTag }, now);
      if (!window) continue;
      let id = window.id;
      if (usedIds.has(id)) {
        let suffix = 2;
        while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
        id = `${id}-${suffix}`;
      }
      usedIds.add(id);
      windows.push(id === window.id ? window : { ...window, id });
    }
  }

  return windows;
}

/**
 * @param {import("../auth/pi-auth.js").PiCredential} credential
 * @param {{ now?: number, fetchFn?: typeof fetch, timeoutMs?: number, deadlineMs?: number, expiresInMin?: number | null, env?: Record<string, string | undefined>, home?: string, refresh?: boolean }} [options]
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
    family: "antigravity",
    label: "Antigravity (Pi)",
    account: displayIdentity(credential),
    source: credential.source,
    sourceKind: credential.sourceKind ?? "pi",
    expiresInMin: options.expiresInMin ?? null,
  };

  if (!credential.access && !credential.refresh) {
    return degradedResult({ ...base, error: "Pi store has no antigravity credential; run /login antigravity in Pi", now });
  }

  const fetchFn = options.fetchFn;
  const account = { access: credential.access, refresh: credential.refresh, expiresAtMs: credential.expiresAtMs ?? null };

  const client = resolveOAuthClient({ env: options.env });
  // In-memory refresh only: Google does not rotate this refresh token, so the
  // copy Pi stores stays valid and nothing is written back.
  const freshness = await ensureFreshAccessToken(account, {
    client,
    fetchFn,
    timeoutMs: remainingTimeoutMs(deadlineMs, timeoutMs),
    now,
    enabled: options.refresh,
  });
  if (account.expiresAtMs !== null) {
    base.expiresInMin = Math.round((account.expiresAtMs - now) / 60000);
  }
  if (
    account.expiresAtMs !== null &&
    account.expiresAtMs <= now &&
    freshness.error &&
    options.refresh !== false &&
    Boolean(credential.refresh)
  ) {
    return degradedResult({
      ...base,
      error: `Antigravity access token refresh failed: ${freshness.error}`,
      now,
    });
  }
  if (!account.access) {
    const error = freshness.error
      ? `Antigravity access token unusable: ${freshness.error}`
      : "Antigravity access token is missing from the Pi store";
    return degradedResult({ ...base, error, now });
  }

  const cachedInfo = readCachedProjectInfo(credential.identity, options);
  let projectId = credential.projectId ?? cachedInfo.projectId;
  const orderedBases =
    cachedInfo.base && CLOUD_CODE_BASES.includes(cachedInfo.base)
      ? [cachedInfo.base, ...CLOUD_CODE_BASES.filter((b) => b !== cachedInfo.base)]
      : CLOUD_CODE_BASES;

  /** @type {string | null} */
  let lastError = null;
  let authFailed = false;

  for (const cloudBase of orderedBases) {
    const stepBudgetMs = remainingTimeoutMs(deadlineMs, timeoutMs);
    if (stepBudgetMs <= 0) {
      lastError = lastError ?? `Antigravity quota request failed: timed out after ${timeoutMs}ms`;
      break;
    }

    if (!projectId) {
      const resolved = await resolveProjectId(account.access, cloudBase, fetchFn, stepBudgetMs);
      projectId = resolved.projectId;
      if (projectId) {
        // Persist projectId now, but defer persisting `base` until retrieveUserQuotaSummary succeeds.
        writeCachedProjectInfo(credential.identity, { projectId }, options);
      } else if (resolved.authError) {
        authFailed = true;
        lastError = "Antigravity token rejected; run /login antigravity in Pi";
        if (resolved.status === 401) break;
        continue;
      } else if (resolved.error) {
        authFailed = false;
        lastError = `Antigravity project lookup failed: ${resolved.error}`;
        continue;
      }
    }
    if (!projectId) {
      authFailed = false;
      lastError = "Antigravity credential has no Cloud Code project id and loadCodeAssist did not return one";
      continue;
    }

    const quotaBudgetMs = remainingTimeoutMs(deadlineMs, timeoutMs);
    if (quotaBudgetMs <= 0) {
      lastError = lastError ?? `Antigravity quota request failed: timed out after ${timeoutMs}ms`;
      break;
    }

    const response = await requestJson(`${cloudBase}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${account.access}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": CLI_USER_AGENT,
      },
      body: JSON.stringify({ project: projectId }),
      fetchFn,
      timeoutMs: quotaBudgetMs,
    });

    if (!response.ok) {
      authFailed = Boolean(response.authError);
      lastError = response.authError
        ? "Antigravity token rejected; run /login antigravity in Pi"
        : `Antigravity quota request failed: ${response.error}`;
      if (response.status === 401) break;
      continue;
    }

    authFailed = false;

    const body = record(response.body) ?? {};
    const parsedGroups = (Array.isArray(body.groups) ? body.groups : [])
      .map((rawGroup) => record(rawGroup))
      .filter((group) => Array.isArray(group?.buckets) && group.buckets.length > 0)
      .map((group) => ({
        groupName: stringValue(group?.displayName) ?? "Models",
        buckets: (Array.isArray(group?.buckets) ? group.buckets : [])
          .map((rawBucket) => record(rawBucket))
          .filter(/** @returns {b is Record<string, unknown>} */ (b) => b !== null),
      }));

    const windows = windowsFromQuotaGroups(parsedGroups, now);

    if (windows.length === 0) {
      lastError = "Antigravity quota response contained no buckets (free tier may expose none for this account)";
      continue;
    }

    writeCachedProjectInfo(credential.identity, { projectId, base: cloudBase }, options);

    return {
      ...base,
      account: projectId ? `${displayIdentity(credential)} · ${projectId.slice(0, 8)}…` : displayIdentity(credential),
      plan: stringValue(body.paidTier) ?? stringValue(body.currentTier),
      windows,
      error: null,
      ok: true,
      provenance: "live-api",
      updatedAt: new Date(now).toISOString(),
    };
  }

  const suffix = authFailed ? ` (${describeOAuthClient({ env: options.env })})` : "";
  return degradedResult({ ...base, error: `${lastError ?? "Antigravity quota unavailable"}${suffix}`, now });
}

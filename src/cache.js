/**
 * Local response cache.
 *
 * Holds only the already-normalized report (percentages, windows, labels): no
 * access token, refresh token, API key, cookie or account e-mail beyond the
 * display identity the renderers already print.
 */

import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

import { ALL_FAMILIES } from "./families.js";
import { resolveCacheDir, writeFileAtomically } from "./fs-utils.js";
import { asRecord, computeWindowPace, sanitizeReportForExport } from "./model.js";
import { errorKind } from "./providers/error-kind.js";

export const DEFAULT_TTL_MS = 60_000;
export const TRANSIENT_ONLY_TTL_MS = 10_000;
export const DEFAULT_LOCK_STALE_MS = 25_000;
export const DEFAULT_LOCK_POLL_MS = 50;
export const DEFAULT_LOCK_WAIT_MS = 3_000;

const FUTURE_SKEW_TOLERANCE_MS = 60_000;
const MAX_STEPPED_POLL_MS = 150;

/** Extra families auto-discovered by collectQuota when no explicit family subset is requested. */
const AUTO_DISCOVERED_FAMILIES = new Set(["copilot", "openrouter"]);

/** Known canonical family names used to distinguish family-prefixed warnings from global warnings. */
const KNOWN_FAMILIES = new Set(ALL_FAMILIES);

/**
 * Filter non-object entries out of a provider list.
 *
 * @param {unknown} list
 * @returns {import("./model.js").QuotaResult[]}
 */
function sanitizeProviderArray(list) {
  if (!Array.isArray(list)) return [];
  return /** @type {import("./model.js").QuotaResult[]} */ (
    list.filter((item) => asRecord(item) !== null)
  );
}

/**
 * Filter non-object entries from `byFamily` buckets.
 *
 * @param {unknown} rawByFamily
 * @returns {Record<string, import("./model.js").QuotaResult[]> | undefined}
 */
function sanitizeByFamily(rawByFamily) {
  const obj = asRecord(rawByFamily);
  if (!obj) return undefined;
  /** @type {Record<string, import("./model.js").QuotaResult[]>} */
  const out = {};
  for (const [family, list] of Object.entries(obj)) {
    if (!Array.isArray(list)) continue;
    out[family] = sanitizeProviderArray(list);
  }
  return out;
}

/**
 * Filter non-string entries out of a report's `warnings` array.
 *
 * @param {unknown} list
 * @returns {string[]}
 */
function sanitizeWarnings(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((w) => typeof w === "string");
}

/**
 * Normalize a cached or incoming report so corrupt `null`/primitive elements
 * inside `providers`, `byFamily`, or `warnings` never cause `TypeError`s.
 *
 * @param {import("./engine.js").PiQuotaReport} report
 * @returns {import("./engine.js").PiQuotaReport}
 */
function sanitizeCachedReportShape(report) {
  const providers = sanitizeProviderArray(report.providers);
  const byFamily = sanitizeByFamily(report.byFamily);
  const warnings = sanitizeWarnings(report.warnings);
  return {
    ...report,
    providers,
    ...(byFamily !== undefined ? { byFamily } : {}),
    warnings,
  };
}

/**
 * Filter report warnings to those belonging to `allowedFamilies` plus unprefixed
 * global warnings (anything without a known family prefix).
 *
 * @param {string[] | undefined} warnings
 * @param {Set<string>} allowedFamilies
 * @param {Iterable<string>} [extraKnownFamilies]
 * @returns {string[]}
 */
function filterWarningsForFamilies(warnings, allowedFamilies, extraKnownFamilies = []) {
  if (!Array.isArray(warnings)) return [];
  const known = new Set(KNOWN_FAMILIES);
  for (const family of extraKnownFamilies) {
    if (family) known.add(family);
  }
  return warnings.filter((warning) => {
    const text = String(warning);
    const colon = text.indexOf(":");
    if (colon <= 0) return true;
    const prefix = text.slice(0, colon);
    if (allowedFamilies.has(prefix)) return true;
    if (known.has(prefix)) return false;
    return true;
  });
}

/**
 * Merge a partial report into an existing cached report so partial family queries
 * do not clobber other cached providers.
 *
 * @param {import("./engine.js").PiQuotaReport | null | undefined} existingReport
 * @param {import("./engine.js").PiQuotaReport} newReport
 * @returns {import("./engine.js").PiQuotaReport}
 */
export function mergeReportIntoCache(existingReport, newReport) {
  const cleanNew = sanitizeCachedReportShape(newReport);
  if (!existingReport || !asRecord(existingReport.byFamily)) return cleanNew;
  const cleanExisting = sanitizeCachedReportShape(existingReport);
  const existingByFamily = cleanExisting.byFamily ?? {};
  const newByFamily = cleanNew.byFamily ?? {};
  const mergedByFamily = { ...existingByFamily, ...newByFamily };
  const existingFamilies = Object.keys(existingByFamily);
  const newFamilies = Object.keys(newByFamily);
  const allFamilies = Array.from(new Set([...existingFamilies, ...newFamilies]));
  const providers = allFamilies.flatMap((family) => mergedByFamily[family] || []);

  const keptExistingWarnings = cleanExisting.warnings.filter((w) => {
    const family = w.split(":")[0];
    return !newFamilies.includes(family);
  });
  const seenPatterns = new Set();
  const warnings = [];
  for (const w of [...cleanNew.warnings, ...keptExistingWarnings]) {
    const pattern = w.replace(/\d+m ago/, "Xm ago").replace(/\d+s old/, "Xs old").replace(/\d+s\b/, "Xs");
    if (!seenPatterns.has(pattern)) {
      seenPatterns.add(pattern);
      warnings.push(w);
    }
  }

  const merged = {
    ...cleanExisting,
    ...cleanNew,
    providers,
    byFamily: mergedByFamily,
    warnings,
  };
  if (!("claude" in newByFamily) && cleanExisting.claudeSource !== undefined) {
    merged.claudeSource = cleanExisting.claudeSource;
  }
  return merged;
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string }} [options]
 * @returns {string}
 */
export function resolveCachePath(options = {}) {
  if (options.path) return options.path;
  return join(resolveCacheDir(options), "usage.json");
}

/**
 * Extract family names represented in a report.
 *
 * @param {import("./engine.js").PiQuotaReport | null | undefined} report
 * @returns {string[]}
 */
function familiesOfReport(report) {
  if (report?.byFamily && typeof report.byFamily === "object") {
    return Object.keys(report.byFamily);
  }
  return Array.from(new Set((report?.providers ?? []).map((p) => p?.family).filter(Boolean)));
}

/**
 * @param {{
 *   path?: string,
 *   ttlMs?: number,
 *   ignoreTtl?: boolean,
 *   now?: number,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 * }} [options]
 * @returns {{
 *   report: import("./engine.js").PiQuotaReport,
 *   ageMs: number,
 *   path: string,
 *   partial: boolean,
 *   excludedFamilies: string[],
 *   familySavedAt: Record<string, number>,
 * } | null}
 */
export function readCache(options = {}) {
  const path = options.path ?? resolveCachePath(options);
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now();

  let raw;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const envelope = /** @type {{ report?: import("./engine.js").PiQuotaReport, savedAt?: unknown, maxTtlMs?: unknown, partial?: unknown, excludedFamilies?: unknown, familySavedAt?: unknown }} */ (parsed);
  const rawReport = envelope.report;
  if (!rawReport || !asRecord(rawReport) || !Array.isArray(rawReport.providers)) return null;
  const report = sanitizeCachedReportShape(rawReport);

  const savedAt = typeof envelope.savedAt === "number" && Number.isFinite(envelope.savedAt) ? envelope.savedAt : null;
  if (savedAt === null) return null;

  const envelopeMaxTtlMs =
    typeof envelope.maxTtlMs === "number" && Number.isFinite(envelope.maxTtlMs) && envelope.maxTtlMs > 0
      ? envelope.maxTtlMs
      : null;
  const effectiveTtlMs = envelopeMaxTtlMs !== null ? Math.min(ttlMs, envelopeMaxTtlMs) : ttlMs;
  /** @param {number} ts */
  const isFreshTimestamp = (ts) => now - ts <= effectiveTtlMs && ts - now <= FUTURE_SKEW_TOLERANCE_MS;

  const excludedFamilies = Array.isArray(envelope.excludedFamilies)
    ? Array.from(
        new Set(
          envelope.excludedFamilies
            .map((fam) => (typeof fam === "string" ? fam.trim().toLowerCase() : ""))
            .filter(Boolean),
        ),
      ).sort()
    : [];

  const rawFamilySavedAt =
    envelope.familySavedAt && typeof envelope.familySavedAt === "object" && !Array.isArray(envelope.familySavedAt)
      ? /** @type {Record<string, unknown>} */ (envelope.familySavedAt)
      : null;

  const allFamilies = familiesOfReport(report);
  /** @type {Record<string, number>} */
  const allFamilySavedAt = {};
  for (const family of allFamilies) {
    const rawTs = rawFamilySavedAt?.[family];
    allFamilySavedAt[family] = typeof rawTs === "number" && Number.isFinite(rawTs) ? rawTs : savedAt;
  }

  let effectiveReport = report;
  /** @type {Record<string, number>} */
  let survivingFamilySavedAt = { ...allFamilySavedAt };
  let droppedExpired = false;

  if (!options.ignoreTtl) {
    if (allFamilies.length === 0) {
      if (!isFreshTimestamp(savedAt)) return null;
    } else {
      const freshFamilies = allFamilies.filter((family) => isFreshTimestamp(allFamilySavedAt[family]));
      if (freshFamilies.length === 0) return null;
      if (freshFamilies.length < allFamilies.length) {
        const freshSet = new Set(freshFamilies);
        const expiredSet = new Set(allFamilies.filter((family) => !freshSet.has(family)));
        effectiveReport = {
          ...report,
          providers: report.providers.filter((provider) => freshSet.has(provider.family)),
          byFamily: report.byFamily
            ? Object.fromEntries(Object.entries(report.byFamily).filter(([family]) => freshSet.has(family)))
            : report.byFamily,
          warnings: (report.warnings ?? []).filter((warning) => {
            const family = String(warning).split(":")[0];
            return !expiredSet.has(family);
          }),
        };
        survivingFamilySavedAt = Object.fromEntries(
          freshFamilies.map((family) => [family, allFamilySavedAt[family]]),
        );
        droppedExpired = true;
      }
    }
  }

  // Re-link deserialized `byFamily` buckets to share object references with
  // `providers` so window refresh and downstream export sanitization do not
  // recompute every window twice.
  if (effectiveReport.byFamily && typeof effectiveReport.byFamily === "object") {
    /** @type {Map<string, import("./model.js").QuotaResult[]>} */
    const providersByFamily = new Map();
    for (const provider of effectiveReport.providers) {
      const fam = typeof provider.family === "string" ? provider.family : "";
      let bucket = providersByFamily.get(fam);
      if (!bucket) {
        bucket = [];
        providersByFamily.set(fam, bucket);
      }
      bucket.push(provider);
    }
    for (const [family, list] of Object.entries(effectiveReport.byFamily)) {
      if (!Array.isArray(list)) continue;
      const bucket = providersByFamily.get(family);
      if (!bucket || bucket.length !== list.length) continue;
      for (let i = 0; i < list.length; i += 1) {
        list[i] = bucket[i];
      }
    }
  }

  /** @type {WeakSet<object>} */
  const refreshedWindows = new WeakSet();
  /** @param {import("./model.js").QuotaResult | undefined} provider */
  const refreshProviderWindows = (provider) => {
    for (const win of provider?.windows ?? []) {
      if (!win || typeof win !== "object" || refreshedWindows.has(win)) continue;
      refreshedWindows.add(win);
      if (win.resetsAt) {
        const parsedMs = Date.parse(win.resetsAt);
        if (!Number.isNaN(parsedMs)) {
          win.resetsInSec = Math.max(0, Math.round((parsedMs - now) / 1000));
          win.pace = computeWindowPace(win, now, { env: options.env });
        }
      }
    }
  };
  for (const provider of effectiveReport.providers) {
    refreshProviderWindows(provider);
  }
  if (effectiveReport.byFamily && typeof effectiveReport.byFamily === "object") {
    for (const list of Object.values(effectiveReport.byFamily)) {
      if (!Array.isArray(list)) continue;
      for (const provider of list) {
        refreshProviderWindows(provider);
      }
    }
  }

  const survivingTimestamps = Object.values(survivingFamilySavedAt);
  const ageMs = Math.max(
    0,
    !options.ignoreTtl && survivingTimestamps.length > 0
      ? now - Math.min(...survivingTimestamps)
      : now - savedAt,
  );

  return {
    report: effectiveReport,
    ageMs,
    path,
    partial: Boolean(envelope.partial) || droppedExpired,
    excludedFamilies,
    familySavedAt: survivingFamilySavedAt,
  };
}

/**
 * @param {import("./engine.js").PiQuotaReport} report
 * @param {{
 *   path?: string,
 *   now?: number,
 *   ttlMs?: number,
 *   maxTtlMs?: number,
 *   merge?: boolean,
 *   partial?: boolean,
 *   excludedFamilies?: Iterable<string>,
 *   existingHit?: { report: import("./engine.js").PiQuotaReport, partial?: boolean, excludedFamilies?: string[], familySavedAt?: Record<string, number> } | null,
 *   existingReport?: import("./engine.js").PiQuotaReport | null,
 *   existingPartial?: boolean,
 *   existingExcludedFamilies?: Iterable<string>,
 *   existingFamilySavedAt?: Record<string, number>,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 * }} [options]
 * @returns {{ ok: boolean, path: string, error?: string }}
 */
export function writeCache(report, options = {}) {
  const path = options.path ?? resolveCachePath(options);
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;

  /** @type {{ report: import("./engine.js").PiQuotaReport, partial?: boolean, excludedFamilies?: string[], familySavedAt?: Record<string, number> } | null} */
  let existing = null;
  if (options.merge) {
    if (Object.hasOwn(options, "existingHit")) {
      existing = options.existingHit ?? null;
    } else if (options.existingReport) {
      existing = {
        report: options.existingReport,
        partial: Boolean(options.existingPartial),
        excludedFamilies: options.existingExcludedFamilies
          ? Array.from(options.existingExcludedFamilies, (fam) => String(fam).trim().toLowerCase()).filter(Boolean)
          : [],
        familySavedAt: options.existingFamilySavedAt ?? {},
      };
    } else {
      existing = readCache({ ...options, path, now, ttlMs: Math.max(ttlMs, DEFAULT_TTL_MS), ignoreTtl: false });
    }
  }

  const newFamilies = familiesOfReport(report);
  /** @type {Record<string, number>} */
  const familySavedAt = {};
  let finalReport = report;
  if (existing?.report) {
    finalReport = mergeReportIntoCache(existing.report, report);
    const existingSavedAt = existing.familySavedAt ?? {};
    for (const family of familiesOfReport(existing.report)) {
      if (typeof existingSavedAt[family] === "number") {
        familySavedAt[family] = existingSavedAt[family];
      }
    }
  }
  for (const family of newFamilies) {
    familySavedAt[family] = now;
  }
  const finalFamilyList = familiesOfReport(finalReport);
  for (const family of finalFamilyList) {
    if (typeof familySavedAt[family] !== "number") {
      familySavedAt[family] = now;
    }
  }

  const finalPartial = options.merge
    ? Boolean(options.partial) && (!existing || Boolean(existing.partial))
    : Boolean(options.partial);

  const finalFamilies = new Set(finalFamilyList);
  const excludedCandidates = new Set();
  if (options.merge && Boolean(options.partial) && existing && !existing.partial) {
    for (const fam of existing.excludedFamilies ?? []) {
      const normalized = typeof fam === "string" ? fam.trim().toLowerCase() : "";
      if (normalized) excludedCandidates.add(normalized);
    }
  }
  if (options.excludedFamilies) {
    for (const fam of options.excludedFamilies) {
      const normalized = String(fam).trim().toLowerCase();
      if (normalized) excludedCandidates.add(normalized);
    }
  }
  const finalExcludedFamilies = Array.from(excludedCandidates)
    .filter((fam) => !finalFamilies.has(fam))
    .sort();

  const maxTtlMs =
    typeof options.maxTtlMs === "number" && Number.isFinite(options.maxTtlMs) && options.maxTtlMs > 0
      ? options.maxTtlMs
      : undefined;

  const payload = JSON.stringify({
    savedAt: now,
    ...(maxTtlMs !== undefined ? { maxTtlMs } : {}),
    partial: finalPartial,
    excludedFamilies: finalExcludedFamilies,
    familySavedAt,
    report: sanitizeReportForExport(finalReport),
  });

  try {
    writeFileAtomically(path, payload, { mode: 0o600, dirMode: 0o700 });
    return { ok: true, path };
  } catch (error) {
    return { ok: false, path, error: /** @type {{ message?: string }} */ (error)?.message ?? String(error) };
  }
}

/**
 * @param {{ path?: string, env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {{ removed: boolean, path: string }}
 */
export function clearCache(options = {}) {
  const path = options.path ?? resolveCachePath(options);
  try {
    unlinkSync(path);
    return { removed: true, path };
  } catch {
    return { removed: false, path };
  }
}

/**
 * @param {{ path?: string, env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {{ exists: boolean, path: string, sizeBytes: number | null }}
 */
export function describeCache(options = {}) {
  const path = options.path ?? resolveCachePath(options);
  try {
    const stats = statSync(path);
    return { exists: true, path, sizeBytes: stats.size };
  } catch {
    return { exists: false, path, sizeBytes: null };
  }
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolve the single-flight lockfile path adjacent to `usage.json`.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string }} [options]
 * @returns {string}
 */
export function resolveFetchLockPath(options = {}) {
  const cachePath = options.path ?? resolveCachePath(options);
  return join(dirname(cachePath), "fetch.lock");
}

/**
 * Read the age and owner PID of an existing lockfile, returning `null` if it
 * no longer exists.
 *
 * @param {string} lockPath
 * @returns {{ ageMs: number, pid: number | null } | null}
 */
function readLockInfo(lockPath) {
  const now = Date.now();
  let pid = null;
  try {
    const raw = readFileSync(lockPath, { encoding: "utf-8", flag: "r" });
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        pid = parsed.pid;
      }
      if (typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)) {
        return { ageMs: now - parsed.createdAt, pid };
      }
    }
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error)?.code === "ENOENT") return null;
  }
  try {
    const stat = statSync(lockPath);
    return { ageMs: now - stat.mtimeMs, pid };
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error)?.code === "ENOENT") return null;
    return { ageMs: 0, pid };
  }
}

/**
 * True when `pid` belongs to another process that no longer exists (`ESRCH`).
 *
 * @param {number | null} pid
 * @returns {boolean}
 */
function isDeadLockPid(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return /** @type {{ code?: string }} */ (error)?.code === "ESRCH";
  }
}

/**
 * @param {{ ageMs: number, pid: number | null }} info
 * @param {number} lockStaleMs
 * @returns {boolean}
 */
function isLockStale(info, lockStaleMs) {
  return info.ageMs >= lockStaleMs || isDeadLockPid(info.pid);
}

/** @type {Set<{ acquired: boolean, lockPath: string, nonce: string }>} */
const activeFetchLocks = new Set();
let fetchLockExitAttached = false;

function releaseAllActiveFetchLocks() {
  for (const lock of [...activeFetchLocks]) {
    releaseFetchLock(lock);
  }
  activeFetchLocks.clear();
  detachFetchLockExitHandler();
}

function attachFetchLockExitHandler() {
  if (fetchLockExitAttached || typeof process === "undefined" || typeof process.once !== "function") return;
  fetchLockExitAttached = true;
  process.once("exit", releaseAllActiveFetchLocks);
}

function detachFetchLockExitHandler() {
  if (!fetchLockExitAttached || typeof process === "undefined" || typeof process.off !== "function") return;
  fetchLockExitAttached = false;
  process.off("exit", releaseAllActiveFetchLocks);
}

/**
 * @param {string} lockPath
 * @param {string} nonce
 * @returns {{ acquired: true, lockPath: string, nonce: string }}
 */
function registerAcquiredLock(lockPath, nonce) {
  const lock = { acquired: /** @type {const} */ (true), lockPath, nonce };
  activeFetchLocks.add(lock);
  attachFetchLockExitHandler();
  return lock;
}

/**
 * Atomically create the exclusive lockfile with `{ pid, createdAt, nonce }`.
 *
 * @param {string} lockPath
 * @param {string} nonce
 * @param {boolean} [ensureDir]
 */
function createLockFile(lockPath, nonce, ensureDir = true) {
  if (ensureDir) {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  }
  let fd;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (!ensureDir && /** @type {{ code?: string }} */ (error)?.code === "ENOENT") {
      mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
      fd = openSync(lockPath, "wx", 0o600);
    } else {
      throw error;
    }
  }
  let wrote = false;
  try {
    const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), nonce });
    writeSync(fd, payload, null, "utf-8");
    wrote = true;
  } finally {
    closeSync(fd);
    if (!wrote) {
      try {
        rmSync(lockPath, { force: true });
      } catch {}
    }
  }
}

/**
 * Cheap stat fingerprint (`mtimeMs:size:ino`) for detecting external atomic
 * updates to `usage.json` without re-reading and re-parsing JSON on every poll.
 *
 * @param {string} filePath
 * @returns {string | null}
 */
function statFingerprint(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return null;
  }
}

/**
 * Try to acquire the single-flight fetch lock, evicting a stale or dead-PID lock once.
 *
 * @param {string} lockPath
 * @param {number} lockStaleMs
 * @param {boolean} [ensureDir]
 * @returns {{ acquired: boolean, lockPath?: string, nonce?: string, busy?: boolean }}
 */
function tryAcquireFetchLock(lockPath, lockStaleMs, ensureDir = true) {
  const nonce = randomBytes(8).toString("hex");
  try {
    createLockFile(lockPath, nonce, ensureDir);
    return registerAcquiredLock(lockPath, nonce);
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error)?.code !== "EEXIST") {
      return { acquired: false };
    }
  }

  const info = readLockInfo(lockPath);
  if (info === null) {
    try {
      createLockFile(lockPath, nonce, false);
      return registerAcquiredLock(lockPath, nonce);
    } catch (error) {
      if (/** @type {{ code?: string }} */ (error)?.code === "EEXIST") {
        return { acquired: false, busy: true };
      }
      return { acquired: false };
    }
  }

  if (!isLockStale(info, lockStaleMs)) {
    return { acquired: false, busy: true };
  }

  // Guard stale-lock eviction + fresh lock creation behind a short exclusive
  // `.evict` lock so two concurrent callers observing the same expired lock
  // cannot unlink each other's freshly created `fetch.lock`.
  const evictPath = `${lockPath}.evict`;
  const evictNonce = randomBytes(8).toString("hex");
  const evictStaleMs = Math.min(5_000, Math.max(50, lockStaleMs));
  /** @type {{ acquired: true, lockPath: string, nonce: string } | null} */
  let evictLock = null;
  try {
    createLockFile(evictPath, evictNonce, false);
    evictLock = registerAcquiredLock(evictPath, evictNonce);
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error)?.code !== "EEXIST") {
      return { acquired: false };
    }
    const evictInfo = readLockInfo(evictPath);
    if (evictInfo !== null && isLockStale(evictInfo, evictStaleMs)) {
      try {
        rmSync(evictPath, { force: true });
      } catch {}
      try {
        createLockFile(evictPath, evictNonce, false);
        evictLock = registerAcquiredLock(evictPath, evictNonce);
      } catch (retryError) {
        if (/** @type {{ code?: string }} */ (retryError)?.code === "EEXIST") {
          return { acquired: false, busy: true };
        }
        return { acquired: false };
      }
    } else {
      return { acquired: false, busy: true };
    }
  }

  try {
    const currentInfo = readLockInfo(lockPath);
    if (currentInfo !== null && !isLockStale(currentInfo, lockStaleMs)) {
      return { acquired: false, busy: true };
    }
    if (currentInfo !== null) {
      try {
        rmSync(lockPath, { force: true });
      } catch {}
    }
    try {
      createLockFile(lockPath, nonce, false);
      return registerAcquiredLock(lockPath, nonce);
    } catch (error) {
      if (/** @type {{ code?: string }} */ (error)?.code === "EEXIST") {
        return { acquired: false, busy: true };
      }
      return { acquired: false };
    }
  } finally {
    if (evictLock) {
      releaseFetchLock(evictLock);
    }
  }
}

/**
 * Release a lockfile only if its stored nonce still matches ours.
 *
 * @param {{ acquired: boolean, lockPath?: string, nonce?: string } | null | undefined} lock
 */
function releaseFetchLock(lock) {
  if (!lock?.acquired || !lock.lockPath || !lock.nonce) return;
  activeFetchLocks.delete(/** @type {{ acquired: boolean, lockPath: string, nonce: string }} */ (lock));
  if (activeFetchLocks.size === 0) detachFetchLockExitHandler();
  try {
    const raw = readFileSync(lock.lockPath, { encoding: "utf-8", flag: "r" });
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.nonce === lock.nonce) {
      rmSync(lock.lockPath, { force: true });
    }
  } catch {
    // Already removed or unreadable; never unlink blindly.
  }
}

/**
 * True when every configured (non-`notConfigured`) provider in `report` failed
 * with a transient network/5xx error (and none are rate-limited/throttled).
 *
 * @param {import("./engine.js").PiQuotaReport | null | undefined} report
 * @returns {boolean}
 */
function isAllTransientFailureReport(report) {
  const active = sanitizeProviderArray(report?.providers).filter((p) => p.notConfigured !== true);
  return active.length > 0 && active.every((p) => p.ok !== true && errorKind(p.error) === "transient");
}

/**
 * Check whether the cache on disk currently satisfies the requested query.
 *
 * @param {Parameters<typeof withCache>[0]} options
 * @param {{
 *   requested: string[] | undefined,
 *   isPartial: boolean,
 *   excludeSet: Set<string>,
 *   hasExclusions: boolean,
 *   required: string[] | null,
 *   hasRequired: boolean,
 * }} query
 * @param {number} now
 * @returns {{ report: import("./engine.js").PiQuotaReport, cached: true, ageMs: number } | null}
 */
function findMatchingCacheHit(options, query, now) {
  const existingHit = readCache({ ...options, now });
  if (!existingHit) return null;

  const cachedByFamily = existingHit.report.byFamily ?? {};
  const cachedFamilies = Object.keys(cachedByFamily);

  if (query.isPartial && query.requested) {
    const allPresent = query.requested.every((fam) => fam in cachedByFamily);
    if (!allPresent) return null;
    const requestedSet = new Set(query.requested);
    const filteredReport = {
      ...existingHit.report,
      providers: existingHit.report.providers.filter((p) => requestedSet.has(p.family)),
      byFamily: Object.fromEntries(
        Object.entries(cachedByFamily).filter(([fam]) => requestedSet.has(fam)),
      ),
      warnings: filterWarningsForFamilies(existingHit.report.warnings, requestedSet, cachedFamilies),
    };
    const requestedTimestamps = query.requested
      .map((fam) => existingHit.familySavedAt?.[fam])
      .filter((ts) => typeof ts === "number");
    const ageMs =
      requestedTimestamps.length > 0
        ? Math.max(0, now - Math.min(...requestedTimestamps))
        : existingHit.ageMs;
    return { report: filteredReport, cached: true, ageMs };
  }

  const hasAllRequired = !query.hasRequired || (query.required ?? []).every((fam) => fam in cachedByFamily);
  const existingExcluded = existingHit.excludedFamilies ?? [];
  const exclusionsCompatible = existingExcluded.every((fam) => query.excludeSet.has(fam));
  const canUseHit = !existingHit.partial && hasAllRequired && exclusionsCompatible;
  if (!canUseHit) return null;

  if (query.hasRequired || query.hasExclusions) {
    const allowedSet =
      query.hasRequired && query.required
        ? new Set([...query.required, ...AUTO_DISCOVERED_FAMILIES])
        : new Set(cachedFamilies);
    for (const excluded of query.excludeSet) allowedSet.delete(excluded);
    const filteredByFamily = Object.fromEntries(
      Object.entries(cachedByFamily).filter(([fam]) => allowedSet.has(fam)),
    );
    const filteredReport = {
      ...existingHit.report,
      providers: existingHit.report.providers.filter((p) => allowedSet.has(p.family)),
      byFamily: filteredByFamily,
      warnings: filterWarningsForFamilies(existingHit.report.warnings, allowedSet, cachedFamilies),
    };
    const ageFamilies =
      query.hasRequired && query.required && query.required.length > 0
        ? query.required
        : Object.keys(filteredByFamily);
    const requiredTimestamps = ageFamilies
      .map((fam) => existingHit.familySavedAt?.[fam])
      .filter((ts) => typeof ts === "number");
    const ageMs =
      requiredTimestamps.length > 0
        ? Math.max(0, now - Math.min(...requiredTimestamps))
        : existingHit.ageMs;
    return { report: filteredReport, cached: true, ageMs };
  }
  return { report: existingHit.report, cached: true, ageMs: existingHit.ageMs };
}

/**
 * Read-through helper: return a fresh cached report or refresh it.
 *
 * Uses a cross-process single-flight lockfile (`<cacheDir>/fetch.lock`) on
 * cache misses so concurrent CLI/bar/TUI callers wait briefly for the sibling
 * refresh instead of stampeding upstream quota endpoints.
 *
 * @param {{
 *   ttlMs?: number,
 *   now?: number,
 *   force?: boolean,
 *   lock?: boolean,
 *   lockStaleMs?: number,
 *   lockPollMs?: number,
 *   lockWaitMs?: number,
 *   path?: string,
 *   families?: string[],
 *   requiredFamilies?: string[],
 *   excludeFamilies?: Set<string> | string[],
 *   merge?: boolean,
 *   partial?: boolean,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 * }} options
 * @param {() => Promise<import("./engine.js").PiQuotaReport>} loader
 * @returns {Promise<{ report: import("./engine.js").PiQuotaReport, cached: boolean, ageMs: number }>}
 */
export async function withCache(options, loader) {
  const now = options.now ?? Date.now();
  const requested = options.families;
  const isPartial = Array.isArray(requested) && requested.length > 0;
  const excludeSet = new Set(
    options.excludeFamilies
      ? Array.from(options.excludeFamilies, (fam) => String(fam).trim().toLowerCase()).filter(Boolean)
      : [],
  );
  const hasExclusions = excludeSet.size > 0;
  const hasRequired = Array.isArray(options.requiredFamilies);
  const required = hasRequired
    ? options.requiredFamilies.filter((fam) => !excludeSet.has(fam))
    : null;
  const query = { requested, isPartial, excludeSet, hasExclusions, required, hasRequired };

  if (!options.force) {
    const initialHit = findMatchingCacheHit(options, query, now);
    if (initialHit) return initialHit;
  }

  const useLock = !options.force && options.lock !== false;
  /** @type {{ acquired: boolean, lockPath?: string, nonce?: string, busy?: boolean } | null} */
  let lock = null;

  if (useLock) {
    const cachePath = options.path ?? resolveCachePath(options);
    const lockPath = resolveFetchLockPath(options);
    const lockStaleMs =
      typeof options.lockStaleMs === "number" && Number.isFinite(options.lockStaleMs) && options.lockStaleMs > 0
        ? options.lockStaleMs
        : DEFAULT_LOCK_STALE_MS;
    const lockPollMs =
      typeof options.lockPollMs === "number" && Number.isFinite(options.lockPollMs) && options.lockPollMs > 0
        ? options.lockPollMs
        : DEFAULT_LOCK_POLL_MS;
    const lockWaitMs =
      typeof options.lockWaitMs === "number" && Number.isFinite(options.lockWaitMs) && options.lockWaitMs >= 0
        ? options.lockWaitMs
        : DEFAULT_LOCK_WAIT_MS;

    try {
      mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    } catch {
      // Fall through: tryAcquireFetchLock degrades gracefully when dir cannot be created.
    }

    lock = tryAcquireFetchLock(lockPath, lockStaleMs, false);
    if (!lock.acquired && lock.busy) {
      let lastCacheFp = statFingerprint(cachePath);
      const maxDelayMs = Math.max(MAX_STEPPED_POLL_MS, lockPollMs);
      let attempt = 0;
      const deadline = Date.now() + lockWaitMs;
      while (Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const steppedDelayMs = Math.min(maxDelayMs, lockPollMs * Math.min(3, attempt + 1));
        attempt += 1;
        await sleepMs(Math.min(steppedDelayMs, remaining));
        const nextCacheFp = statFingerprint(cachePath);
        if (nextCacheFp !== lastCacheFp) {
          lastCacheFp = nextCacheFp;
          if (nextCacheFp !== null) {
            const polledHit = findMatchingCacheHit(options, query, options.now ?? Date.now());
            if (polledHit) return polledHit;
          }
        }
        const retry = tryAcquireFetchLock(lockPath, lockStaleMs, false);
        if (retry.acquired) {
          lock = retry;
          const postAcquireHit = findMatchingCacheHit(options, query, options.now ?? Date.now());
          if (postAcquireHit) {
            releaseFetchLock(lock);
            return postAcquireHit;
          }
          break;
        }
        if (!retry.busy) break;
      }
      if (!lock.acquired) {
        const finalHit = findMatchingCacheHit(options, query, options.now ?? Date.now());
        if (finalHit) return finalHit;
      }
    }
  }

  try {
    const report = await loader();
    const writeNow = options.now ?? Date.now();
    const effectiveTtlMs =
      typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_TTL_MS;
    const shouldMerge = isPartial || hasExclusions || Boolean(options.merge);
    const isWritePartial = isPartial || Boolean(options.partial);
    const freshExisting = shouldMerge
      ? readCache({ ...options, now: writeNow, ttlMs: Math.max(effectiveTtlMs, DEFAULT_TTL_MS), ignoreTtl: false })
      : null;
    const mergedForTtl =
      shouldMerge && freshExisting?.report ? mergeReportIntoCache(freshExisting.report, report) : report;
    const transientOnly = isAllTransientFailureReport(mergedForTtl);
    writeCache(report, {
      ...options,
      now: writeNow,
      maxTtlMs: transientOnly ? TRANSIENT_ONLY_TTL_MS : undefined,
      merge: shouldMerge,
      partial: isWritePartial,
      excludedFamilies: hasExclusions ? excludeSet : undefined,
      existingHit: freshExisting,
    });
    return { report, cached: false, ageMs: 0 };
  } finally {
    releaseFetchLock(lock);
  }
}

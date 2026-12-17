/**
 * Per-provider backoff for throttled usage endpoints.
 *
 * The lesson this encodes: polling Anthropic's usage endpoint once a minute
 * gets it rate-limited, and the `retry-after` header is not always honest
 * (`retry in 0s` while still answering 429). Without a persisted backoff, every
 * process restart resumes hammering and the card stays degraded for longer than
 * it needs to.
 *
 * A throttled family is skipped entirely until its backoff expires; the sticky
 * layer then republishes the previous good snapshot, so the card survives.
 */

import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { resolveCacheDir, writeFileAtomically } from "../fs-utils.js";
import { errorKind } from "./error-kind.js";

const DEFAULT_BACKOFF_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;

/** @type {Map<string, { mtimeMs: number, ctimeMs: number, ino: number, size: number, state: Record<string, number> }>} */
const backoffFileMemCache = new Map();

/** @type {Map<string, { mtimeMs: number, ctimeMs: number, ino: number, size: number, entry: { key: string, untilMs: number } | null }>} */
const backoffKeyMemCache = new Map();

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string, backoffPath?: string }} [options]
 * @returns {string | null}
 */
function explicitBackoffPath(options = {}) {
  return options.path ?? options.backoffPath ?? null;
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string, backoffPath?: string }} [options]
 * @returns {string}
 */
export function resolveBackoffPath(options = {}) {
  const explicit = explicitBackoffPath(options);
  if (explicit) return explicit;
  return join(resolveCacheDir(options), "backoff.json");
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {string}
 */
export function resolveBackoffDir(options = {}) {
  return join(resolveCacheDir(options), "backoff");
}

/**
 * Build a source-scoped backoff key (`${family}:${sourceKind}`) when `sourceKind`
 * is present, or bare `family` otherwise.
 *
 * @param {string} family
 * @param {string | null | undefined} [sourceKind]
 * @returns {string}
 */
export function backoffKey(family, sourceKind) {
  return typeof sourceKind === "string" && sourceKind.trim() !== "" ? `${family}:${sourceKind.trim()}` : family;
}

/**
 * @param {string} key
 * @returns {string}
 */
function safeKeyFilename(key) {
  let encoded = String(key).replace(/[^a-zA-Z0-9._-]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
  if (encoded === "" || encoded.startsWith(".")) {
    encoded = encoded.replace(/^\.+/, (dots) => "%2E".repeat(dots.length)) || "_";
  }
  return `${encoded}.json`;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finiteUntilMs(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * @param {unknown} parsed
 * @returns {Record<string, number>}
 */
function sanitizeBackoffMap(parsed) {
  /** @type {Record<string, number>} */
  const clean = {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return clean;
  for (const [key, value] of Object.entries(parsed)) {
    const untilMs = finiteUntilMs(value);
    if (untilMs !== null) clean[key] = untilMs;
  }
  return clean;
}

/**
 * Read a single-file backoff map (either explicit `path` or legacy `backoff.json`).
 *
 * @param {string} filePath
 * @returns {Record<string, number>}
 */
function readBackoffFile(filePath) {
  try {
    const stat = statSync(filePath);
    const cached = backoffFileMemCache.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.ino === stat.ino &&
      cached.size === stat.size
    ) {
      return { ...cached.state };
    }
    const parsed = JSON.parse(readFileSync(filePath, { encoding: "utf-8", flag: "r" }));
    const state = sanitizeBackoffMap(parsed);
    backoffFileMemCache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      size: stat.size,
      state: { ...state },
    });
    return state;
  } catch {
    backoffFileMemCache.delete(filePath);
    return {};
  }
}

/**
 * @param {string} filePath
 * @param {Record<string, number>} state
 * @returns {boolean}
 */
function writeBackoffFile(filePath, state) {
  try {
    writeFileAtomically(filePath, JSON.stringify(state), { mode: 0o600, dirMode: 0o700 });
    try {
      const stat = statSync(filePath);
      backoffFileMemCache.set(filePath, {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        size: stat.size,
        state: { ...state },
      });
    } catch {
      backoffFileMemCache.delete(filePath);
    }
    return true;
  } catch {
    backoffFileMemCache.delete(filePath);
    return false;
  }
}

/**
 * Read one per-key backoff file from `<cacheDir>/backoff/<safeKey>.json`.
 *
 * @param {string} filePath
 * @returns {{ key: string, untilMs: number } | null}
 */
function readBackoffKeyFile(filePath) {
  try {
    const stat = statSync(filePath);
    const cached = backoffKeyMemCache.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.ino === stat.ino &&
      cached.size === stat.size
    ) {
      return cached.entry ? { ...cached.entry } : null;
    }
    const parsed = JSON.parse(readFileSync(filePath, { encoding: "utf-8", flag: "r" }));
    const untilMs = finiteUntilMs(parsed?.untilMs);
    const key = typeof parsed?.key === "string" && parsed.key ? parsed.key : null;
    const entry = key && untilMs !== null ? { key, untilMs } : null;
    backoffKeyMemCache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      size: stat.size,
      entry: entry ? { ...entry } : null,
    });
    return entry;
  } catch {
    backoffKeyMemCache.delete(filePath);
    return null;
  }
}

/**
 * @param {string} filePath
 * @param {string} key
 * @param {number} untilMs
 * @returns {boolean}
 */
function writeBackoffKeyFile(filePath, key, untilMs) {
  try {
    writeFileAtomically(filePath, JSON.stringify({ key, untilMs }), { mode: 0o600, dirMode: 0o700 });
    try {
      const stat = statSync(filePath);
      backoffKeyMemCache.set(filePath, {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        size: stat.size,
        entry: { key, untilMs },
      });
    } catch {
      backoffKeyMemCache.delete(filePath);
    }
    return true;
  } catch {
    backoffKeyMemCache.delete(filePath);
    return false;
  }
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string, backoffPath?: string }} [options]
 * @returns {Record<string, number>}
 */
export function readBackoff(options = {}) {
  const explicit = explicitBackoffPath(options);
  if (explicit) {
    return readBackoffFile(explicit);
  }

  // Merge legacy monolithic backoff.json (read-only) with per-key files;
  // per-key files take precedence over legacy entries for the same key.
  const state = readBackoffFile(resolveBackoffPath(options));
  const dir = resolveBackoffDir(options);
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return state;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const entry = readBackoffKeyFile(join(dir, name));
    if (entry) state[entry.key] = entry.untilMs;
  }
  return state;
}

/**
 * Capture a lightweight per-run snapshot of the backoff directory and legacy
 * `backoff.json` so `collectQuota()` can check multiple credentials without
 * repeating `statSync` ENOENT probes for every key.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {{ backoffDir: string, keyFiles: Set<string> | null, legacyState: Record<string, number> }}
 */
export function createBackoffSnapshot(options = {}) {
  const backoffDir = resolveBackoffDir(options);
  const legacyState = readBackoffFile(resolveBackoffPath(options));
  /** @type {Set<string> | null} */
  let keyFiles = null;
  try {
    const entries = readdirSync(backoffDir);
    keyFiles = new Set(entries.filter((name) => name.endsWith(".json")));
  } catch {
    keyFiles = null;
  }
  return { backoffDir, keyFiles, legacyState };
}

/**
 * @param {string} family
 * @param {{
 *   now?: number,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   path?: string,
 *   backoffPath?: string,
 *   snapshot?: { backoffDir: string, keyFiles: Set<string> | null, legacyState: Record<string, number> },
 * }} [options]
 * @returns {{ active: boolean, untilMs: number | null, secondsLeft: number | null }}
 */
export function backoffState(family, options = {}) {
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const explicit = explicitBackoffPath(options);
  let rawUntil = null;
  if (explicit) {
    rawUntil = readBackoffFile(explicit)[family] ?? null;
  } else if (options.snapshot) {
    const fileName = safeKeyFilename(family);
    if (options.snapshot.keyFiles?.has(fileName)) {
      const perKey = readBackoffKeyFile(join(options.snapshot.backoffDir, fileName));
      rawUntil = perKey ? perKey.untilMs : (options.snapshot.legacyState[family] ?? null);
    } else {
      rawUntil = options.snapshot.legacyState[family] ?? null;
    }
  } else {
    const keyPath = join(resolveBackoffDir(options), safeKeyFilename(family));
    const perKey = readBackoffKeyFile(keyPath);
    if (perKey) {
      rawUntil = perKey.untilMs;
    } else {
      rawUntil = readBackoffFile(resolveBackoffPath(options))[family] ?? null;
    }
  }
  const untilMs = finiteUntilMs(rawUntil);
  if (untilMs === null || untilMs <= now) {
    return { active: false, untilMs, secondsLeft: null };
  }
  return { active: true, untilMs, secondsLeft: Math.max(1, Math.ceil((untilMs - now) / 1000)) };
}

/**
 * Record a throttle for a key (source-scoped `${family}:${sourceKind}` or bare `family`).
 *
 * @param {string} family
 * @param {{ retryAfterSec?: number | null, now?: number, env?: Record<string, string | undefined>, home?: string, path?: string, backoffPath?: string }} [options]
 * @returns {{ untilMs: number, seconds: number }}
 */
export function recordBackoff(family, options = {}) {
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const retryAfterMs =
    typeof options.retryAfterSec === "number" && Number.isFinite(options.retryAfterSec) && options.retryAfterSec > 0
      ? options.retryAfterSec * 1000
      : DEFAULT_BACKOFF_MS;
  const duration = Math.min(Math.max(retryAfterMs, DEFAULT_BACKOFF_MS), MAX_BACKOFF_MS);
  const untilMs = now + duration;

  const explicit = explicitBackoffPath(options);
  if (explicit) {
    const state = readBackoffFile(explicit);
    state[family] = untilMs;
    writeBackoffFile(explicit, state);
  } else {
    const keyPath = join(resolveBackoffDir(options), safeKeyFilename(family));
    writeBackoffKeyFile(keyPath, family, untilMs);
  }
  return { untilMs, seconds: Math.round(duration / 1000) };
}

/**
 * @param {string} family
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string, backoffPath?: string }} [options]
 * @returns {boolean}
 */
export function clearBackoff(family, options = {}) {
  const explicit = explicitBackoffPath(options);
  if (explicit) {
    const state = readBackoffFile(explicit);
    if (!(family in state)) return false;
    delete state[family];
    return writeBackoffFile(explicit, state);
  }

  let removed = false;
  const keyPath = join(resolveBackoffDir(options), safeKeyFilename(family));
  try {
    statSync(keyPath);
    rmSync(keyPath, { force: true });
    backoffKeyMemCache.delete(keyPath);
    removed = true;
  } catch {
    backoffKeyMemCache.delete(keyPath);
  }

  const legacyPath = resolveBackoffPath(options);
  const legacyState = readBackoffFile(legacyPath);
  if (family in legacyState) {
    delete legacyState[family];
    if (Object.keys(legacyState).length === 0) {
      try {
        rmSync(legacyPath, { force: true });
      } catch {}
      backoffFileMemCache.delete(legacyPath);
    } else {
      writeBackoffFile(legacyPath, legacyState);
    }
    removed = true;
  }
  return removed;
}

/**
 * True when an error is a throttle worth backing off from.
 *
 * @param {string | null} error
 * @returns {boolean}
 */
export function isThrottled(error) {
  return errorKind(error) === "throttle";
}

/**
 * True when an error represents an authentication or credential failure rather than
 * a rate-limiting throttle. Authentication failures supersede throttling because
 * waiting out a backoff window cannot fix an expired or invalid credential.
 *
 * Derived directly from `errorKind()` so backoff, sticky, and UI classification
 * never diverge.
 *
 * @param {string | null} error
 * @returns {boolean}
 */
export function isAuthFailure(error) {
  const kind = errorKind(error);
  return kind === "auth" || kind === "expired" || kind === "missing";
}

/**
 * Extract a retry hint from an error string such as "retry in 212s".
 *
 * @param {string | null} error
 * @returns {number | null}
 */
export function retryAfterFromError(error) {
  const match = typeof error === "string" ? error.match(/retry in (\d+)s/) : null;
  return match ? Number(match[1]) : null;
}

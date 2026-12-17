/**
 * Lazy public Statuspage.io incident lookup for transiently-degraded providers.
 *
 * Queries public Statuspage v2 JSON endpoints with zero authentication headers
 * and caches results for 5 minutes under `<cacheDir>/incidents.json`. Never
 * throws; network or cache errors degrade cleanly to `null`.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { resolveCacheDir, writeFileAtomically } from "../fs-utils.js";
import { redact, requestJson } from "../http.js";
import { asRecord, finiteNumber, stringValue } from "../model.js";

/** Public Statuspage.io v2 endpoints keyed by canonical family name. */
export const INCIDENT_ENDPOINTS = Object.freeze({
  claude: "https://status.anthropic.com/api/v2/status.json",
  codex: "https://status.openai.com/api/v2/status.json",
  copilot: "https://www.githubstatus.com/api/v2/status.json",
  "github-actions": "https://www.githubstatus.com/api/v2/status.json",
});

/** Incident status cache TTL (5 minutes). */
export const DEFAULT_INCIDENT_TTL_MS = 5 * 60_000;

/** Negative cache TTL for failed Statuspage probes (60 seconds). */
export const DEFAULT_NEGATIVE_INCIDENT_TTL_MS = 60_000;

/** Default short timeout for statuspage checks (4 seconds). */
export const DEFAULT_INCIDENT_TIMEOUT_MS = 4_000;

/**
 * Return the public Statuspage.io v2 URL for `family`, or `null` if none is registered.
 *
 * @param {string} family
 * @returns {string | null}
 */
export function incidentEndpointFor(family) {
  return Object.prototype.hasOwnProperty.call(INCIDENT_ENDPOINTS, family)
    ? INCIDENT_ENDPOINTS[/** @type {keyof typeof INCIDENT_ENDPOINTS} */ (family)]
    : null;
}

/**
 * Resolve `<cacheDir>/incidents.json`.
 *
 * @param {{ cachePath?: string, home?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {string}
 */
export function resolveIncidentsCachePath(options = {}) {
  if (stringValue(options.cachePath)) {
    return /** @type {string} */ (stringValue(options.cachePath));
  }
  return join(resolveCacheDir({ env: options.env, home: options.home }), "incidents.json");
}

/**
 * Parse a Statuspage.io v2 `/api/v2/status.json` payload.
 *
 * Returns `{ indicator, description }` only when `indicator` is non-empty and
 * not `"none"`; returns `null` when operational or unparsable.
 *
 * @param {unknown} body
 * @returns {import("../model.js").ProviderIncident | null}
 */
export function parseStatuspageBody(body) {
  const status = asRecord(asRecord(body)?.status);
  if (!status) return null;
  const indicator = stringValue(status.indicator)?.toLowerCase() ?? null;
  if (!indicator || indicator === "none") return null;
  const description = stringValue(status.description) ?? indicator;
  return {
    indicator: redact(indicator),
    description: redact(description),
  };
}

/**
 * @typedef {{ checkedAt: number, incident: import("../model.js").ProviderIncident | null, failed?: boolean }} CachedIncidentEntry
 */

/** @type {Map<string, { mtimeMs: number, ctimeMs: number, ino: number, size: number, state: Record<string, CachedIncidentEntry> }>} */
const incidentsCacheMem = new Map();

/**
 * Clone cached incident entries so callers cannot mutate the memoized copy.
 *
 * @param {Record<string, CachedIncidentEntry>} state
 * @returns {Record<string, CachedIncidentEntry>}
 */
function cloneIncidentEntries(state) {
  /** @type {Record<string, CachedIncidentEntry>} */
  const copy = {};
  for (const [url, entry] of Object.entries(state)) {
    copy[url] = {
      checkedAt: entry.checkedAt,
      incident: entry.incident ? { ...entry.incident } : null,
      ...(entry.failed === true ? { failed: true } : {}),
    };
  }
  return copy;
}

/**
 * Read cached incident entries from disk, ignoring missing or corrupt files.
 * Memoized by `(mtimeMs, ctimeMs, ino, size)` for long-lived `--watch`/`mcp`.
 *
 * @param {string} cachePath
 * @returns {Record<string, CachedIncidentEntry>}
 */
function readIncidentsCache(cachePath) {
  try {
    const stat = statSync(cachePath);
    const cached = incidentsCacheMem.get(cachePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.ino === stat.ino &&
      cached.size === stat.size
    ) {
      return cloneIncidentEntries(cached.state);
    }
    const parsed = asRecord(JSON.parse(readFileSync(cachePath, { encoding: "utf-8", flag: "r" })));
    if (!parsed) {
      incidentsCacheMem.delete(cachePath);
      return {};
    }
    /** @type {Record<string, CachedIncidentEntry>} */
    const clean = {};
    for (const [url, rawEntry] of Object.entries(parsed)) {
      const entry = asRecord(rawEntry);
      const checkedAt = finiteNumber(entry?.checkedAt);
      if (checkedAt === null) continue;
      const rawIncident = asRecord(entry?.incident);
      const indicator = stringValue(rawIncident?.indicator);
      const description = stringValue(rawIncident?.description);
      const incident =
        indicator && indicator.toLowerCase() !== "none"
          ? { indicator: redact(indicator), description: redact(description ?? indicator) }
          : null;
      clean[url] = {
        checkedAt,
        incident,
        ...(entry?.failed === true ? { failed: true } : {}),
      };
    }
    incidentsCacheMem.set(cachePath, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      size: stat.size,
      state: cloneIncidentEntries(clean),
    });
    return clean;
  } catch {
    incidentsCacheMem.delete(cachePath);
    return {};
  }
}

/**
 * Atomically write incident cache entries to disk, ignoring write errors.
 *
 * @param {string} cachePath
 * @param {Record<string, CachedIncidentEntry>} state
 */
function writeIncidentsCache(cachePath, state) {
  try {
    writeFileAtomically(cachePath, JSON.stringify(state), { mode: 0o600, dirMode: 0o700 });
    try {
      const stat = statSync(cachePath);
      incidentsCacheMem.set(cachePath, {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        size: stat.size,
        state: cloneIncidentEntries(state),
      });
    } catch {
      incidentsCacheMem.delete(cachePath);
    }
  } catch {
    incidentsCacheMem.delete(cachePath);
    // Best-effort cache write; incident lookup never fails the caller.
  }
}

/**
 * Check public Statuspage.io status for a list of families, deduplicating shared
 * status URLs (e.g. `copilot` and `github-actions`) and caching results for 5 minutes.
 *
 * @param {Iterable<string>} families
 * @param {{
 *   now?: number,
 *   ttlMs?: number,
 *   negativeTtlMs?: number,
 *   timeoutMs?: number,
 *   fetchFn?: typeof fetch,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   cachePath?: string,
 *   useCache?: boolean,
 * }} [options]
 * @returns {Promise<Record<string, import("../model.js").ProviderIncident | null>>}
 */
export async function checkIncidentsForFamilies(families, options = {}) {
  const now = options.now ?? Date.now();
  const ttlMs =
    typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_INCIDENT_TTL_MS;
  const negativeTtlMs =
    typeof options.negativeTtlMs === "number" && Number.isFinite(options.negativeTtlMs) && options.negativeTtlMs > 0
      ? options.negativeTtlMs
      : DEFAULT_NEGATIVE_INCIDENT_TTL_MS;
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_INCIDENT_TIMEOUT_MS;

  const familyList = Array.from(new Set(families));
  /** @type {Record<string, import("../model.js").ProviderIncident | null>} */
  const byFamily = {};
  /** @type {Map<string, string[]>} */
  const urlToFamilies = new Map();

  for (const family of familyList) {
    const url = incidentEndpointFor(family);
    if (!url) {
      byFamily[family] = null;
      continue;
    }
    const group = urlToFamilies.get(url);
    if (group) group.push(family);
    else urlToFamilies.set(url, [family]);
  }

  if (urlToFamilies.size === 0) return byFamily;

  // Keep unit tests with injected `fetchFn` hermetic unless an isolated
  // `home` or `cachePath` is supplied.
  const useDiskCache =
    options.useCache !== false &&
    (!options.fetchFn || Boolean(options.home) || Boolean(options.cachePath));
  const cachePath = useDiskCache ? resolveIncidentsCachePath(options) : null;
  const cacheState = cachePath ? readIncidentsCache(cachePath) : {};

  /** @type {string[]} */
  const urlsToFetch = [];
  /** @type {Map<string, import("../model.js").ProviderIncident | null>} */
  const resolvedByUrl = new Map();

  for (const url of urlToFamilies.keys()) {
    const cached = cacheState[url];
    const effectiveTtl = cached?.failed ? Math.min(ttlMs, negativeTtlMs) : ttlMs;
    if (cached && now - cached.checkedAt >= 0 && now - cached.checkedAt <= effectiveTtl) {
      resolvedByUrl.set(url, cached.incident);
    } else {
      urlsToFetch.push(url);
    }
  }

  /** @type {Record<string, CachedIncidentEntry>} */
  const updatedEntries = {};
  if (urlsToFetch.length > 0) {
    await Promise.all(
      urlsToFetch.map(async (url) => {
        try {
          const response = await requestJson(url, {
            method: "GET",
            headers: { Accept: "application/json" },
            fetchFn: options.fetchFn,
            timeoutMs,
          });
          if (!response.ok) {
            resolvedByUrl.set(url, null);
            updatedEntries[url] = { checkedAt: now, incident: null, failed: true };
            return;
          }
          const incident = parseStatuspageBody(response.body);
          resolvedByUrl.set(url, incident);
          updatedEntries[url] = { checkedAt: now, incident };
        } catch {
          resolvedByUrl.set(url, null);
          updatedEntries[url] = { checkedAt: now, incident: null, failed: true };
        }
      }),
    );
  }

  if (cachePath && Object.keys(updatedEntries).length > 0) {
    // Re-read the latest on-disk state right before writing so concurrent
    // incident probes for different providers merge cleanly without clobbering.
    const latestDisk = readIncidentsCache(cachePath);
    for (const [url, entry] of Object.entries(updatedEntries)) {
      const existing = latestDisk[url];
      if (!existing || existing.checkedAt > now || entry.checkedAt >= existing.checkedAt) {
        latestDisk[url] = entry;
      }
    }
    writeIncidentsCache(cachePath, latestDisk);
  }

  for (const [url, fams] of urlToFamilies) {
    const incident = resolvedByUrl.get(url) ?? null;
    for (const family of fams) {
      byFamily[family] = incident ? { ...incident } : null;
    }
  }

  return byFamily;
}

/**
 * Check public Statuspage.io status for a single provider family.
 *
 * @param {string} family
 * @param {{
 *   now?: number,
 *   ttlMs?: number,
 *   timeoutMs?: number,
 *   fetchFn?: typeof fetch,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   cachePath?: string,
 *   useCache?: boolean,
 * }} [options]
 * @returns {Promise<import("../model.js").ProviderIncident | null>}
 */
export async function checkProviderIncident(family, options = {}) {
  const results = await checkIncidentsForFamilies([family], options);
  return results[family] ?? null;
}

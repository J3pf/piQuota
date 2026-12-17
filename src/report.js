/**
 * Shared quota collection pipeline for CLI and MCP surfaces.
 *
 * Centralizes `collectQuota -> withCache -> warm-cache incident enrichment ->
 * mergeLastGood -> attachHistoryToReport`, plus `readPackageVersion()` and
 * `isWarmHealthyReport()`, so CLI commands and the MCP server never drift.
 *
 * Heavy provider, sticky, history, and incident modules are loaded lazily so
 * warm cache hits avoid parsing the full engine/provider/browser graph.
 */

import { readPackageVersion } from "./version.js";

const INCIDENT_TIMEOUT_CAP_MS = 4_000;

export { readPackageVersion };

/**
 * True when a cached report already has only healthy provider entries, so
 * sticky last-good merging can be skipped safely.
 *
 * @param {{ providers?: unknown[] } | null | undefined} report
 * @returns {boolean}
 */
export function isWarmHealthyReport(report) {
  return (
    Array.isArray(report?.providers) &&
    report.providers.length > 0 &&
    report.providers.every((provider) => {
      if (!provider || typeof provider !== "object") return false;
      const entry = /** @type {{ ok?: unknown, notConfigured?: unknown }} */ (provider);
      return entry.ok === true || entry.notConfigured === true;
    })
  );
}

/**
 * Enrich warm-cached transient failures lacking `providerIncident` when the
 * caller requested `--incidents` / `checkIncidents: true`. Never mutates input
 * and never throws on network/cache errors.
 *
 * @template {Record<string, any>} T
 * @param {T} report
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   now?: number,
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<T>}
 */
export async function enrichCachedTransientIncidents(report, options = {}) {
  const providers = Array.isArray(report?.providers) ? report.providers : null;
  if (!providers || providers.length === 0) return report;

  const hasCandidate = providers.some(
    (provider) =>
      provider &&
      typeof provider === "object" &&
      provider.ok !== true &&
      !provider.providerIncident &&
      typeof provider.family === "string",
  );
  if (!hasCandidate) return report;

  const { errorKind } = await import("./providers/error-kind.js");

  const missingFamilies = new Set();
  for (const provider of providers) {
    if (
      provider &&
      typeof provider === "object" &&
      provider.ok !== true &&
      !provider.providerIncident &&
      typeof provider.family === "string" &&
      errorKind(provider.error) === "transient"
    ) {
      missingFamilies.add(provider.family);
    }
  }
  if (missingFamilies.size === 0) return report;

  const incidentTimeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, INCIDENT_TIMEOUT_CAP_MS)
      : INCIDENT_TIMEOUT_CAP_MS;

  /** @type {Record<string, import("./model.js").ProviderIncident | null>} */
  let incidents = {};
  try {
    const { checkIncidentsForFamilies } = await import("./providers/incidents.js");
    incidents = await checkIncidentsForFamilies([...missingFamilies], {
      now: options.now,
      env: options.env,
      home: options.home,
      fetchFn: options.fetchFn,
      timeoutMs: incidentTimeoutMs,
    });
  } catch {
    return report;
  }

  let anyUpdated = false;
  /** @type {Map<object, any>} */
  const updatedMap = new Map();
  /** @type {Map<string, any[]>} */
  const updatedByFamily = new Map();

  const nextProviders = providers.map((provider) => {
    if (!provider || typeof provider !== "object") return provider;
    const fam = typeof provider.family === "string" ? provider.family : "";
    let next = provider;
    if (
      provider.ok !== true &&
      !provider.providerIncident &&
      errorKind(provider.error) === "transient" &&
      incidents[fam]
    ) {
      next = { ...provider, providerIncident: incidents[fam] };
      anyUpdated = true;
    }
    updatedMap.set(provider, next);
    let bucket = updatedByFamily.get(fam);
    if (!bucket) {
      bucket = [];
      updatedByFamily.set(fam, bucket);
    }
    bucket.push(next);
    return next;
  });

  if (!anyUpdated) return report;

  const nextByFamily =
    report.byFamily && typeof report.byFamily === "object"
      ? Object.fromEntries(
          Object.entries(report.byFamily).map(([family, list]) => {
            if (!Array.isArray(list)) return [family, list];
            const bucket = updatedByFamily.get(family) ?? [];
            return [
              family,
              list.map((item, idx) => {
                if (!item || typeof item !== "object") return item;
                return updatedMap.get(item) ?? bucket[idx] ?? item;
              }),
            ];
          }),
        )
      : report.byFamily;

  return {
    ...report,
    providers: nextProviders,
    byFamily: nextByFamily,
  };
}

/**
 * Load a quota report through the canonical cache -> warm-cache incident
 * enrichment -> sticky last-good -> rolling history pipeline.
 *
 * @param {{
 *   families?: string[],
 *   excludeFamilies?: Set<string>,
 *   requiredFamilies?: string[],
 *   explicit?: boolean,
 *   refresh?: boolean,
 *   merge?: boolean,
 *   noCache?: boolean,
 *   force?: boolean,
 *   bypassBackoff?: boolean,
 *   ttlMs?: number,
 *   timeoutMs?: number,
 *   checkIncidents?: boolean,
 *   noHistory?: boolean,
 *   skipHistory?: boolean,
 *   skipCachedHistory?: boolean,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   now?: number,
 *   fetchFn?: typeof fetch,
 *   collectFn?: typeof import("./engine.js").collectQuota,
 * }} [options]
 * @returns {Promise<{ report: any, cached: boolean, ageMs: number, restored: string[] }>}
 */
export async function loadQuotaReport(options = {}) {
  const env = options.env ?? process.env;
  const force = options.force === true;
  const bypassBackoff = options.bypassBackoff ?? force;

  const load = async () => {
    const collect = options.collectFn ?? (await import("./engine.js")).collectQuota;
    return collect({
      families: options.families,
      excludeFamilies: options.excludeFamilies,
      explicit: options.explicit,
      refresh: options.refresh,
      timeoutMs: options.timeoutMs,
      force,
      bypassBackoff,
      checkIncidents: options.checkIncidents === true,
      env,
      home: options.home,
      now: options.now,
      fetchFn: options.fetchFn,
    });
  };

  let report;
  let cached = false;
  let ageMs = 0;

  if (options.noCache) {
    report = await load();
  } else {
    const { withCache } = await import("./cache.js");
    const result = await withCache(
      {
        ttlMs: options.ttlMs,
        force,
        families: options.families,
        excludeFamilies: options.excludeFamilies,
        requiredFamilies: options.requiredFamilies,
        merge: options.merge,
        env,
        home: options.home,
        now: options.now,
      },
      load,
    );
    report = result.report;
    cached = result.cached;
    ageMs = result.ageMs;
  }

  if (cached && options.checkIncidents === true) {
    report = await enrichCachedTransientIncidents(report, {
      env,
      home: options.home,
      now: options.now,
      fetchFn: options.fetchFn,
      timeoutMs: options.timeoutMs,
    });
  }

  /** @type {string[]} */
  let restored = [];
  if (!(cached && isWarmHealthyReport(report))) {
    const { mergeLastGood } = await import("./sticky.js");
    const merged = mergeLastGood(report, { env, home: options.home, now: options.now });
    report = merged.report;
    restored = merged.restored;
  }

  if (
    options.noHistory !== true &&
    options.skipHistory !== true &&
    !(cached && options.skipCachedHistory === true)
  ) {
    try {
      const { attachHistoryToReport } = await import("./history.js");
      report = attachHistoryToReport(report, {
        env,
        home: options.home,
        now: options.now,
        record: !cached,
      });
    } catch {
      // Rolling history is strictly best-effort and never breaks callers.
    }
  }

  return { report, cached, ageMs, restored };
}

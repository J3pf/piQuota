/**
 * Local response cache.
 *
 * Holds only the already-normalized report (percentages, windows, labels): no
 * access token, refresh token, API key, cookie or account e-mail beyond the
 * display identity the renderers already print.
 */

import { readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { writeFileAtomically } from "./fs-utils.js";
import { sanitizeReportForExport } from "./model.js";

export const DEFAULT_TTL_MS = 60_000;

/** Extra families auto-discovered by collectQuota when no explicit family subset is requested. */
const AUTO_DISCOVERED_FAMILIES = new Set(["copilot", "openrouter"]);

/** Known canonical family names used to distinguish family-prefixed warnings from global warnings. */
const KNOWN_FAMILIES = new Set([
  "claude",
  "codex",
  "antigravity",
  "opencode-go",
  "github-actions",
  "copilot",
  "openrouter",
]);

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
  if (!existingReport || !existingReport.byFamily) return newReport;
  const mergedByFamily = { ...existingReport.byFamily, ...newReport.byFamily };
  const existingFamilies = Object.keys(existingReport.byFamily);
  const newFamilies = Object.keys(newReport.byFamily || {});
  const allFamilies = Array.from(new Set([...existingFamilies, ...newFamilies]));
  const providers = allFamilies.flatMap((family) => mergedByFamily[family] || []);

  const keptExistingWarnings = (existingReport.warnings || []).filter((w) => {
    const family = String(w).split(":")[0];
    return !newFamilies.includes(family);
  });
  const seenPatterns = new Set();
  const warnings = [];
  for (const w of [...(newReport.warnings || []), ...keptExistingWarnings]) {
    const pattern = w.replace(/\d+m ago/, "Xm ago").replace(/\d+s old/, "Xs old").replace(/\d+s\b/, "Xs");
    if (!seenPatterns.has(pattern)) {
      seenPatterns.add(pattern);
      warnings.push(w);
    }
  }

  return {
    ...existingReport,
    ...newReport,
    providers,
    byFamily: mergedByFamily,
    warnings,
  };
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string }} [options]
 * @returns {string}
 */
export function resolveCachePath(options = {}) {
  if (options.path) return options.path;
  const env = options.env ?? process.env;
  const cacheHome = options.home ? join(options.home, ".cache") : (env.XDG_CACHE_HOME || join(homedir(), ".cache"));
  return join(cacheHome, "pi-quota", "usage.json");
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
  const envelope = /** @type {{ report?: import("./engine.js").PiQuotaReport, savedAt?: unknown, partial?: unknown, excludedFamilies?: unknown, familySavedAt?: unknown }} */ (parsed);
  const report = envelope.report;
  if (!report || !Array.isArray(report.providers)) return null;

  const savedAt = typeof envelope.savedAt === "number" ? envelope.savedAt : null;
  if (savedAt === null) return null;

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
    allFamilySavedAt[family] = typeof rawFamilySavedAt?.[family] === "number" ? rawFamilySavedAt[family] : savedAt;
  }

  let effectiveReport = report;
  /** @type {Record<string, number>} */
  let survivingFamilySavedAt = { ...allFamilySavedAt };
  let droppedExpired = false;

  if (!options.ignoreTtl) {
    if (allFamilies.length === 0) {
      if (now - savedAt > ttlMs) return null;
    } else {
      const freshFamilies = allFamilies.filter((family) => now - allFamilySavedAt[family] <= ttlMs);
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

  for (const provider of effectiveReport.providers) {
    for (const win of provider.windows ?? []) {
      if (win.resetsAt) {
        const parsedMs = Date.parse(win.resetsAt);
        if (!Number.isNaN(parsedMs)) {
          win.resetsInSec = Math.max(0, Math.round((parsedMs - now) / 1000));
        }
      }
    }
  }

  const survivingTimestamps = Object.values(survivingFamilySavedAt);
  const ageMs =
    !options.ignoreTtl && survivingTimestamps.length > 0
      ? now - Math.min(...survivingTimestamps)
      : now - savedAt;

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
      existing = readCache({ ...options, path, now, ttlMs, ignoreTtl: false });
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

  const payload = JSON.stringify({
    savedAt: now,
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
    rmSync(path, { force: true });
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
 * Read-through helper: return a fresh cached report or refresh it.
 *
 * @param {{
 *   ttlMs?: number,
 *   now?: number,
 *   force?: boolean,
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
  const required =
    Array.isArray(options.requiredFamilies) && options.requiredFamilies.length > 0
      ? options.requiredFamilies.filter((fam) => !excludeSet.has(fam))
      : null;
  const hasRequired = Array.isArray(required) && required.length > 0;

  if (!options.force) {
    const existingHit = readCache({ ...options, now });
    if (existingHit) {
      const cachedByFamily = existingHit.report.byFamily ?? {};
      const cachedFamilies = Object.keys(cachedByFamily);
      if (isPartial) {
        const allPresent = requested.every((fam) => fam in cachedByFamily);
        if (allPresent) {
          const requestedSet = new Set(requested);
          const filteredReport = {
            ...existingHit.report,
            providers: existingHit.report.providers.filter((p) => requestedSet.has(p.family)),
            byFamily: Object.fromEntries(
              Object.entries(cachedByFamily).filter(([fam]) => requestedSet.has(fam)),
            ),
            warnings: filterWarningsForFamilies(existingHit.report.warnings, requestedSet, cachedFamilies),
          };
          const requestedTimestamps = requested
            .map((fam) => existingHit.familySavedAt?.[fam])
            .filter((ts) => typeof ts === "number");
          const ageMs =
            requestedTimestamps.length > 0
              ? now - Math.min(...requestedTimestamps)
              : existingHit.ageMs;
          return { report: filteredReport, cached: true, ageMs };
        }
      } else {
        const hasAllRequired = !hasRequired || required.every((fam) => fam in cachedByFamily);
        const existingExcluded = existingHit.excludedFamilies ?? [];
        const exclusionsCompatible = existingExcluded.every((fam) => excludeSet.has(fam));
        const canUseHit = !existingHit.partial && hasAllRequired && exclusionsCompatible;
        if (canUseHit) {
          if (hasRequired || hasExclusions) {
            const allowedSet = hasRequired
              ? new Set([...required, ...AUTO_DISCOVERED_FAMILIES])
              : new Set(cachedFamilies);
            for (const excluded of excludeSet) allowedSet.delete(excluded);
            const filteredByFamily = Object.fromEntries(
              Object.entries(cachedByFamily).filter(([fam]) => allowedSet.has(fam)),
            );
            const filteredReport = {
              ...existingHit.report,
              providers: existingHit.report.providers.filter((p) => allowedSet.has(p.family)),
              byFamily: filteredByFamily,
              warnings: filterWarningsForFamilies(existingHit.report.warnings, allowedSet, cachedFamilies),
            };
            const ageFamilies = hasRequired ? required : Object.keys(filteredByFamily);
            const requiredTimestamps = ageFamilies
              .map((fam) => existingHit.familySavedAt?.[fam])
              .filter((ts) => typeof ts === "number");
            const ageMs =
              requiredTimestamps.length > 0
                ? now - Math.min(...requiredTimestamps)
                : existingHit.ageMs;
            return { report: filteredReport, cached: true, ageMs };
          }
          return { report: existingHit.report, cached: true, ageMs: existingHit.ageMs };
        }
      }
    }
  }

  const report = await loader();
  const writeNow = options.now ?? Date.now();
  const shouldMerge = isPartial || hasExclusions || Boolean(options.merge);
  const isWritePartial = isPartial || Boolean(options.partial);
  const freshExisting = shouldMerge
    ? readCache({ ...options, now: writeNow, ignoreTtl: false })
    : null;
  writeCache(report, {
    ...options,
    now: writeNow,
    merge: shouldMerge,
    partial: isWritePartial,
    excludedFamilies: hasExclusions ? excludeSet : undefined,
    existingHit: freshExisting,
  });
  return { report, cached: false, ageMs: 0 };
}

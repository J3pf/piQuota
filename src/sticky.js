/**
 * Quota snapshot persistence and transient failure resilience.
 *
 * Keeps the last good snapshot when a refresh fails transiently (429, timeout, 5xx).
 * Permanent failures (expired sign-in, missing credential, rejected session)
 * are passed through, because hiding them would be misleading.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { resolveCacheDir, writeFileAtomically } from "./fs-utils.js";
import { redact } from "./http.js";
import { asRecord, computeWindowPace, sanitizeQuotaResultForExport } from "./model.js";
import { isAuthFailure } from "./providers/backoff.js";
import { isRecoverableError } from "./providers/error-kind.js";

/** Maximum age for a sticky / last-good snapshot before it is considered stale (4 hours). */
export const DEFAULT_MAX_STICKY_AGE_MS = 4 * 60 * 60 * 1000;

/**
 * Rebuild the provider list in the report's own order, keeping multi-account
 * families aligned 1:1 with `byFamily` and falling back to `byFamily` when a
 * caller passed an inconsistent report (empty `providers`).
 *
 * @param {import("./engine.js").PiQuotaReport} report
 * @param {Record<string, import("./model.js").QuotaResult[]>} byFamily
 * @returns {import("./model.js").QuotaResult[]}
 */
function orderedProviders(report, byFamily) {
  if (report.providers.length === 0) {
    return Object.values(byFamily).flat();
  }
  /** @type {Map<string, number>} */
  const cursor = new Map();
  return report.providers.map((provider) => {
    const familyList = byFamily[provider.family];
    if (!Array.isArray(familyList) || familyList.length === 0) return provider;
    const index = cursor.get(provider.family) ?? 0;
    cursor.set(provider.family, index + 1);
    return familyList[index] ?? provider;
  });
}

/**
 * Failures that are expected to clear on their own (`transient` or `throttle`),
 * delegated to the canonical `error-kind.js` classifier so `sticky.js` and
 * renderers never drift.
 *
 * @param {string | null | undefined} error
 * @returns {boolean}
 */
export function isTransientError(error) {
  return isRecoverableError(error);
}

/**
 * Per-family "last good" store.
 *
 * Keeps the last *healthy* snapshot per family and restores it when that
 * family fails transiently. Permanent failures (expired sign-in, missing
 * credential) are never masked, and every restore is labelled with the age of
 * the data so nothing is presented as fresher than it is.
 */

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string }} [options]
 * @returns {string}
 */
export function resolveLastGoodPath(options = {}) {
  if (options.path) return options.path;
  return join(resolveCacheDir(options), "last-good.json");
}

/**
 * @typedef {{ result: import("./model.js").QuotaResult, savedAt: number }} StoredAccountEntry
 * @typedef {{
 *   results?: import("./model.js").QuotaResult[],
 *   result: import("./model.js").QuotaResult,
 *   savedAt: number,
 *   entries?: StoredAccountEntry[],
 * }} StoredFamilyState
 */

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string }} [options]
 * @returns {Record<string, StoredFamilyState>}
 */
export function readLastGood(options = {}) {
  try {
    const parsed = JSON.parse(readFileSync(resolveLastGoodPath(options), { encoding: "utf-8", flag: "r" }));
    return asRecord(parsed) ? /** @type {Record<string, StoredFamilyState>} */ (parsed) : {};
  } catch {
    return {};
  }
}

/**
 * @param {Record<string, StoredFamilyState>} state
 * @returns {Record<string, StoredFamilyState>}
 */
function sanitizeLastGoodState(state) {
  /** @type {Record<string, StoredFamilyState>} */
  const sanitized = {};
  /** @type {Map<import("./model.js").QuotaResult, import("./model.js").QuotaResult>} */
  const seen = new Map();
  /** @param {unknown} item */
  const sanitizeOne = (item) => {
    const obj = asRecord(item);
    if (!obj) return null;
    const typed = /** @type {import("./model.js").QuotaResult} */ (/** @type {unknown} */ (obj));
    let cached = seen.get(typed);
    if (!cached) {
      cached = sanitizeQuotaResultForExport(typed);
      seen.set(typed, cached);
    }
    return cached;
  };
  for (const [family, rawEntry] of Object.entries(state)) {
    const entry = asRecord(rawEntry);
    if (!entry) continue;
    const nextResults = Array.isArray(entry.results)
      ? entry.results
          .map((item) => sanitizeOne(item))
          .filter(/** @returns {r is import("./model.js").QuotaResult} */ (r) => r !== null)
      : undefined;
    const nextEntries = Array.isArray(entry.entries)
      ? entry.entries
          .map((rawItem) => {
            const item = asRecord(rawItem);
            if (!item) return null;
            const cleanResult = sanitizeOne(item.result);
            if (!cleanResult) return null;
            const savedAt = typeof item.savedAt === "number" && Number.isFinite(item.savedAt) ? item.savedAt : 0;
            return { result: cleanResult, savedAt };
          })
          .filter(/** @returns {e is StoredAccountEntry} */ (e) => e !== null)
      : undefined;
    const nextResult = sanitizeOne(entry.result) ?? nextResults?.[0] ?? nextEntries?.[0]?.result ?? null;
    if (!nextResult) continue;
    const savedAt = typeof entry.savedAt === "number" && Number.isFinite(entry.savedAt) ? entry.savedAt : 0;
    sanitized[family] = {
      ...(nextResults && nextResults.length > 0 ? { results: nextResults } : {}),
      result: nextResult,
      savedAt,
      ...(nextEntries && nextEntries.length > 0 ? { entries: nextEntries } : {}),
    };
  }
  return sanitized;
}

/**
 * @param {Record<string, StoredFamilyState>} state
 * @param {{ env?: Record<string, string | undefined>, home?: string, path?: string }} [options]
 * @returns {boolean}
 */
function writeLastGood(state, options = {}) {
  const path = resolveLastGoodPath(options);
  try {
    writeFileAtomically(path, JSON.stringify(sanitizeLastGoodState(state)), {
      mode: 0o600,
      dirMode: 0o700,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize legacy or multi-account stored family state into per-account entries.
 *
 * @param {StoredFamilyState | undefined} stored
 * @returns {StoredAccountEntry[]}
 */
function storedEntriesFor(stored) {
  const rec = asRecord(stored);
  if (!rec) return [];
  const defaultSavedAt = typeof rec.savedAt === "number" && Number.isFinite(rec.savedAt) ? rec.savedAt : 0;
  if (Array.isArray(rec.entries)) {
    return rec.entries
      .map((rawEntry) => {
        const entry = asRecord(rawEntry);
        if (!entry || !asRecord(entry.result)) return null;
        const savedAt = typeof entry.savedAt === "number" && Number.isFinite(entry.savedAt) ? entry.savedAt : defaultSavedAt;
        return {
          result: /** @type {import("./model.js").QuotaResult} */ (/** @type {unknown} */ (entry.result)),
          savedAt,
        };
      })
      .filter(/** @returns {e is StoredAccountEntry} */ (e) => e !== null);
  }
  if (Array.isArray(rec.results)) {
    return rec.results
      .filter((item) => asRecord(item) !== null)
      .map((result) => ({
        result: /** @type {import("./model.js").QuotaResult} */ (result),
        savedAt: defaultSavedAt,
      }));
  }
  if (asRecord(rec.result)) {
    return [{
      result: /** @type {import("./model.js").QuotaResult} */ (/** @type {unknown} */ (rec.result)),
      savedAt: defaultSavedAt,
    }];
  }
  return [];
}

/**
 * Whether an account string carries a distinct non-email identifier (as opposed
 * to a redacted `"<email>"` placeholder or `"unknown"`).
 *
 * @param {unknown} account
 * @returns {boolean}
 */
function hasDistinctNonEmailAccount(account) {
  const sanitized = typeof account === "string" ? redact(account) : account;
  return (
    typeof sanitized === "string" &&
    sanitized !== "" &&
    sanitized !== "unknown" &&
    !sanitized.includes("<email>")
  );
}

/**
 * Match a live account result to its corresponding stored snapshot within the
 * same family without letting one account overwrite a sibling account.
 *
 * @param {StoredAccountEntry[]} storedEntries
 * @param {import("./model.js").QuotaResult} fresh
 * @param {number} index
 * @param {Set<number>} usedIndices
 * @returns {number} Matched index in `storedEntries`, or -1 when none matches.
 */
function matchStoredEntryIndex(storedEntries, fresh, index, usedIndices) {
  if (storedEntries.length === 0) return -1;
  const sanitizedAccount = typeof fresh?.account === "string" ? redact(fresh.account) : fresh?.account;
  const sanitizedSource = typeof fresh?.source === "string" ? redact(fresh.source) : fresh?.source;
  const hasDistinctAccount = hasDistinctNonEmailAccount(sanitizedAccount);

  /** @param {StoredAccountEntry | undefined} entry */
  const storedSourceOf = (entry) =>
    typeof entry?.result?.source === "string" ? redact(entry.result.source) : entry?.result?.source;

  /** @param {StoredAccountEntry | undefined} entry */
  const hasConflictingDistinctAccount = (entry) => {
    if (!hasDistinctAccount) return false;
    const storedAccount = entry?.result?.account;
    return hasDistinctNonEmailAccount(storedAccount) && storedAccount !== sanitizedAccount;
  };

  if (hasDistinctAccount) {
    const exactMatch = storedEntries.findIndex(
      (entry, i) =>
        !usedIndices.has(i) &&
        entry.result?.account === sanitizedAccount &&
        storedSourceOf(entry) === sanitizedSource &&
        entry.result?.sourceKind === fresh.sourceKind,
    );
    if (exactMatch >= 0) return exactMatch;

    const accountMatch = storedEntries.findIndex(
      (entry, i) => !usedIndices.has(i) && entry.result?.account === sanitizedAccount,
    );
    if (accountMatch >= 0) return accountMatch;
  }

  /** @param {StoredAccountEntry | undefined} entry */
  const hasMatchingStore = (entry) => {
    const storedSource = storedSourceOf(entry);
    return (
      entry?.result?.sourceKind === fresh?.sourceKind &&
      (!sanitizedSource || !storedSource || storedSource === sanitizedSource)
    );
  };

  if (sanitizedSource) {
    const sourceMatch = storedEntries.findIndex(
      (entry, i) =>
        !usedIndices.has(i) &&
        !hasConflictingDistinctAccount(entry) &&
        storedSourceOf(entry) === sanitizedSource &&
        entry.result?.sourceKind === fresh.sourceKind,
    );
    if (sourceMatch >= 0) return sourceMatch;
  }

  if (
    index < storedEntries.length &&
    !usedIndices.has(index) &&
    !hasConflictingDistinctAccount(storedEntries[index]) &&
    hasMatchingStore(storedEntries[index])
  ) {
    return index;
  }
  return -1;
}

/**
 * Update the store from a report and restore transiently-failed accounts.
 *
 * @param {import("./engine.js").PiQuotaReport} report
 * @param {{
 *   now?: number,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   path?: string,
 *   maxAgeMs?: number,
 * }} [options]
 * @returns {{ report: import("./engine.js").PiQuotaReport, restored: string[], saved: string[] }}
 */
export function mergeLastGood(report, options = {}) {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_STICKY_AGE_MS;
  const state = readLastGood(options);

  /** @type {string[]} */
  const restored = [];
  /** @type {string[]} */
  const saved = [];
  /** @type {Record<string, import("./model.js").QuotaResult[]>} */
  const byFamily = {};
  /** @type {string[]} */
  const warnings = [...report.warnings];

  let dirty = false;
  for (const [family, results] of Object.entries(report.byFamily)) {
    const storedEntries = storedEntriesFor(state[family]);
    /** @type {Set<number>} */
    const usedIndices = new Set();
    /** @type {import("./model.js").QuotaResult[]} */
    const reconciledResults = [];
    /** @type {StoredAccountEntry[]} */
    const nextStoredEntries = [];
    /** @type {number[]} */
    const restoredAges = [];
    let familySaved = false;
    let familyDirty = false;
    let staleWarningEmitted = false;

    for (let index = 0; index < results.length; index += 1) {
      const fresh = results[index];
      const matchIndex = matchStoredEntryIndex(storedEntries, fresh, index, usedIndices);
      const storedEntry = matchIndex >= 0 ? storedEntries[matchIndex] : undefined;
      if (matchIndex >= 0) usedIndices.add(matchIndex);

      if (fresh?.ok && (fresh.windows?.length ?? 0) > 0) {
        const unchangedFromCache = Boolean(
          storedEntry?.result?.updatedAt && storedEntry.result.updatedAt === fresh.updatedAt,
        );
        if (!unchangedFromCache) {
          nextStoredEntries.push({ result: sanitizeQuotaResultForExport(fresh), savedAt: now });
          familyDirty = true;
          dirty = true;
        } else if (storedEntry) {
          nextStoredEntries.push(storedEntry);
        }
        familySaved = true;
        reconciledResults.push(fresh);
        continue;
      }

      const ageMs = storedEntry ? now - storedEntry.savedAt : Infinity;
      const isStoredFresh = ageMs <= maxAgeMs;
      const hasExpiredToken =
        fresh?.expiresInMin !== null && fresh?.expiresInMin !== undefined && fresh.expiresInMin < 0;
      const canRestore =
        Boolean(storedEntry?.result?.ok) &&
        (storedEntry.result.windows?.length ?? 0) > 0 &&
        !hasExpiredToken &&
        !isAuthFailure(fresh?.error ?? null) &&
        isStoredFresh &&
        isTransientError(fresh?.error ?? null);

      if (!canRestore) {
        if (
          !staleWarningEmitted &&
          storedEntry?.result?.ok &&
          !isStoredFresh &&
          isTransientError(fresh?.error ?? null)
        ) {
          staleWarningEmitted = true;
          warnings.push(
            `${family}: discarded last known values because they are stale (${Math.round(ageMs / 60000)} min old, limit ${Math.round(maxAgeMs / 60000)} min)`,
          );
        }
        reconciledResults.push(fresh);
        if (storedEntry && isStoredFresh) {
          nextStoredEntries.push(storedEntry);
        }
        continue;
      }

      const staleAgeSec = Math.max(0, Math.round((now - storedEntry.savedAt) / 1000));
      const ageMinutes = Math.max(0, Math.round(ageMs / 60000));
      const carried = {
        ...storedEntry.result,
        error: null,
        provenance: /** @type {const} */ ("sticky-cache"),
        staleAgeSec,
        note: `last known values, ${ageMinutes} min old (upstream temporarily unavailable)`,
        windows: (storedEntry.result.windows ?? []).map((win) => {
          if (!win.resetsAt) return win;
          const parsedMs = Date.parse(win.resetsAt);
          if (Number.isNaN(parsedMs)) return win;
          const updated = { ...win, resetsInSec: Math.max(0, Math.round((parsedMs - now) / 1000)) };
          return "pace" in win ? { ...updated, pace: computeWindowPace(updated, now, { env: options.env }) } : updated;
        }),
      };
      if (fresh?.providerIncident) {
        carried.providerIncident = fresh.providerIncident;
      } else {
        delete carried.providerIncident;
      }
      restoredAges.push(ageMinutes);
      reconciledResults.push(carried);
      nextStoredEntries.push(storedEntry);
    }

    for (let i = 0; i < storedEntries.length; i += 1) {
      if (usedIndices.has(i)) continue;
      const unmatched = storedEntries[i];
      if (unmatched && now - unmatched.savedAt <= maxAgeMs) {
        nextStoredEntries.push(unmatched);
      }
    }

    if (familySaved) saved.push(family);
    if (restoredAges.length > 0) {
      restored.push(family);
      warnings.push(
        `${family}: showing the last known values (${Math.max(...restoredAges)} min old) because the upstream call failed transiently`,
      );
    }
    if (familyDirty && nextStoredEntries.length > 0) {
      state[family] = {
        results: nextStoredEntries.map((entry) => entry.result),
        result: nextStoredEntries[0].result,
        savedAt: Math.max(...nextStoredEntries.map((entry) => entry.savedAt)),
        entries: nextStoredEntries,
      };
    }
    byFamily[family] = reconciledResults;
  }

  if (dirty) writeLastGood(state, options);

  // Keep canonical provider order and 1:1 alignment with byFamily.
  const providers = orderedProviders(report, byFamily);

  return {
    report: { ...report, providers, byFamily, warnings },
    restored,
    saved,
  };
}

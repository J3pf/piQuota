/**
 * Bounded rolling quota history, recent burn velocity, and Unicode sparklines.
 *
 * Persists a compact ring buffer (max 48 samples per window key) atomically at
 * `${XDG_STATE_HOME:-~/.local/state}/pi-quota/history.json`. Keys follow the
 * same redaction-invariant multi-account grouping strategy as `src/notify.js`
 * so raw e-mail addresses and secret tokens are never written to disk.
 *
 * Never throws on unreadable/corrupt history files or unwritable state dirs.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { resolveStateDir, writeFileAtomically } from "./fs-utils.js";
import { redact } from "./http.js";
import { buildGroupAccountSuffixes, clampPercent, finiteNumber } from "./model.js";

const HISTORY_VERSION = 1;
export const MAX_SAMPLES_PER_KEY = 48;

const MIN_SPACING_MS = 60_000;
const MIN_DELTA_PP = 0.5;
const RESET_DROP_PP = 15;
const STALE_KEY_MS = 14 * 86_400_000;
const BURN_LOOKBACK_MS = 120 * 60_000;
const BURN_MIN_SPAN_MS = 5 * 60_000;
const FUTURE_SKEW_TOLERANCE_MS = 60_000;

const SPARK_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const MAX_HISTORY_CACHE_ENTRIES = 16;

/** @type {Map<string, { fingerprint: string, data: HistoryFile }>} */
const historyFileCache = new Map();

/**
 * Defensive clone of a `HistoryFile` so callers mutating `series` never
 * corrupt the stat-validated in-memory cache.
 *
 * @param {HistoryFile} data
 * @returns {HistoryFile}
 */
function cloneHistoryFile(data) {
  /** @type {Record<string, HistorySample[]>} */
  const series = {};
  for (const [key, list] of Object.entries(data.series)) {
    series[key] = list.map((sample) => ({ ts: sample.ts, used: sample.used }));
  }
  return { version: data.version, series };
}

/**
 * Store a parsed `HistoryFile` in the bounded stat-validated cache.
 *
 * @param {string} historyPath
 * @param {string} fingerprint
 * @param {HistoryFile} data
 */
function cacheHistoryFile(historyPath, fingerprint, data) {
  if (!historyFileCache.has(historyPath) && historyFileCache.size >= MAX_HISTORY_CACHE_ENTRIES) {
    const oldest = historyFileCache.keys().next().value;
    if (oldest !== undefined) historyFileCache.delete(oldest);
  }
  historyFileCache.set(historyPath, { fingerprint, data });
}

/**
 * Internal read-only lookup backed by a `(mtimeMs, ctimeMs, ino, size)`
 * stat-validated cache. Callers MUST NOT mutate the returned object.
 *
 * @param {string} historyPath
 * @returns {HistoryFile}
 */
function readHistoryCached(historyPath) {
  let st;
  try {
    st = statSync(historyPath);
  } catch {
    historyFileCache.delete(historyPath);
    return { version: HISTORY_VERSION, series: {} };
  }
  const fingerprint = `${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${st.size}`;
  const cached = historyFileCache.get(historyPath);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.data;
  }

  try {
    const raw = readFileSync(historyPath, { encoding: "utf-8", flag: "r" });
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      historyFileCache.delete(historyPath);
      return { version: HISTORY_VERSION, series: {} };
    }
    const rawSeries =
      parsed.series && typeof parsed.series === "object" && !Array.isArray(parsed.series)
        ? parsed.series
        : {};
    /** @type {Record<string, HistorySample[]>} */
    const series = {};
    for (const [key, list] of Object.entries(rawSeries)) {
      if (!Array.isArray(list)) continue;
      /** @type {HistorySample[]} */
      const cleaned = [];
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const ts = finiteNumber(item.ts);
        const used = clampPercent(item.used);
        if (ts === null || ts <= 0 || used === null) continue;
        cleaned.push({ ts: Math.round(ts), used: Math.round(used * 10) / 10 });
      }
      if (cleaned.length > 0) {
        cleaned.sort((a, b) => a.ts - b.ts);
        series[key] = cleaned.slice(-MAX_SAMPLES_PER_KEY);
      }
    }
    const data = { version: HISTORY_VERSION, series };
    cacheHistoryFile(historyPath, fingerprint, data);
    return data;
  } catch {
    historyFileCache.delete(historyPath);
    return { version: HISTORY_VERSION, series: {} };
  }
}

/**
 * @typedef {Object} HistorySample
 * @property {number} ts
 * @property {number} used
 */

/**
 * @typedef {Object} HistoryFile
 * @property {number} version
 * @property {Record<string, HistorySample[]>} series
 */

/**
 * Resolve the path to `history.json`.
 *
 * Honors `options.historyPath`, then explicit `options.env.XDG_STATE_HOME`,
 * then `options.home`, then ambient `XDG_STATE_HOME`, then `env.HOME` / `homedir()`.
 *
 * @param {{
 *   historyPath?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {string}
 */
export function resolveHistoryPath(options = {}) {
  if (typeof options.historyPath === "string" && options.historyPath.trim() !== "") {
    return options.historyPath.trim();
  }
  return join(resolveStateDir(options), "history.json");
}

/**
 * Read and validate `history.json` strictly read-only. Never throws.
 *
 * @param {string | {
 *   historyPath?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {HistoryFile}
 */
export function readHistory(options = {}) {
  const historyPath = typeof options === "string" ? options : resolveHistoryPath(options);
  return cloneHistoryFile(readHistoryCached(historyPath));
}

/**
 * Build the redaction-safe series key for one `(provider, window)` pair.
 *
 * @param {import("./model.js").QuotaResult} provider
 * @param {string} windowId
 * @param {string | undefined} suffix
 * @returns {string}
 */
function seriesKeyFor(provider, windowId, suffix) {
  const family = redact(String(provider.family || "unknown")).trim();
  const sourceKind = redact(String(provider.sourceKind ?? "pi")).trim();
  const safeWindowId = redact(String(windowId || "window")).trim();
  const base = `${family}:${sourceKind}:${safeWindowId}`;
  return suffix ? `${base}:${suffix}` : base;
}

/**
 * Resolve `usedPercent` (`0..100`) from a quota window.
 *
 * @param {import("./model.js").QuotaWindow | null | undefined} window
 * @returns {number | null}
 */
function usedPercentOf(window) {
  if (!window || typeof window !== "object") return null;
  const used = clampPercent(window.usedPercent);
  if (used !== null) return Math.round(used * 10) / 10;
  const remaining = clampPercent(window.remainingPercent);
  if (remaining !== null) return Math.round((100 - remaining) * 10) / 10;
  return null;
}

/**
 * Measure recent consumption velocity in percentage points per hour over the
 * last 120 minutes, starting after the most recent reset drop (`>= 15pp`).
 *
 * Returns `null` when fewer than 2 post-reset samples exist in the lookback
 * window, when they span less than 5 minutes, or when net usage decreased.
 *
 * @param {HistorySample[] | null | undefined} samples
 * @param {number} [now]
 * @returns {number | null}
 */
export function computeRecentBurnPctPerHour(samples, now = Date.now()) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const cutoff = now - BURN_LOOKBACK_MS;
  const ceiling = now + FUTURE_SKEW_TOLERANCE_MS;

  /** @type {HistorySample[]} */
  const recent = [];
  for (const sample of samples) {
    if (!sample || typeof sample !== "object") continue;
    const ts = finiteNumber(sample.ts);
    const used = clampPercent(sample.used);
    if (ts === null || used === null) continue;
    if (ts < cutoff || ts > ceiling) continue;
    recent.push({ ts, used });
  }
  if (recent.length < 2) return null;

  recent.sort((a, b) => a.ts - b.ts);

  let startIdx = 0;
  for (let i = 1; i < recent.length; i += 1) {
    if (recent[i - 1].used - recent[i].used >= RESET_DROP_PP) {
      startIdx = i;
    }
  }

  const segment = recent.slice(startIdx);
  if (segment.length < 2) return null;

  const first = segment[0];
  const last = segment[segment.length - 1];
  const spanMs = last.ts - first.ts;
  if (spanMs < BURN_MIN_SPAN_MS) return null;

  const deltaUsed = last.used - first.used;
  if (deltaUsed < 0) return null;

  const hours = spanMs / 3_600_000;
  return Math.round((deltaUsed / hours) * 10) / 10;
}

/**
 * Render the last `maxBars` usage samples (`0..100`) as a compact Unicode
 * sparkline (`▁▂▃▄▅▆▇█`), or `null` when fewer than 2 valid samples exist.
 *
 * @param {Array<HistorySample | number> | null | undefined} samples
 * @param {number} [maxBars]
 * @returns {string | null}
 */
export function renderSparkline(samples, maxBars = 8) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  /** @type {number[]} */
  const values = [];
  for (const entry of samples) {
    const raw = typeof entry === "number" ? entry : entry && typeof entry === "object" ? entry.used : null;
    const clamped = clampPercent(raw);
    if (clamped !== null) values.push(clamped);
  }
  if (values.length < 2) return null;

  const limit = Number.isFinite(maxBars) && maxBars >= 2 ? Math.floor(maxBars) : 8;
  const tail = values.slice(-limit);
  return tail
    .map((value) => {
      const idx = Math.min(SPARK_BLOCKS.length - 1, Math.max(0, Math.round((value / 100) * (SPARK_BLOCKS.length - 1))));
      return SPARK_BLOCKS[idx];
    })
    .join("");
}

/**
 * Record healthy, non-sticky quota samples from `report` into `history.json`,
 * pruning stale keys older than 14 days and persisting atomically only when
 * the series changed. Never throws.
 *
 * @param {{ providers?: import("./model.js").QuotaResult[] } | null | undefined} report
 * @param {{
 *   historyPath?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 *   now?: number,
 *   persist?: boolean,
 * }} [options]
 * @returns {{ historyPath: string, stateChanged: boolean, series: Record<string, HistorySample[]>, groupSuffixes: Map<number, string> }}
 */
export function recordHistory(report, options = {}) {
  const now = Math.round(options.now ?? Date.now());
  const futureCeiling = now + FUTURE_SKEW_TOLERANCE_MS;
  const historyPath = resolveHistoryPath(options);
  const state = cloneHistoryFile(readHistoryCached(historyPath));
  const providers = Array.isArray(report?.providers) ? report.providers : [];

  let stateChanged = false;

  // Trim future-skewed samples (backward clock jump) and prune stale keys older than 14 days.
  for (const [key, list] of Object.entries(state.series)) {
    const trimmed = list.filter((sample) => sample.ts <= futureCeiling);
    if (trimmed.length !== list.length) {
      stateChanged = true;
      if (trimmed.length === 0) {
        delete state.series[key];
        continue;
      }
      state.series[key] = trimmed;
    }
    const latest = trimmed[trimmed.length - 1];
    if (!latest || now - latest.ts > STALE_KEY_MS) {
      delete state.series[key];
      stateChanged = true;
    }
  }

  const groupSuffixes = buildGroupAccountSuffixes(providers);

  for (let providerIndex = 0; providerIndex < providers.length; providerIndex += 1) {
    const provider = providers[providerIndex];
    if (
      !provider ||
      provider.ok !== true ||
      provider.notConfigured === true ||
      provider.provenance === "sticky-cache"
    ) {
      continue;
    }
    let sampleTs = now;
    if (provider.provenance === "statusline" && typeof provider.updatedAt === "string" && provider.updatedAt) {
      const parsedUpdatedAt = Date.parse(provider.updatedAt);
      if (Number.isFinite(parsedUpdatedAt) && parsedUpdatedAt > 0 && parsedUpdatedAt <= futureCeiling) {
        sampleTs = Math.round(parsedUpdatedAt);
      }
    }
    if (now - sampleTs > STALE_KEY_MS) continue;
    const windows = Array.isArray(provider.windows) ? provider.windows : [];
    const suffix = groupSuffixes.get(providerIndex);
    for (const win of windows) {
      if (!win || typeof win !== "object") continue;
      const used = usedPercentOf(win);
      if (used === null) continue;
      const key = seriesKeyFor(provider, win.id, suffix);
      const existing = state.series[key] ?? [];
      const last = existing[existing.length - 1];
      if (last) {
        if (sampleTs < last.ts) continue;
        const ageMs = sampleTs - last.ts;
        const diff = Math.abs(used - last.used);
        if (ageMs < MIN_SPACING_MS && diff < MIN_DELTA_PP) {
          continue;
        }
      }
      const next = [...existing, { ts: sampleTs, used }];
      state.series[key] = next.length > MAX_SAMPLES_PER_KEY ? next.slice(-MAX_SAMPLES_PER_KEY) : next;
      stateChanged = true;
    }
  }

  if (stateChanged && options.persist !== false) {
    try {
      writeFileAtomically(historyPath, `${JSON.stringify(state)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      });
      try {
        const st = statSync(historyPath);
        cacheHistoryFile(historyPath, `${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${st.size}`, cloneHistoryFile(state));
      } catch {
        historyFileCache.delete(historyPath);
      }
    } catch {
      // Best-effort persistence: unwritable state dir must never break CLI or TUI.
    }
  }

  return { historyPath, stateChanged, series: state.series, groupSuffixes };
}

/**
 * Record samples from `report` (skipping `sticky-cache` and failed providers)
 * and return a cloned report whose healthy windows are enriched with
 * `sparkline` (when >= 2 samples exist) and `recentBurnPctPerHour` (when
 * derivable). Never mutates input objects and never throws.
 *
 * @template {Record<string, any>} T
 * @param {T} report
 * @param {{
 *   historyPath?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 *   now?: number,
 *   persist?: boolean,
 *   record?: boolean,
 *   maxBars?: number,
 * }} [options]
 * @returns {T}
 */
export function attachHistoryToReport(report, options = {}) {
  if (!report || typeof report !== "object") return report;
  const now = Math.round(options.now ?? Date.now());
  const providers = Array.isArray(report.providers) ? report.providers : null;
  if (!providers) return report;

  let series;
  let groupSuffixes;
  if (options.record === false) {
    series = readHistoryCached(resolveHistoryPath(options)).series;
    groupSuffixes = buildGroupAccountSuffixes(providers);
  } else {
    const recorded = recordHistory(report, options);
    series = recorded.series;
    groupSuffixes = recorded.groupSuffixes;
  }

  /** @type {Map<object, import("./model.js").QuotaResult>} */
  const enrichedMap = new Map();

  const enrichedProviders = providers.map((provider, providerIndex) => {
    if (!provider || typeof provider !== "object") return provider;
    if (provider.ok !== true || provider.notConfigured === true || !Array.isArray(provider.windows)) {
      enrichedMap.set(provider, provider);
      return provider;
    }
    const suffix = groupSuffixes.get(providerIndex);
    let anyWindowChanged = false;
    const enrichedWindows = provider.windows.map((win) => {
      if (!win || typeof win !== "object") return win;
      const key = seriesKeyFor(provider, win.id, suffix);
      const samples = series[key];
      if (!samples || samples.length < 2) return win;
      const sparkline = renderSparkline(samples, options.maxBars);
      const recentBurnPctPerHour = computeRecentBurnPctPerHour(samples, now);
      if (sparkline === null && recentBurnPctPerHour === null) return win;
      anyWindowChanged = true;
      return {
        ...win,
        ...(sparkline !== null ? { sparkline } : {}),
        ...(recentBurnPctPerHour !== null ? { recentBurnPctPerHour } : {}),
      };
    });
    const nextProvider = anyWindowChanged ? { ...provider, windows: enrichedWindows } : provider;
    enrichedMap.set(provider, nextProvider);
    return nextProvider;
  });

  /** @type {Map<string, import("./model.js").QuotaResult[]>} */
  const enrichedByFamily = new Map();
  for (const provider of enrichedProviders) {
    if (!provider || typeof provider !== "object") continue;
    const fam = typeof provider.family === "string" ? provider.family : "";
    let bucket = enrichedByFamily.get(fam);
    if (!bucket) {
      bucket = [];
      enrichedByFamily.set(fam, bucket);
    }
    bucket.push(provider);
  }

  const byFamily =
    report.byFamily && typeof report.byFamily === "object"
      ? Object.fromEntries(
          Object.entries(report.byFamily).map(([family, list]) => {
            if (!Array.isArray(list)) return [family, list];
            const bucket = enrichedByFamily.get(family) ?? [];
            return [
              family,
              list.map((item, idx) => {
                if (!item || typeof item !== "object") return item;
                return enrichedMap.get(item) ?? bucket[idx] ?? item;
              }),
            ];
          }),
        )
      : report.byFamily;

  return {
    ...report,
    providers: enrichedProviders,
    byFamily,
  };
}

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

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { writeFileAtomically } from "./fs-utils.js";
import { redact } from "./http.js";
import { clampPercent, finiteNumber } from "./model.js";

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
  const env = options.env ?? process.env;
  const explicitXdg = options.env && options.env !== process.env ? options.env.XDG_STATE_HOME : undefined;
  const home = options.home ?? (env.HOME || homedir());
  const stateBase =
    explicitXdg ||
    (options.home ? join(options.home, ".local", "state") : env.XDG_STATE_HOME || join(home, ".local", "state"));
  return join(stateBase, "pi-quota", "history.json");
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
  try {
    const raw = readFileSync(historyPath, { encoding: "utf-8", flag: "r" });
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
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
    return { version: HISTORY_VERSION, series };
  } catch {
    return { version: HISTORY_VERSION, series: {} };
  }
}

/**
 * Compute deterministic, redaction-invariant account suffixes for multi-account
 * `(family, sourceKind)` groups across ALL non-`notConfigured` providers.
 *
 * Mirrors `src/notify.js:buildGroupAccountSuffixes` so raw e-mails are never
 * written to `history.json` and unsanitized/sanitized reports resolve identical
 * series keys.
 *
 * @param {import("./model.js").QuotaResult[]} providers
 * @returns {Map<number, string>}
 */
function buildGroupAccountSuffixes(providers) {
  /** @type {Map<string, Array<{ provider: import("./model.js").QuotaResult, providerIndex: number }>>} */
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
      const source = typeof provider.source === "string" ? provider.source : "";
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
 * @returns {{ historyPath: string, stateChanged: boolean, series: Record<string, HistorySample[]> }}
 */
export function recordHistory(report, options = {}) {
  const now = Math.round(options.now ?? Date.now());
  const historyPath = resolveHistoryPath(options);
  const state = readHistory(historyPath);
  const providers = Array.isArray(report?.providers) ? report.providers : [];

  let stateChanged = false;

  // Prune stale keys whose most recent sample is older than 14 days.
  for (const [key, list] of Object.entries(state.series)) {
    const latest = list[list.length - 1];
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
        if (now < last.ts) continue;
        const ageMs = now - last.ts;
        const diff = Math.abs(used - last.used);
        if (ageMs < MIN_SPACING_MS && diff < MIN_DELTA_PP) {
          continue;
        }
      }
      const next = [...existing, { ts: now, used }];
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
    } catch {
      // Best-effort persistence: unwritable state dir must never break CLI or TUI.
    }
  }

  return { historyPath, stateChanged, series: state.series };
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

  const series =
    options.record === false
      ? readHistory(resolveHistoryPath(options)).series
      : recordHistory(report, options).series;
  const groupSuffixes = buildGroupAccountSuffixes(providers);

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

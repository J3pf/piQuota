/**
 * Smart headroom routing for piQuota.
 *
 * Pure, deterministic scorer that ranks active configured providers by real
 * remaining capacity, burn pace, recent velocity, snapshot freshness, and
 * upstream incidents. Never reads credentials, never performs network I/O,
 * and strictly redacts all emitted strings.
 */

import { redact } from "./http.js";
import {
  clampPercent,
  finiteNumber,
  humanDuration,
  isAuxiliaryWindow,
  selectPrimaryWindow,
  stringValue,
} from "./model.js";
import { plainPalette, ringGlyph, thresholdKey } from "./render/theme.js";

const NO_PROVIDERS_SUMMARY = "No healthy providers with remaining quota available";
const PAYG_BASE_SCORE = 50;
const WEEKLY_LOW_THRESHOLD = 15;
const WEEKLY_LOW_PENALTY = 25;
const PACE_RESERVE_BONUS = 5;
const PACE_DEFICIT_PENALTY = 10;
const PACE_RUNS_OUT_PENALTY = 15;
const RECENT_BURN_THRESHOLD = 40;
const RECENT_BURN_PENALTY = 10;
const STICKY_CACHE_PENALTY = 20;
const ACTIVE_INCIDENT_PENALTY = 30;

/**
 * @typedef {Object} RecommendedProvider
 * @property {string} family
 * @property {string} label
 * @property {string | null} sourceKind
 * @property {number} score
 * @property {string | null} windowId
 * @property {number | null} remainingPercent
 * @property {number | null} resetsInSec
 * @property {string | null} paceStatus
 * @property {number | null} runsOutInSec
 * @property {number | null} recentBurnPctPerHour
 * @property {string | null} provenance
 * @property {string} reason
 */

/**
 * @typedef {Object} ProviderRecommendation
 * @property {RecommendedProvider | null} best
 * @property {RecommendedProvider[]} ranked
 * @property {string} summary
 */

/**
 * Resolve a provider's headline window, preferring `primaryWindowId` when
 * present and otherwise delegating to `selectPrimaryWindow`.
 *
 * @param {import("./model.js").QuotaResult} provider
 * @returns {import("./model.js").QuotaWindow | null}
 */
function headlineWindowOf(provider) {
  const windows = Array.isArray(provider?.windows) ? provider.windows : [];
  if (typeof provider?.primaryWindowId === "string" && provider.primaryWindowId !== "") {
    const byId = windows.find((win) => win && win.id === provider.primaryWindowId);
    if (byId) return byId;
  }
  return selectPrimaryWindow(windows);
}

/**
 * Derive remaining percent (`0..100`) for one window, falling back to
 * `100 - usedPercent` when `remainingPercent` is omitted.
 *
 * @param {import("./model.js").QuotaWindow | null | undefined} win
 * @returns {number | null}
 */
function remainingPercentOf(win) {
  if (!win || typeof win !== "object") return null;
  const remaining = clampPercent(win.remainingPercent);
  if (remaining !== null) return remaining;
  const used = clampPercent(win.usedPercent);
  if (used !== null) return clampPercent(100 - used);
  return null;
}

/**
 * Derive used percent (`0..100`) for one window, falling back to
 * `100 - remainingPercent` when `usedPercent` is omitted.
 *
 * @param {import("./model.js").QuotaWindow | null | undefined} win
 * @returns {number | null}
 */
function usedPercentOf(win) {
  if (!win || typeof win !== "object") return null;
  const used = clampPercent(win.usedPercent);
  if (used !== null) return used;
  const remaining = clampPercent(win.remainingPercent);
  if (remaining !== null) return clampPercent(100 - remaining);
  return null;
}

/**
 * Evaluate `provider.spend` for active capacity vs explicit exhaustion.
 *
 * @param {unknown} rawSpend
 * @returns {"active-capped" | "active-uncapped" | "depleted" | "none"}
 */
function classifySpend(rawSpend) {
  if (!rawSpend || typeof rawSpend !== "object" || Array.isArray(rawSpend)) {
    return "none";
  }
  const spend = /** @type {Record<string, unknown>} */ (rawSpend);
  const cap = finiteNumber(spend.cap ?? spend.limitUsd);
  const amount = finiteNumber(spend.amount ?? spend.usedUsd);
  if (cap !== null) {
    if (cap <= 0 || (amount !== null && amount >= cap)) {
      return "depleted";
    }
    return "active-capped";
  }
  return "active-uncapped";
}

/**
 * Evaluate `provider.balance` for positive remaining balance vs explicit depletion.
 *
 * @param {unknown} rawBalance
 * @returns {"active" | "depleted" | "none"}
 */
function classifyBalance(rawBalance) {
  if (rawBalance === undefined || rawBalance === null || rawBalance === false) {
    return "none";
  }
  if (typeof rawBalance === "number") {
    if (!Number.isFinite(rawBalance)) return "none";
    return rawBalance > 0 ? "active" : "depleted";
  }
  if (typeof rawBalance === "object" && !Array.isArray(rawBalance)) {
    const bal = /** @type {Record<string, unknown>} */ (rawBalance);
    const remaining = finiteNumber(bal.remaining ?? bal.remainingUsd);
    if (remaining !== null) {
      return remaining > 0 ? "active" : "depleted";
    }
    const amount = finiteNumber(bal.amount ?? bal.totalUsd);
    if (amount !== null) {
      return amount > 0 ? "active" : "depleted";
    }
    return "none";
  }
  return "none";
}

/**
 * True when a healthy provider carries active pay-as-you-go spend or positive
 * balance metadata despite having no percentage-based remaining window.
 *
 * Explicitly disqualifies capped spend at/above cap (or `cap <= 0`), zero or
 * negative balances, credit windows with no positive balance/remaining cap, and
 * arbitrary note-only payloads.
 *
 * @param {import("./model.js").QuotaResult & { balance?: unknown }} provider
 * @param {import("./model.js").QuotaWindow | null} headline
 * @returns {boolean}
 */
function hasPaygOrBalanceMetadata(provider, headline) {
  const spendState = classifySpend(provider.spend);
  const balanceState = classifyBalance(provider.balance);
  if (spendState === "depleted" || balanceState === "depleted") {
    return false;
  }
  if (headline?.id === "credits") {
    return balanceState === "active" || spendState === "active-capped";
  }
  return spendState === "active-capped" || spendState === "active-uncapped" || balanceState === "active";
}

/**
 * Inspect non-auxiliary secondary windows (e.g. `weekly` / `7d`) for depletion.
 *
 * @param {import("./model.js").QuotaWindow[]} windows
 * @param {import("./model.js").QuotaWindow | null} headline
 * @returns {{ penalty: number, windowId: string | null, remainingPercent: number | null }}
 */
function secondaryWindowDepletion(windows, headline) {
  /** @type {number | null} */
  let worstRemaining = null;
  /** @type {string | null} */
  let worstId = null;

  for (const win of windows) {
    if (!win || typeof win !== "object") continue;
    if (win === headline) continue;
    if (headline?.id && win.id === headline.id) continue;
    if (isAuxiliaryWindow(win)) continue;
    const rem = remainingPercentOf(win);
    if (rem === null) continue;
    if (worstRemaining === null || rem < worstRemaining) {
      worstRemaining = rem;
      worstId = stringValue(win.id) ?? "secondary";
    }
  }

  if (worstRemaining === null || worstRemaining >= WEEKLY_LOW_THRESHOLD) {
    return { penalty: 0, windowId: null, remainingPercent: null };
  }
  return {
    penalty: WEEKLY_LOW_PENALTY,
    windowId: worstId,
    remainingPercent: worstRemaining,
  };
}

/**
 * True when `provider.providerIncident` represents an active non-`"none"` incident.
 *
 * @param {import("./model.js").ProviderIncident | null | undefined} incident
 * @returns {string | null}
 */
function activeIncidentIndicator(incident) {
  if (!incident || typeof incident !== "object") return null;
  const indicator = stringValue(incident.indicator)?.toLowerCase() ?? null;
  if (!indicator || indicator === "none") return null;
  return redact(indicator);
}

/**
 * Clamp a score to `[0, 100]` and round to 1 decimal place.
 *
 * @param {number} value
 * @returns {number}
 */
function finalizeScore(value) {
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 10) / 10;
}

/**
 * Build a concise, redacted human-readable explanation for one ranked entry.
 *
 * @param {{
 *   remainingPercent: number | null,
 *   hasBalanceOnly: boolean,
 *   paceStatus: string | null,
 *   lastsUntilReset: boolean | null,
 *   recentBurn: number | null,
 *   depletion: { penalty: number, windowId: string | null, remainingPercent: number | null },
 *   isSticky: boolean,
 *   incidentIndicator: string | null,
 * }} info
 * @returns {string}
 */
function buildReason(info) {
  /** @type {string[]} */
  const parts = [];

  if (info.remainingPercent !== null) {
    parts.push(`${Math.round(info.remainingPercent)}% left`);
  } else {
    parts.push(info.hasBalanceOnly ? "balance active" : "pay-as-you-go");
  }

  if (info.paceStatus === "reserve") {
    parts.push("in reserve");
  } else if (info.paceStatus === "on-pace") {
    parts.push("on pace");
  } else if (info.paceStatus === "deficit") {
    parts.push("deficit pace");
  }

  if (info.lastsUntilReset === false) {
    parts.push("may run out before reset");
  }

  if (info.recentBurn !== null && info.recentBurn >= RECENT_BURN_THRESHOLD) {
    parts.push(`high burn ${Math.round(info.recentBurn)}%/h`);
  }

  if (info.depletion.penalty > 0) {
    const winTag = info.depletion.windowId ? redact(info.depletion.windowId) : "weekly";
    if (info.depletion.remainingPercent !== null) {
      parts.push(`${winTag} low (${Math.round(info.depletion.remainingPercent)}%)`);
    } else {
      parts.push(`${winTag} low`);
    }
  }

  if (info.isSticky) {
    parts.push("stale cache");
  }

  if (info.incidentIndicator) {
    parts.push(`incident (${info.incidentIndicator})`);
  }

  return redact(parts.join(", "));
}

/**
 * Score and rank healthy configured providers in `report` by available headroom.
 *
 * @param {{ providers?: Array<import("./model.js").QuotaResult & { balance?: unknown }> } | null | undefined} report
 * @param {{ families?: Iterable<string> | null }} [options]
 * @returns {ProviderRecommendation}
 */
export function recommendProvider(report, options = {}) {
  const providers = Array.isArray(report?.providers) ? report.providers : [];
  const familyFilter =
    options?.families && typeof options.families[Symbol.iterator] === "function"
      ? new Set(
          Array.from(options.families)
            .map((fam) => String(fam ?? "").trim().toLowerCase())
            .filter(Boolean),
        )
      : null;

  /** @type {Array<{ entry: RecommendedProvider, index: number }>} */
  const scored = [];

  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index];
    if (!provider || typeof provider !== "object") continue;
    if (provider.notConfigured === true) continue;
    if (provider.ok !== true) continue;

    const rawFamily = stringValue(provider.family) ?? "unknown";
    const normalizedFamily = rawFamily.toLowerCase();
    if (familyFilter && familyFilter.size > 0) {
      if (!familyFilter.has(normalizedFamily)) continue;
    } else if (normalizedFamily === "github-actions") {
      continue;
    }

    const windows = Array.isArray(provider.windows) ? provider.windows : [];
    const headline = headlineWindowOf(provider);
    const remainingPercent = remainingPercentOf(headline);
    const usedPercent = usedPercentOf(headline);

    if ((usedPercent !== null && usedPercent >= 100) || (remainingPercent !== null && remainingPercent <= 0)) {
      continue;
    }

    // Disqualify any provider with an exhausted non-auxiliary window (e.g.
    // weekly = 0% left), since it cannot serve requests even if 5h has headroom.
    const hasExhaustedPrimaryWindow = windows.some((win) => {
      if (!win || typeof win !== "object" || isAuxiliaryWindow(win)) return false;
      const winRem = remainingPercentOf(win);
      const winUsed = usedPercentOf(win);
      return (winRem !== null && winRem <= 0) || (winUsed !== null && winUsed >= 100);
    });
    if (hasExhaustedPrimaryWindow) {
      continue;
    }

    let score;
    if (remainingPercent !== null) {
      score = remainingPercent;
    } else if (hasPaygOrBalanceMetadata(provider, headline)) {
      score = PAYG_BASE_SCORE;
    } else {
      continue;
    }

    const depletion = secondaryWindowDepletion(windows, headline);
    score -= depletion.penalty;

    const pace = headline?.pace && typeof headline.pace === "object" ? headline.pace : null;
    const paceStatus = stringValue(pace?.status);
    const lastsUntilReset = typeof pace?.lastsUntilReset === "boolean" ? pace.lastsUntilReset : null;
    if (paceStatus === "reserve") {
      score += PACE_RESERVE_BONUS;
    } else if (paceStatus === "deficit") {
      score -= PACE_DEFICIT_PENALTY;
    }
    if (lastsUntilReset === false) {
      score -= PACE_RUNS_OUT_PENALTY;
    }

    const recentBurn = finiteNumber(headline?.recentBurnPctPerHour);
    if (recentBurn !== null && recentBurn >= RECENT_BURN_THRESHOLD) {
      score -= RECENT_BURN_PENALTY;
    }

    const provenance = stringValue(provider.provenance);
    const isSticky = provenance === "sticky-cache";
    if (isSticky) {
      score -= STICKY_CACHE_PENALTY;
    }

    const incidentIndicator = activeIncidentIndicator(provider.providerIncident);
    if (incidentIndicator) {
      score -= ACTIVE_INCIDENT_PENALTY;
    }

    const finalScore = finalizeScore(score);
    const roundedRemaining = remainingPercent !== null ? Math.round(remainingPercent * 10) / 10 : null;
    const resetsInSec = finiteNumber(headline?.resetsInSec);
    const family = redact(rawFamily);
    const label = redact(stringValue(provider.label) ?? rawFamily);
    const sourceKind = stringValue(provider.sourceKind) ? redact(String(provider.sourceKind)) : null;
    const windowId = stringValue(headline?.id) ? redact(String(headline?.id)) : null;
    const safeProvenance = provenance ? redact(provenance) : null;
    const safePaceStatus = paceStatus ? redact(paceStatus) : null;
    const reason = buildReason({
      remainingPercent: roundedRemaining,
      hasBalanceOnly: classifyBalance(provider.balance) === "active" && classifySpend(provider.spend) === "none",
      paceStatus: safePaceStatus,
      lastsUntilReset,
      recentBurn,
      depletion,
      isSticky,
      incidentIndicator,
    });

    const runsOutInSec = finiteNumber(pace?.runsOutInSec);
    const roundedRecentBurn = recentBurn !== null ? Math.round(recentBurn * 10) / 10 : null;

    scored.push({
      index,
      entry: {
        family,
        label,
        sourceKind,
        score: finalScore,
        windowId,
        remainingPercent: roundedRemaining,
        resetsInSec: resetsInSec !== null ? Math.max(0, Math.round(resetsInSec)) : null,
        paceStatus: safePaceStatus,
        runsOutInSec: runsOutInSec !== null ? Math.max(0, Math.round(runsOutInSec)) : null,
        recentBurnPctPerHour: roundedRecentBurn,
        provenance: safeProvenance,
        reason,
      },
    });
  }

  scored.sort((a, b) => {
    if (b.entry.score !== a.entry.score) return b.entry.score - a.entry.score;
    const aRem = a.entry.remainingPercent ?? -1;
    const bRem = b.entry.remainingPercent ?? -1;
    if (bRem !== aRem) return bRem - aRem;
    return a.index - b.index;
  });

  const ranked = scored.map((item) => item.entry);
  const best = ranked[0] ?? null;
  const summary = best ? redact(`Use ${best.label} — ${best.reason}`) : NO_PROVIDERS_SUMMARY;

  return { best, ranked, summary };
}

/**
 * Format a `ProviderRecommendation` as concise terminal lines.
 *
 * @param {ProviderRecommendation | null | undefined} rec
 * @param {import("./render/theme.js").Paint} [paint]
 * @returns {string[]}
 */
export function renderRecommendation(rec, paint = plainPalette()) {
  const apply = typeof paint === "function" ? paint : plainPalette();
  const ranked = Array.isArray(rec?.ranked) ? rec.ranked : [];
  const best = rec?.best ?? ranked[0] ?? null;

  if (!best || ranked.length === 0) {
    return [apply("warn", redact(rec?.summary || NO_PROVIDERS_SUMMARY))];
  }

  const bestKey = thresholdKey(best.remainingPercent ?? best.score);
  const lines = [
    `${apply("bold", "Recommended:")} ${apply(bestKey, redact(best.label))} ${apply("dim", `— ${redact(best.reason)} (score ${best.score.toFixed(1)})`)}`,
  ];

  const labelWidth = Math.max(...ranked.map((item) => redact(item.label).length));
  for (let i = 0; i < ranked.length; i += 1) {
    const item = ranked[i];
    const rankNum = `${i + 1}.`.padStart(3);
    const key = thresholdKey(item.remainingPercent ?? item.score);
    const glyph = ringGlyph(item.remainingPercent ?? item.score);
    const safeLabel = redact(item.label).padEnd(labelWidth);
    const scoreText = item.score.toFixed(1).padStart(5);
    const resetSuffix =
      item.resetsInSec !== null && Number.isFinite(item.resetsInSec)
        ? item.resetsInSec <= 0
          ? " · resetting now"
          : ` · resets in ${humanDuration(item.resetsInSec)}`
        : "";
    lines.push(
      `  ${apply("dim", rankNum)} ${apply(key, glyph)} ${i === 0 ? apply("bold", safeLabel) : safeLabel}  ${apply(key, scoreText)}  ${apply("dim", `${redact(item.reason)}${resetSuffix}`)}`,
    );
  }

  return lines;
}

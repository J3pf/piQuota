/**
 * Native Waybar JSON formatter (`piquota --waybar`).
 *
 * Emits `{ text, tooltip, class, percentage }` suitable for a Waybar custom
 * module (`"return-type": "json"`). All provider-supplied strings are redacted
 * and Pango-escaped before entering the multi-line tooltip.
 */

import { redact } from "../http.js";
import { humanDuration, humanReset, isAuxiliaryWindow } from "../model.js";
import { errorCaption, errorGlyph, errorKind } from "../providers/error-kind.js";
import { headlineWindow } from "./panel.js";
import { bar, FAMILY_SHORT } from "./theme.js";

/**
 * Escape Pango markup metacharacters (`&`, `<`, `>`).
 *
 * @param {unknown} text
 * @returns {string}
 */
export function escapePango(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Resolve `usedPercent` (0..100) from a window, falling back to
 * `100 - remainingPercent` when only remaining percent is present.
 *
 * @param {import("../model.js").QuotaWindow | null | undefined} window
 * @returns {number | null}
 */
function usedPercentOf(window) {
  if (!window || typeof window !== "object") return null;
  if (typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)) {
    return Math.min(100, Math.max(0, window.usedPercent));
  }
  if (typeof window.remainingPercent === "number" && Number.isFinite(window.remainingPercent)) {
    return Math.min(100, Math.max(0, 100 - window.remainingPercent));
  }
  return null;
}

/**
 * Build a Waybar custom-module JSON payload (`{ text, tooltip, class, percentage }`).
 *
 * @param {import("../model.js").QuotaResult[]} providers
 * @param {{ generatedAt?: string }} [meta]
 * @returns {{ text: string, tooltip: string, class: "ok" | "warning" | "critical" | "stale", percentage: number }}
 */
export function renderWaybarJson(providers, meta = {}) {
  const active = (Array.isArray(providers) ? providers : []).filter((provider) => provider && !provider.notConfigured);
  if (active.length === 0) {
    return {
      text: "quota: none",
      tooltip: escapePango("No configured AI quota providers"),
      class: "ok",
      percentage: 0,
    };
  }

  /** @type {string[]} */
  const textParts = [];
  /** @type {string[]} */
  const tooltipLines = [];

  let maxUsed = /** @type {number | null} */ (null);
  let hasAuthFailure = false;
  let hasSoftFailure = false;
  let healthyCount = 0;
  let staleCount = 0;

  for (const provider of active) {
    const short = FAMILY_SHORT[provider.family] ?? String(provider.family || "?").slice(0, 2).toUpperCase();
    const isStale = provider.provenance === "sticky-cache";
    const headline = headlineWindow(provider);
    const headlineUsed = usedPercentOf(headline);

    if (!provider.ok) {
      const kind = errorKind(provider.error);
      const glyph = errorGlyph(provider.error);
      textParts.push(`${short} ${glyph}`);
      if (kind === "expired" || kind === "auth") {
        hasAuthFailure = true;
      } else {
        hasSoftFailure = true;
      }
    } else {
      healthyCount += 1;
      if (isStale) staleCount += 1;
      const windows = Array.isArray(provider.windows) ? provider.windows : [];
      let worstNonAuxUsed = /** @type {number | null} */ (null);
      for (const win of windows) {
        if (!win || typeof win !== "object" || isAuxiliaryWindow(win)) continue;
        const wUsed = usedPercentOf(win);
        if (wUsed === null) continue;
        if (worstNonAuxUsed === null || wUsed > worstNonAuxUsed) {
          worstNonAuxUsed = wUsed;
        }
      }
      const effectiveMaxUsed = worstNonAuxUsed ?? headlineUsed;
      if (effectiveMaxUsed !== null && (maxUsed === null || effectiveMaxUsed > maxUsed)) {
        maxUsed = effectiveMaxUsed;
      }
      const displayUsed =
        worstNonAuxUsed !== null && worstNonAuxUsed >= 90 && (headlineUsed === null || worstNonAuxUsed > headlineUsed)
          ? worstNonAuxUsed
          : headlineUsed;
      if (displayUsed === null) {
        textParts.push(`${short} ?`);
      } else {
        textParts.push(`${short} ${Math.round(displayUsed)}%${isStale ? "~" : ""}`);
      }
    }

    const headerParts = [`<b>${escapePango(redact(provider.label || provider.family))}</b>`];
    if (provider.plan) {
      headerParts.push(escapePango(redact(provider.plan)));
    }
    if (isStale) {
      const age =
        typeof provider.staleAgeSec === "number" && Number.isFinite(provider.staleAgeSec)
          ? `stale ${humanDuration(provider.staleAgeSec)}`
          : "stale";
      headerParts.push(escapePango(age));
    }
    if (
      provider.resetCredits &&
      typeof provider.resetCredits.available === "number" &&
      Number.isFinite(provider.resetCredits.available) &&
      Math.floor(provider.resetCredits.available) > 0
    ) {
      const count = Math.floor(provider.resetCredits.available);
      headerParts.push(escapePango(`${count} reset ${count === 1 ? "credit" : "credits"}`));
    }
    tooltipLines.push(headerParts.join(" · "));

    if (!provider.ok) {
      const glyph = errorGlyph(provider.error);
      const reason = redact(provider.error || errorCaption(provider.error));
      tooltipLines.push(`  ${escapePango(glyph)} ${escapePango(reason)}`);
    }

    if (provider.providerIncident?.description) {
      const indicator =
        provider.providerIncident.indicator && provider.providerIncident.indicator !== "none"
          ? ` (${escapePango(redact(provider.providerIncident.indicator))})`
          : "";
      tooltipLines.push(`  status${indicator}: ${escapePango(redact(provider.providerIncident.description))}`);
    }

    if (provider.ok) {
      const windows = Array.isArray(provider.windows) ? provider.windows : [];
      if (windows.length === 0) {
        tooltipLines.push(`  ${escapePango("no rate-limit windows reported")}`);
      } else {
        for (const win of windows) {
          const wUsed = usedPercentOf(win);
          const label = escapePango(redact(win.label || win.id || "Limit"));
          if (wUsed === null) {
            tooltipLines.push(`  ${label}: ${escapePango(redact(win.note || "n/a"))}`);
            continue;
          }
          const spark =
            typeof win.sparkline === "string" && win.sparkline.length > 0
              ? ` ${escapePango(redact(win.sparkline))}`
              : "";
          const pieces = [`  ${label}: ${bar(wUsed, 8)} ${Math.round(wUsed)}%${spark}`];
          if (typeof win.resetsInSec === "number" && Number.isFinite(win.resetsInSec)) {
            pieces.push(escapePango(humanReset(win.resetsInSec)));
          }
          if (
            win.pace &&
            typeof win.pace.runsOutInSec === "number" &&
            Number.isFinite(win.pace.runsOutInSec) &&
            win.pace.runsOutInSec > 0
          ) {
            pieces.push(`runs out in ${escapePango(humanDuration(win.pace.runsOutInSec))}`);
          }
          if (win.note) {
            pieces.push(escapePango(redact(win.note)));
          }
          tooltipLines.push(pieces.join(" · "));
        }
      }
    }
  }

  if (meta.generatedAt) {
    tooltipLines.push(`Updated ${escapePango(String(meta.generatedAt))}`);
  }

  const percentage = hasAuthFailure ? 100 : maxUsed !== null ? Math.min(100, Math.max(0, Math.round(maxUsed))) : 0;

  /** @type {"ok" | "warning" | "critical" | "stale"} */
  let cssClass = "ok";
  if (hasAuthFailure || (maxUsed !== null && maxUsed >= 90)) {
    cssClass = "critical";
  } else if (hasSoftFailure || (maxUsed !== null && maxUsed >= 70)) {
    cssClass = "warning";
  } else if (healthyCount === active.length && staleCount === active.length) {
    cssClass = "stale";
  }

  return {
    text: textParts.join(" · "),
    tooltip: tooltipLines.join("\n"),
    class: cssClass,
    percentage,
  };
}

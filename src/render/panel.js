/**
 * Shared renderers: a compact single line for status bars and a boxed panel for
 * terminals and TUI widgets.
 *
 * Both take a `Paint` function so the terminal can use ANSI while the Pi TUI
 * can paint through its own theme.
 */

import { LABEL_BY_FAMILY } from "../auth/pi-auth.js";
import { ALL_FAMILIES } from "../families.js";
import { bar, FAMILY_SHORT, percentText, ringGlyph, thresholdKey } from "./theme.js";
import { errorCaption, errorGlyph, errorKind } from "../providers/error-kind.js";
import { humanDuration, humanReset, inferWindowSeconds, isAuxiliaryWindow, selectPrimaryWindow } from "../model.js";

const MIN_WIDTH = 52;
const MAX_WIDTH = 104;
const NOTE_MAX = 44;
/** Visible width reserved by `│ ` + ` │` on box content lines. */
const BOX_PADDING = 4;
const WEEKLY_ALERT_PERCENT = 60;
const BOX_CANONICAL_FAMILIES = Object.freeze([
  ...ALL_FAMILIES.filter((family) => family !== "github-actions"),
  "github-actions",
]);

/**
 * The window that represents a provider at a glance: the shortest one, so a
 * status line answers "can I keep working right now".
 *
 * @param {import("../model.js").QuotaResult} provider
 * @returns {import("../model.js").QuotaWindow | null}
 */
export function headlineWindow(provider) {
  const byId = (provider.windows ?? []).find((window) => window.id === provider.primaryWindowId);
  return byId ?? selectPrimaryWindow(provider.windows ?? []);
}

/** @param {string} kind @returns {string} */
function statusPaintKeyForKind(kind) {
  if (kind === "transient" || kind === "throttle") return "warn";
  if (kind === "missing") return "dim";
  if (kind === "unknown") return "unknown";
  return "danger";
}

/**
 * Compact status-line text, e.g. `C ●  78%  ·  X ◑  44%  ·  A ○   8%  ·  G ! n/a`.
 *
 * @param {import("../model.js").QuotaResult[]} providers
 * @param {import("./theme.js").Paint} paint
 * @returns {string}
 */
export function renderStatusLine(providers, paint) {
  const active = providers.filter((provider) => !provider.notConfigured);
  if (active.length === 0) return paint("dim", "quota: no configured providers");

  const parts = [];
  for (const provider of active) {
    const short = FAMILY_SHORT[provider.family] ?? provider.family.slice(0, 1).toUpperCase();
    const window = headlineWindow(provider);
    const remaining = window?.remainingPercent ?? null;

    if (!provider.ok) {
      const kind = errorKind(provider.error);
      parts.push(paint(statusPaintKeyForKind(kind), `${short} ${errorGlyph(provider.error)} ${errorCaption(provider.error)}`));
      continue;
    }

    if (remaining === null) {
      parts.push(paint("unknown", `${short} ? n/a`));
      continue;
    }

    parts.push(paint(thresholdKey(remaining), `${short} ${ringGlyph(remaining)} ${`${Math.round(remaining)}%`.padStart(4)}`));
  }
  return parts.join(paint("dim", "  ·  "));
}

const ANSI_SGR_RE = /\u001b\[[0-9;]*m/g;

/**
 * Truncate text (plain or ANSI SGR colored) to a visible width, appending an
 * ellipsis when cut and preserving SGR reset safety.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
function clip(text, width) {
  if (width <= 0) return "";
  if (visibleLength(text) <= width) return text;
  const target = Math.max(0, width - 1);
  if (!text.includes("\u001b[")) {
    return Array.from(text).slice(0, target).join("").trimEnd() + "…";
  }
  let visible = 0;
  let index = 0;
  let out = "";
  let sawAnsi = false;
  while (index < text.length && visible < target) {
    if (text.charCodeAt(index) === 0x1b && text[index + 1] === "[") {
      const match = /^\u001b\[[0-9;]*m/.exec(text.slice(index));
      if (match) {
        out += match[0];
        index += match[0].length;
        sawAnsi = true;
        continue;
      }
    }
    const cp = text.codePointAt(index);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    out += text.slice(index, index + step);
    visible += 1;
    index += step;
  }
  out = out.replace(/[ \t]+$/, "");
  return sawAnsi ? `${out}…\u001b[0m` : `${out}…`;
}

/**
 * Wrap plain text on word boundaries.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string[]}
 */
function wrapPlain(text, width) {
  const words = String(text).split(/\s+/).filter(Boolean);
  /** @type {string[]} */
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current === "" ? word : `${current} ${word}`;
    if (visibleLength(candidate) <= width) {
      current = candidate;
      continue;
    }
    if (current !== "") lines.push(current);
    current = visibleLength(word) > width ? clip(word, width) : word;
  }
  if (current !== "") lines.push(current);
  return lines.length > 0 ? lines : [""];
}

/**
 * Append wrapped upstream statuspage incident lines when present.
 *
 * @param {string[]} lines
 * @param {import("../model.js").QuotaResult} provider
 * @param {import("./theme.js").Paint} paint
 * @param {number} contentWidth
 * @param {string} indent
 */
function pushIncidentLines(lines, provider, paint, contentWidth, indent) {
  if (!provider.providerIncident?.description) return;
  const incidentHeader =
    provider.providerIncident.indicator && provider.providerIncident.indicator !== "none"
      ? `status (${provider.providerIncident.indicator}): ${provider.providerIncident.description}`
      : `status: ${provider.providerIncident.description}`;
  for (const piece of wrapPlain(incidentHeader, Math.max(1, contentWidth - indent.length))) {
    lines.push(`${indent}${paint("dim", piece)}`);
  }
}

/**
 * Per-provider detail lines, without box decoration.
 *
 * @param {import("../model.js").QuotaResult} provider
 * @param {import("./theme.js").Paint} paint
 * @param {number} contentWidth
 * @returns {string[]}
 */
export function renderProviderLines(provider, paint, contentWidth = MAX_WIDTH) {
  // The title names the source that answered: a bridge/ACP install has no Pi
  // entry, so "Antigravity (Pi)" would send the user to /login for nothing.
  const title = provider.sourceKind === "agy-cli" ? provider.label : LABEL_BY_FAMILY[provider.family] ?? provider.label;
  /** @type {string[]} */
  const lines = [];

  const meta = [provider.account];
  if (provider.plan) meta.push(`plan ${provider.plan}`);
  // Claude has two stores, and a broken one is the first thing to rule out when
  // the percentage looks wrong, so the panel names the store it actually read.
  if (provider.sourceKind === "claude-code") meta.push("Claude Code CLI");
  if (provider.sourceKind === "codex-cli") meta.push("Codex CLI");
  if (provider.expiresInMin !== null && provider.expiresInMin <= 120) {
    meta.push(provider.expiresInMin < 0 ? "token EXPIRED" : `token ${provider.expiresInMin}m`);
  }
  if (
    provider.provenance === "sticky-cache" &&
    typeof provider.staleAgeSec === "number" &&
    Number.isFinite(provider.staleAgeSec)
  ) {
    meta.push(`stale ${humanDuration(provider.staleAgeSec)}`);
  }
  if (
    provider.resetCredits &&
    typeof provider.resetCredits.available === "number" &&
    Number.isFinite(provider.resetCredits.available) &&
    Math.floor(provider.resetCredits.available) > 0
  ) {
    const count = Math.floor(provider.resetCredits.available);
    meta.push(`${count} reset ${count === 1 ? "credit" : "credits"}`);
  }
  lines.push(clip(`${paint("bold", title)} ${paint("dim", `· ${meta.join(" · ")}`)}`, contentWidth));

  if (!provider.ok) {
    const wrapped = wrapPlain(provider.error ?? "unavailable", Math.max(1, contentWidth - 4));
    lines.push(`  ${paint("danger", "!")} ${paint("warn", wrapped[0])}`);
    for (const extra of wrapped.slice(1)) lines.push(`    ${paint("warn", extra)}`);
    pushIncidentLines(lines, provider, paint, contentWidth, "    ");
    for (const window of provider.windows ?? []) {
      const windowBudget = Math.max(1, contentWidth - window.label.length - 3);
      lines.push(`  ${paint("dim", window.label)} ${renderWindow(window, paint, windowBudget)}`);
    }
    return lines;
  }

  pushIncidentLines(lines, provider, paint, contentWidth, "  ");

  if ((provider.windows ?? []).length === 0) {
    lines.push(`  ${paint("dim", "no rate-limit windows reported")}`);
    return lines;
  }

  const labelWidth = Math.max(...provider.windows.map((window) => window.label.length));
  const windowBudget = Math.max(1, contentWidth - labelWidth - 4);
  for (const window of provider.windows) {
    lines.push(`  ${paint("dim", window.label.padEnd(labelWidth))}  ${renderWindow(window, paint, windowBudget)}`);
  }
  return lines;
}

/**
 * @param {import("../model.js").QuotaWindow} window
 * @param {import("./theme.js").Paint} paint
 * @param {number} contentWidth
 * @returns {string}
 */
function renderWindow(window, paint, contentWidth) {
  if (window.remainingPercent === null) {
    return paint("dim", clip(window.note ?? "no percentage reported", Math.min(NOTE_MAX, contentWidth)));
  }
  const key = thresholdKey(window.remainingPercent);
  const parts = [
    paint(key, ringGlyph(window.remainingPercent)),
    paint(key, bar(window.remainingPercent)),
    paint(key, percentText(window.remainingPercent)),
    paint("dim", "left"),
  ];
  if (typeof window.sparkline === "string" && window.sparkline.length > 0) {
    parts.push(paint("dim", window.sparkline));
  }
  if (typeof window.resetsInSec === "number" && Number.isFinite(window.resetsInSec)) {
    parts.push(paint("dim", `· ${humanReset(window.resetsInSec)}`));
  }
  if (
    window.pace &&
    typeof window.pace.runsOutInSec === "number" &&
    window.pace.runsOutInSec > 0 &&
    window.pace.deltaPercent >= 10
  ) {
    parts.push(paint("warn", `· runs out in ${humanDuration(window.pace.runsOutInSec)}`));
  }
  if (window.note) {
    parts.push(paint("dim", `· ${clip(window.note, NOTE_MAX)}`));
  }
  return clip(parts.join(" "), contentWidth);
}

/**
 * True when a quota window is burning significantly faster (>= 20 percentage
 * points ahead) than linear elapsed time across its reset cycle.
 *
 * @param {import("../model.js").QuotaWindow | null} window
 * @param {number | null} usedPercent
 * @returns {boolean}
 */
export function isHotPace(window, usedPercent) {
  if (!window || usedPercent === null || usedPercent < 25 || usedPercent >= 100) return false;
  if (window.pace && typeof window.pace.deltaPercent === "number" && Number.isFinite(window.pace.deltaPercent)) {
    const resetsInSec = window.resetsInSec;
    if (typeof resetsInSec === "number" && resetsInSec <= 0) return false;
    return window.pace.deltaPercent >= 20 && window.pace.elapsedPercent > 0;
  }
  const totalSec = inferWindowSeconds(window);
  const resetsInSec = window.resetsInSec;
  if (!totalSec || typeof resetsInSec !== "number" || resetsInSec <= 0 || resetsInSec >= totalSec) return false;
  const elapsedPercent = ((totalSec - resetsInSec) / totalSec) * 100;
  return usedPercent - elapsedPercent >= 20;
}

/**
 * @param {import("../model.js").QuotaWindow | null | undefined} window
 * @returns {boolean}
 */
function isFiveHourWindow(window) {
  return (
    !isAuxiliaryWindow(window) &&
    (window?.id === "5h" ||
      /5h|session|hour/i.test(`${window?.id ?? ""} ${window?.label ?? ""}`) ||
      (typeof window?.windowSeconds === "number" && window.windowSeconds <= 6 * 3600))
  );
}

/**
 * @param {import("../model.js").QuotaWindow | null | undefined} window
 * @returns {boolean}
 */
function isWeeklyWindow(window) {
  return (
    !isAuxiliaryWindow(window) &&
    (window?.id === "weekly" ||
      /week|7d|7-day|seven/i.test(`${window?.id ?? ""} ${window?.label ?? ""}`) ||
      (typeof window?.windowSeconds === "number" &&
        window.windowSeconds >= 5 * 86_400 &&
        window.windowSeconds <= 8 * 86_400))
  );
}

/**
 * @param {import("../model.js").QuotaWindow | null | undefined} win
 * @returns {number | null}
 */
function usedPercentOfWindow(win) {
  if (!win) return null;
  if (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)) return win.usedPercent;
  if (typeof win.remainingPercent === "number" && Number.isFinite(win.remainingPercent)) return 100 - win.remainingPercent;
  return null;
}

/**
 * @param {import("../model.js").QuotaResult | undefined} provider
 * @param {(window: import("../model.js").QuotaWindow) => boolean} [matchFiveHour]
 * @param {(window: import("../model.js").QuotaWindow) => boolean} [matchWeekly]
 * @param {boolean} [fallbackToFirst]
 * @returns {{ provider: import("../model.js").QuotaResult | undefined, window: import("../model.js").QuotaWindow | null, windowTag: string | null }}
 */
function selectBoxWindowForProvider(
  provider,
  matchFiveHour = isFiveHourWindow,
  matchWeekly = isWeeklyWindow,
  fallbackToFirst = true,
) {
  const fiveHour = provider?.windows?.find(matchFiveHour) ?? null;
  const weekly = provider?.windows?.find(matchWeekly) ?? null;
  const fiveUsed = usedPercentOfWindow(fiveHour);
  const weeklyUsed = usedPercentOfWindow(weekly);
  if (
    weekly &&
    weeklyUsed !== null &&
    (fiveHour === null || (weeklyUsed >= WEEKLY_ALERT_PERCENT && (fiveUsed === null || weeklyUsed > fiveUsed)))
  ) {
    return { provider, window: weekly, windowTag: "7d" };
  }
  const fallback = fallbackToFirst ? (provider?.windows?.[0] ?? null) : null;
  return { provider, window: fiveHour ?? fallback, windowTag: null };
}

/** @param {import("../model.js").QuotaWindow} window */
function isAgyGeminiFiveHour(window) {
  return window.id === "gemini-5h" || (/gemini/i.test(window.id) && isFiveHourWindow(window));
}

/** @param {import("../model.js").QuotaWindow} window */
function isAgyGeminiWeekly(window) {
  return window.id === "gemini-weekly" || (/gemini/i.test(window.id) && isWeeklyWindow(window));
}

/** @param {import("../model.js").QuotaWindow} window */
function isAgyClaudeGptFiveHour(window) {
  return window.id === "claude-gpt-5h" || (/(claude|gpt|3p)/i.test(window.id) && isFiveHourWindow(window));
}

/** @param {import("../model.js").QuotaWindow} window */
function isAgyClaudeGptWeekly(window) {
  return window.id === "claude-gpt-weekly" || (/(claude|gpt|3p)/i.test(window.id) && isWeeklyWindow(window));
}

/**
 * Compact five-row quota widget, aligned against the terminal's right edge.
 *
 * @param {import("../model.js").QuotaResult[]} providers
 * @param {import("./theme.js").Paint} paint
 * @param {number} [totalWidth]
 * @returns {string[]}
 */
export function renderBoxWidget(providers, paint, totalWidth = typeof process?.stdout?.columns === "number" ? process.stdout.columns : 80) {
  const providersFor = (family) => providers.filter((provider) => provider.family === family);

  /** @type {Array<{ label: string, provider: import("../model.js").QuotaResult | undefined, window: import("../model.js").QuotaWindow | null, windowTag: string | null }>} */
  const presentRows = [];
  const agyProviders = providersFor("antigravity");
  const hasBothAgySources =
    agyProviders.some((provider) => provider.sourceKind === "agy-cli") &&
    agyProviders.some((provider) => provider.sourceKind === "pi");
  const pushRowsForProvider = (family, provider) => {
    if (family === "claude") {
      presentRows.push({ label: "Claude: ", ...selectBoxWindowForProvider(provider) });
      return;
    }
    if (family === "codex") {
      presentRows.push({ label: "Codex:  ", ...selectBoxWindowForProvider(provider) });
      return;
    }
    if (family === "antigravity") {
      const isPiWithBoth = hasBothAgySources && provider.sourceKind === "pi";
      const primaryLabel = isPiWithBoth ? "Agy Pi: " : "Agy:    ";
      const claudeGptLabel = isPiWithBoth ? "Agy PiC:" : "Agy C/G:";
      if (!provider.ok) {
        presentRows.push({ label: primaryLabel, provider, window: null, windowTag: null });
        return;
      }
      const gemini = selectBoxWindowForProvider(provider, isAgyGeminiFiveHour, isAgyGeminiWeekly, false);
      const claudeGpt = selectBoxWindowForProvider(provider, isAgyClaudeGptFiveHour, isAgyClaudeGptWeekly, false);
      if (gemini.window) presentRows.push({ label: primaryLabel, ...gemini });
      if (claudeGpt.window) presentRows.push({ label: claudeGptLabel, ...claudeGpt });
      if (!gemini.window && !claudeGpt.window) {
        presentRows.push({ label: primaryLabel, ...selectBoxWindowForProvider(provider) });
      }
      return;
    }
    if (family === "opencode-go") {
      presentRows.push({ label: "OP-Go:  ", ...selectBoxWindowForProvider(provider) });
      return;
    }
    if (family === "copilot") {
      presentRows.push({ label: "Copilot:", ...selectBoxWindowForProvider(provider) });
      return;
    }
    if (family === "openrouter") {
      presentRows.push({ label: "OpenRtr:", ...selectBoxWindowForProvider(provider) });
      return;
    }
    if (family === "github-actions") {
      presentRows.push({
        label: "GH Actions:",
        provider,
        window:
          provider.windows?.find((window) => window.id === "monthly") ??
          provider.windows?.find((window) => window.id.startsWith("monthly")) ??
          provider.windows?.[0] ??
          null,
        windowTag: null,
      });
      return;
    }
    const label = `${(FAMILY_SHORT[family] ?? family).slice(0, 7)}:`.padEnd(8);
    presentRows.push({ label, ...selectBoxWindowForProvider(provider) });
  };

  const seenFamilies = new Set(BOX_CANONICAL_FAMILIES);
  for (const family of BOX_CANONICAL_FAMILIES) {
    for (const provider of providersFor(family)) {
      pushRowsForProvider(family, provider);
    }
  }
  for (const provider of providers) {
    if (!seenFamilies.has(provider.family)) {
      seenFamilies.add(provider.family);
      for (const extra of providersFor(provider.family)) {
        pushRowsForProvider(provider.family, extra);
      }
    }
  }

  const configuredRows = presentRows.filter(({ provider }) => Boolean(provider && provider.notConfigured !== true));
  const emptyFallbackRows = [
    { label: "Claude: ", provider: undefined, window: null, windowTag: null },
    { label: "Codex:  ", provider: undefined, window: null, windowTag: null },
    { label: "Agy:    ", provider: undefined, window: null, windowTag: null },
    { label: "OP-Go:  ", provider: undefined, window: null, windowTag: null },
  ];
  const rows = configuredRows.length > 0 ? configuredRows : presentRows.length > 0 ? presentRows : emptyFallbackRows;

  const content = rows.map(({ label, provider, window, windowTag }) => {
    const name = paint("bold", label);
    if (!provider || !provider.ok) {
      const kind = provider ? errorKind(provider.error) : "missing";
      const glyph = provider ? errorGlyph(provider.error) : "·";
      const caption = provider ? errorCaption(provider.error) : "not configured";
      return { left: `${name} ${paint(statusPaintKeyForKind(kind), `${glyph} ${caption}`)}`, right: "" };
    }
    const used = usedPercentOfWindow(window);
    let mid = paint("unknown", "? n/a");
    if (used !== null) {
      const rem = Math.max(0, 100 - used);
      const key = thresholdKey(rem);
      const pace = isHotPace(window, used) ? paint("warn", "↑") : "";
      const tag = windowTag ? ` ${paint("dim", windowTag)}` : "";
      mid = `${paint(key, ringGlyph(rem))} ${paint(key, `${Math.round(used)}%`.padStart(4))}${pace}${tag}`;
    }
    const effectiveResetsInSec =
      (typeof window?.resetsInSec === "number" && Number.isFinite(window.resetsInSec) ? window.resetsInSec : null) ??
      (used === 0 && typeof window?.windowSeconds === "number" && window.windowSeconds > 0
        ? window.windowSeconds
        : null);
    return {
      left: `${name} ${mid}`,
      right: paint("dim", `R:${humanDuration(effectiveResetsInSec)}`),
    };
  });
  const hasMaxWidth = typeof totalWidth === "number" && Number.isFinite(totalWidth) && totalWidth > 0;
  const rawInnerWidth = Math.max(
    25,
    ...content.map(({ left, right }) => visibleLength(left) + (right ? 2 + visibleLength(right) : 0)),
  );
  const innerWidth = hasMaxWidth ? Math.min(rawInnerWidth, Math.max(1, totalWidth - 4)) : rawInnerWidth;
  const headerRaw =
    innerWidth >= 6
      ? paint("accent", `╭─ Quota ${"─".repeat(innerWidth - 6)}╮`)
      : paint("accent", `╭${"─".repeat(innerWidth + 2)}╮`);
  const header = hasMaxWidth && visibleLength(headerRaw) > totalWidth ? clip(headerRaw, totalWidth) : headerRaw;
  const bottomRaw = paint("accent", `╰${"─".repeat(innerWidth + 2)}╯`);
  const bottom = hasMaxWidth && visibleLength(bottomRaw) > totalWidth ? clip(bottomRaw, totalWidth) : bottomRaw;
  const box = [
    header,
    ...content.map(({ left, right }) => {
      const fitsRight = right !== "" && visibleLength(left) + 2 + visibleLength(right) <= innerWidth;
      const rightText = fitsRight ? right : "";
      const leftRoom = Math.max(1, innerWidth - (rightText ? visibleLength(rightText) + 1 : 0));
      const leftText = visibleLength(left) > leftRoom ? clip(left, leftRoom) : left;
      const padding = " ".repeat(Math.max(0, innerWidth - visibleLength(leftText) - visibleLength(rightText)));
      const row = `${paint("accent", "│")} ${leftText}${padding}${rightText} ${paint("accent", "│")}`;
      return hasMaxWidth && visibleLength(row) > totalWidth ? clip(row, totalWidth) : row;
    }),
    bottom,
  ];
  return box.map((line) => `${" ".repeat(Math.max(0, totalWidth - visibleLength(line)))}${line}`);
}

export function renderPanel(providers, paint, meta = {}) {
  const terminalWidth = typeof process?.stdout?.columns === "number" ? process.stdout.columns : MAX_WIDTH;
  const hardMax = Math.max(MIN_WIDTH, Math.min(meta.maxWidth ?? MAX_WIDTH, terminalWidth - 2, MAX_WIDTH));

  // Render once at the hard maximum, then settle on the natural width of the
  // content so long degradation messages cannot stretch every other row.
  const firstPass = providers.flatMap((provider) => renderProviderLines(provider, paint, hardMax - BOX_PADDING));
  const natural = Math.max(...firstPass.map((line) => visibleLength(line)), MIN_WIDTH - BOX_PADDING);
  const contentWidth = Math.max(MIN_WIDTH - BOX_PADDING, Math.min(natural, hardMax - BOX_PADDING));

  /** @type {string[]} */
  const out = [];
  const title = " pi quota ";
  // Top border: "╭─" + title + dashes + "╮" must equal the content lines' width.
  out.push(paint("accent", `╭─${title}${"─".repeat(Math.max(0, contentWidth - 9))}╮`));

  for (const line of firstPass) {
    out.push(`${paint("accent", "│")} ${padVisible(clip(line, contentWidth), contentWidth)} ${paint("accent", "│")}`);
  }

  out.push(paint("accent", `├${"─".repeat(contentWidth + 2)}┤`));
  const footer = `read-only · ${meta.generatedAt ?? ""}`.trim();
  out.push(`${paint("accent", "│")} ${padVisible(clip(paint("dim", footer), contentWidth), contentWidth)} ${paint("accent", "│")}`);
  for (const warning of meta.warnings ?? []) {
    for (const piece of wrapPlain(warning, Math.max(1, contentWidth - 6))) {
      out.push(
        `${paint("accent", "│")} ${padVisible(clip(paint("warn", `warn: ${piece}`), contentWidth), contentWidth)} ${paint("accent", "│")}`,
      );
    }
  }
  out.push(paint("accent", `╰${"─".repeat(contentWidth + 2)}╯`));
  return out;
}

/**
 * Code-point length of a string ignoring ANSI SGR sequences.
 *
 * @param {string} text
 * @returns {number}
 */
export function visibleLength(text) {
  let count = 0;
  for (const _ of text.replace(ANSI_SGR_RE, "")) {
    count += 1;
  }
  return count;
}

/**
 * Pad to a visible width while preserving embedded ANSI sequences.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
export function padVisible(text, width) {
  const missing = width - visibleLength(text);
  return missing > 0 ? text + " ".repeat(missing) : text;
}

/**
 * One-line-per-provider summary used when `--compact` is requested.
 *
 * @param {import("../model.js").QuotaResult[]} providers
 * @param {import("./theme.js").Paint} paint
 * @returns {string[]}
 */
export function renderCompact(providers, paint) {
  return providers.map((provider) => {
    const window = headlineWindow(provider);
    const remaining = window?.remainingPercent ?? null;
    const key = provider.ok ? thresholdKey(remaining) : statusPaintKeyForKind(errorKind(provider.error));
    let status;
    if (!provider.ok) {
      status = `${errorGlyph(provider.error)} ${provider.error ?? "unavailable"}`;
    } else if (remaining === null) {
      status = "no percentage reported";
    } else {
      const reset =
        window && typeof window.resetsInSec === "number" && Number.isFinite(window.resetsInSec)
          ? ` · ${humanReset(window.resetsInSec)}`
          : "";
      status = `${ringGlyph(remaining)} ${Math.round(remaining)}% left${reset}`;
    }
    return `${paint("bold", provider.label.padEnd(20))} ${paint(key, status)}`;
  });
}

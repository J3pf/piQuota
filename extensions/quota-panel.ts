/**
 * Pi quota line — read-only quota for the providers Pi already owns.
 *
 * Surface: one compact line above the editor (its own row, so gentle-pi's shell
 * bar cannot pop it out), plus an optional detailed panel.
 *
 * Design rules:
 *   - the numbers are **used**, not remaining, so the line answers "how much have
 *     I burned" and the bar fills up as you spend;
 *   - each provider name is painted with its own brand colour, which Pi's theme
 *     does not expose, so it is emitted as truecolor ANSI. Widget string arrays
 *     are wrapped in Text components, which are ANSI-aware, so the codes are
 *     measured correctly. `NO_COLOR` / `TERM=dumb` disables them;
 *   - the semaphore is both colour and shape (empty circle = plenty left, filled
 *     circle = nearly spent), so it survives a colourblind or mono terminal;
 *   - the footer status is off by default: gentle-pi already owns that line and
 *     truncates it from the end.
 *
 * Commands: /quota, /usage, /quota refresh | line | panel | hide | status |
 * nostatus | json.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// `mergeLastGood` is intentionally NOT imported here: it lives in src/sticky.js
// and the CLI (`bin/piquota.js`) already applies it on every `--json` run, so the
// extension sees a report whose transiently-failed families already carry the last
// good snapshot in `provider.note`. The classifier below mirrors src/providers/error-kind.js
// so the extension can render category-specific glyphs without depending on the repo.

const STATUS_KEY = "00-quota";
const WIDGET_KEY = "quota-line";
const RAIL_KEY = "quota";
// Symbol shared with gentle-pi's runtime sidebar state registry.
const SIDEBAR_STATE_KEY = Symbol.for("gentle-pi.experimental-sidebar.state");
const SIDEBAR_CACHE_KEY = Symbol.for("gentle-pi.experimental-sidebar.cache");
const REFRESH_MS = Number(process.env.PI_QUOTA_REFRESH_MS) || 300_000;
const AGENT_END_DEBOUNCE_MS = 1_500;
const EXEC_TIMEOUT_MS = 30_000;

type QuotaWindow = {
  id: string;
  label: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  resetsInSec: number | null;
  windowSeconds?: number | null;
  note: string | null;
};

type QuotaProvider = {
  family: string;
  label: string;
  primaryWindowId?: string | null;
  account: string;
  plan: string | null;
  windows: QuotaWindow[];
  error: string | null;
  note?: string | null;
  ok: boolean;
  notConfigured?: boolean;
  sourceKind?: "pi" | "claude-code" | "codex-cli" | "agy-cli";
  updatedAt: string;
  expiresInMin: number | null;
};

type QuotaReport = {
  providers: QuotaProvider[];
  generatedAt: string;
  sources: string[];
  warnings: string[];
  byFamily: Record<string, QuotaProvider[]>;
};

type Theme = {
  fg: (key: string, text: string) => string;
  bold: (text: string) => string;
  bg?: (key: string, text: string) => string;
};

/** Only the UI surface this extension uses. */
type UiContext = {
  hasUI: boolean;
  model?: { provider?: string; id?: string } | null;
  ui: {
    theme: Theme;
    setStatus: (key: string, value: string | undefined) => void;
    setWidget: (key: string, value: any, options?: { placement?: string }) => void;
    notify: (message: string, type?: string) => void;
  };
};

/** Brand accents. Anthropic clay, OpenAI teal, Google blue, OpenCode accent. */
const BRAND: Record<string, string> = {
  claude: "#D97757",
  codex: "#10A37F",
  antigravity: "#4285F4",
  "opencode-go": "#007AFF",
  copilot: "#8957E5",
  openrouter: "#6366F1",
  "github-actions": "#2088FF",
};

const AGY_CG_COLOR = "#7AA2F7";
const FALLBACK_BRAND_COLOR = "#8B949E";
const PACE_ARROW_COLOR = "#E0AF68";
const HOT_PACE_MIN_USED = 25;
const HOT_PACE_DELTA = 20;
const EXPIRY_BADGE_MAX_MIN = 120;
const NARROW_WIDTH_NO_SIDEBAR = 140;
const NARROW_WIDTH_SIDEBAR = 100;

/** Short display names that stay legible in one row. */
const SHORT_NAME: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Agy",
  "opencode-go": "OP-Go",
  copilot: "Copilot",
  openrouter: "OpenRtr",
  "github-actions": "GH",
};

/**
 * Map a Pi session model object onto the normalized quota family it consumes.
 */
export function resolveActiveFamily(model: { provider?: string; id?: string } | null | undefined): string | null {
  if (!model || typeof model !== "object") return null;
  const provider = String(model.provider ?? "").toLowerCase();
  const id = String(model.id ?? "").toLowerCase();
  if (provider === "anthropic" || provider === "claude" || provider === "claude-code") return "claude";
  if (provider === "openai-codex" || provider === "codex" || provider === "openai") return "codex";
  if (provider === "antigravity" || provider === "google") return "antigravity";
  if (provider === "opencode-go" || provider === "opencode") return "opencode-go";
  if (provider === "github-copilot" || provider === "copilot") return "copilot";
  if (provider === "openrouter") return "openrouter";
  if (/claude/.test(id)) return "claude";
  if (/gpt|codex|^o[134]/.test(id)) return "codex";
  if (/gemini/.test(id)) return "antigravity";
  return null;
}

/** Semaphore bands, expressed in *used* percent. */
const BANDS = [
  { max: 25, color: "#3FB950", glyph: "○" },
  { max: 50, color: "#3FB950", glyph: "◔" },
  { max: 80, color: "#D29922", glyph: "◕" },
  { max: Infinity, color: "#F85149", glyph: "●" },
];

function colorEnabled(): boolean {
  return process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
}

/** 24-bit foreground colour; a no-op when colours are disabled. */
function paint(hex: string, text: string): string {
  if (!colorEnabled() || !/^#[0-9a-fA-F]{6}$/.test(hex)) return text;
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return `\u001b[38;2;${r};${g};${b}m${text}\u001b[0m`;
}

function bandFor(usedPercent: number) {
  return BANDS.find((band) => usedPercent < band.max) ?? BANDS[BANDS.length - 1];
}

function usedOf(window: QuotaWindow | null): number | null {
  if (!window) return null;
  if (typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)) return window.usedPercent;
  if (typeof window.remainingPercent === "number" && Number.isFinite(window.remainingPercent)) {
    return 100 - window.remainingPercent;
  }
  return null;
}

let cachedCliPath: string | null = null;

export function resolveCliPath(options?: {
  env?: Record<string, string | undefined>;
  siblingPath?: string | null;
  homeDir?: string;
  resetCache?: boolean;
}): string | null {
  if (options?.resetCache) cachedCliPath = null;
  const env = options?.env ?? process.env;
  const override = env.PI_QUOTA_BIN;
  if (override && existsSync(override)) return override;
  if (cachedCliPath && existsSync(cachedCliPath)) return cachedCliPath;

  let sibling: string | null = null;
  if (options?.siblingPath !== undefined) {
    sibling = options.siblingPath;
  } else {
    try {
      sibling = fileURLToPath(new URL("../bin/piquota.js", import.meta.url));
    } catch {}
  }
  if (sibling && existsSync(sibling)) {
    cachedCliPath = sibling;
    return sibling;
  }

  const home = options?.homeDir ?? homedir();
  for (const candidate of [
    join(home, ".local", "share", "pi-quota", "bin", "piquota.js"),
    join(home, ".local", "bin", "piquota"),
    join(home, ".pi", "agent", "npm", "node_modules", "@j3pf", "piquota", "bin", "piquota.js"),
  ]) {
    if (existsSync(candidate)) {
      cachedCliPath = candidate;
      return candidate;
    }
  }
  return null;
}

/**
 * Rank by how soon a window constrains you: 5h/session first, then daily,
 * weekly, monthly. Kept in sync with windowRank() in src/model.js.
 */
function windowRank(window: QuotaWindow): number {
  const seconds = window.windowSeconds;
  if (typeof seconds === "number" && seconds > 0) {
    if (seconds <= 6 * 3600) return 0;
    if (seconds <= 36 * 3600) return 1;
    if (seconds <= 8 * 86400) return 2;
    if (seconds <= 31 * 86400) return 3;
  }
  const id = (window.id ?? "").toLowerCase();
  if (/5h|session|hour|rolling/.test(id)) return 0;
  if (/daily|day/.test(id)) return 1;
  if (/weekly|week|7d/.test(id)) return 2;
  if (/monthly|month|30d/.test(id)) return 3;
  return 4;
}

/**
 * The window that represents a provider: the shortest one, so the row answers
 * "can I keep working right now". Prefers the window the CLI already chose.
 */
function headline(provider: QuotaProvider): QuotaWindow | null {
  const chosen = provider.windows.find((window) => window.id === provider.primaryWindowId);
  if (chosen) return chosen;

  const scored = provider.windows.filter((window) => usedOf(window) !== null);
  if (scored.length === 0) return provider.windows[0] ?? null;
  return scored.reduce((best, window) => {
    const bestRank = windowRank(best);
    const rank = windowRank(window);
    if (rank !== bestRank) return rank < bestRank ? window : best;
    return (usedOf(window) as number) > (usedOf(best) as number) ? window : best;
  });
}

function bar(usedPercent: number | null, width = 10): string {
  if (usedPercent === null) return "·".repeat(width);
  const filled = Math.round((Math.max(0, Math.min(100, usedPercent)) / 100) * width);
  return "█".repeat(filled) + "░".repeat(Math.max(0, width - filled));
}

function humanDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "unknown";
  if (seconds <= 0) return "now";
  const total = Math.round(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${total}s`;
}

type ErrorKind = "transient" | "throttle" | "expired" | "auth" | "missing" | "unknown";

/**
 * Classify a provider error so the renderer can paint a distinct glyph and
 * caption per cause. Mirrors src/providers/error-kind.js so the extension is
 * self-contained: the file lives in ~/.pi/agent/extensions and has no access
 * to the repo's `src/` tree.
 */
export function errorKind(error: string | null | undefined): ErrorKind {
  if (!error || typeof error !== "string") return "unknown";
  if (
    /token expired|token -?\d+m|expires in -\d+|sign-in expired|re-authenticate|expired or rejected|rejected by .* zen|rejected; run \/login|reconnect OpenCode in Pi/i.test(
      error,
    )
  ) {
    return "expired";
  }
  if (/HTTP 429|rate limited|backing off|throttle/i.test(error)) {
    return "throttle";
  }
  if (/\bHTTP 40[13]\b|\bstatus 40[13]\b|\b40[13]\s+(?:unauthorized|forbidden)\b|unauthorized|forbidden|invalid_grant|token rejected|not signed in|API key rejected/i.test(error)) {
    return "auth";
  }
  if (
    /no [a-z-]+ credential|has no (?:anthropic|openai-codex|antigravity|opencode-go|github-copilot|copilot|openrouter)?\s*(?:access |API )?(?:token|key)|Claude Code store has no access token|no Claude Code access token|no key stored|no (?:OpenCode session|"?__Host-console_session"?|"auth") cookie|no auth cookie:|no opencode\.ai session|Claude Code CLI has no readable credentials|requires the gh CLI/i.test(
      error,
    )
  ) {
    return "missing";
  }
  if (/HTTP 5\d\d|timed out|timeout|ECONNRESET|socket|network|fetch failed|ENOTFOUND|ETIMEDOUT|EPIPE|ECONNREFUSED|aborted|hang up/i.test(error)) {
    return "transient";
  }
  return "unknown";
}

function isRecoverableError(error: string | null | undefined): boolean {
  const kind = errorKind(error);
  return kind === "transient" || kind === "throttle";
}

function errorGlyph(error: string | null | undefined): string {
  switch (errorKind(error)) {
    case "transient":
      return "~";
    case "throttle":
      return "…";
    case "expired":
    case "auth":
      return "!";
    case "missing":
      return "·";
    default:
      return "?";
  }
}

export function errorCaption(error: string | null | undefined): string {
  if (!error) return "no data";
  switch (errorKind(error)) {
    case "throttle":
      return "rate-limited upstream";
    case "transient":
      return "upstream temporarily unavailable";
    case "expired":
      return "token expired";
    case "auth":
      return "credential rejected";
    case "missing":
      return "not configured";
    default:
      return "unavailable";
  }
}

/**
 * The one-row line: brand-coloured name plus a semaphore and the used percent.
 *
 *   Claude:○ 0%   Codex:○ 8%   Agy:○ 4%   Agy C/G:○ 4%   OP-Go:○ 3%
 */
export function renderLine(report: QuotaReport, theme: Theme, activeFamily: string | null = null): string {
  // Only display providers that are configured in Pi.
  // A provider that is simply not configured does not belong in the editor line.
  const active = report.providers.filter((provider) => provider.notConfigured !== true);
  if (active.length === 0) return theme.fg("dim", "quota: no providers configured in Pi");

  const ordered = activeFamily
    ? [
        ...active.filter((provider) => provider.family === activeFamily),
        ...active.filter((provider) => provider.family !== activeFamily),
      ]
    : active;

  const renderToken = (
    provider: QuotaProvider,
    label: string,
    window: QuotaWindow | null,
    color = BRAND[provider.family] ?? FALLBACK_BRAND_COLOR,
    windowTag: "7d" | null = null,
  ): string => {
    const isCurrent = Boolean(activeFamily && provider.family === activeFamily);
    const prefix = isCurrent ? "▸" : "";
    const name = paint(color, `${prefix}${label}:`);
    if (!provider.ok) {
      const kind = errorKind(provider.error);
      const glyph = errorGlyph(provider.error);
      const tone = kind === "transient" || kind === "throttle" ? "warning" : kind === "expired" || kind === "auth" ? "error" : "dim";
      return `${name}${theme.fg(tone, glyph)}`;
    }

    const used = usedOf(window);
    if (used === null) return `${name}${theme.fg("dim", "?")}`;

    const band = bandFor(used);
    const pace = isHotPace(window, used) ? paint(PACE_ARROW_COLOR, "↑") : "";
    const tag = windowTag ? ` ${theme.fg("dim", `(${windowTag})`)}` : "";
    return `${name}${paint(band.color, band.glyph)} ${paint(band.color, `${Math.round(used)}%`)}${pace}${tag}`;
  };
  const tokens = ordered.flatMap((provider) => {
    if (provider.family !== "antigravity") {
      if (provider.family === "github-actions") {
        return [renderToken(provider, SHORT_NAME[provider.family] ?? provider.family, headline(provider))];
      }
      const picked = selectActiveWindow(provider);
      return [
        renderToken(
          provider,
          SHORT_NAME[provider.family] ?? provider.family,
          picked.window ?? headline(provider),
          BRAND[provider.family] ?? FALLBACK_BRAND_COLOR,
          picked.window ? picked.windowTag : null,
        ),
      ];
    }
    const { gemini, claudeGpt } = antigravityGroupWindows(provider);
    return [
      renderToken(provider, "Agy", gemini.window, BRAND.antigravity, gemini.windowTag),
      renderToken(provider, "Agy C/G", claudeGpt.window, AGY_CG_COLOR, claudeGpt.windowTag),
    ];
  });
  return tokens.join("  ");
}

function visibleLength(text: string): number {
  return text.replace(/\u001b\[[0-9;]*m/g, "").length;
}

/**
 * Clip themed text to a visible width without cutting an ANSI sequence in half.
 * gentle-pi drops the entire rail when one card line overflows its column, so a
 * long error caption must shorten the line instead of widening it.
 */
function clipVisible(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleLength(text) <= width) return text;
  const tokens = text.match(/\u001b\[[0-9;]*m|[\s\S]/g) ?? [];
  let out = "";
  let used = 0;
  for (const token of tokens) {
    if (token.startsWith("\u001b")) {
      out += token;
      continue;
    }
    if (used >= width - 1) break;
    out += token;
    used += 1;
  }
  return `${out}\u2026\u001b[0m`;
}

const WEEKLY_ALERT_PERCENT = 60;

function isFiveHour(window: QuotaWindow): boolean {
  return (
    window.id === "5h" ||
    /5h|session|hour/i.test(`${window.id} ${window.label}`) ||
    (typeof window.windowSeconds === "number" && window.windowSeconds <= 6 * 3600)
  );
}

function isWeekly(window: QuotaWindow): boolean {
  return (
    window.id === "weekly" ||
    /week|7d|7-day|seven/i.test(`${window.id} ${window.label}`) ||
    (typeof window.windowSeconds === "number" && window.windowSeconds >= 5 * 86_400 && window.windowSeconds <= 8 * 86_400)
  );
}

function inferWindowSeconds(window: QuotaWindow | null): number | null {
  if (!window) return null;
  if (typeof window.windowSeconds === "number" && window.windowSeconds > 0) return window.windowSeconds;
  if (isFiveHour(window)) return 5 * 3600;
  if (isWeekly(window)) return 7 * 86_400;
  if (window.id === "monthly" || /month|30d|30-day/i.test(`${window.id} ${window.label}`)) return 30 * 86_400;
  return null;
}

export function isHotPace(window: QuotaWindow | null, usedPercent: number | null): boolean {
  if (!window || usedPercent === null || usedPercent < HOT_PACE_MIN_USED || usedPercent >= 100) return false;
  const totalSec = inferWindowSeconds(window);
  const resetsInSec = window.resetsInSec;
  if (!totalSec || typeof resetsInSec !== "number" || resetsInSec <= 0 || resetsInSec >= totalSec) return false;
  const elapsedPercent = ((totalSec - resetsInSec) / totalSec) * 100;
  return usedPercent - elapsedPercent >= HOT_PACE_DELTA;
}

/**
 * Pick the active quota window for a compact row/token.
 *
 * Defaults to the 5h window because that reflects immediate burst capacity,
 * but promotes the 7d (weekly) window with an explicit `"7d"` tag whenever the
 * 7d window reaches the warning threshold (>= 60% used) and is more restrictive
 * than the 5h window, or when only a 7d window exists.
 */
function selectActiveWindow(
  provider: QuotaProvider | undefined,
  matchFiveHour: (window: QuotaWindow) => boolean = isFiveHour,
  matchWeekly: (window: QuotaWindow) => boolean = isWeekly,
): { provider: QuotaProvider | undefined; window: QuotaWindow | null; windowTag: "7d" | null } {
  const fiveHour = provider?.windows.find(matchFiveHour) ?? null;
  const weekly = provider?.windows.find(matchWeekly) ?? null;
  const fiveUsed = usedOf(fiveHour);
  const weeklyUsed = usedOf(weekly);
  if (
    weekly &&
    weeklyUsed !== null &&
    (fiveHour === null || (weeklyUsed >= WEEKLY_ALERT_PERCENT && (fiveUsed === null || weeklyUsed > fiveUsed)))
  ) {
    return { provider, window: weekly, windowTag: "7d" };
  }
  return { provider, window: fiveHour ?? provider?.windows[0] ?? null, windowTag: null };
}

const isAgyGeminiFiveHour = (window: QuotaWindow): boolean =>
  window.id === "gemini-5h" || (/gemini/i.test(window.id) && isFiveHour(window));
const isAgyGeminiWeekly = (window: QuotaWindow): boolean =>
  window.id === "gemini-weekly" || (/gemini/i.test(window.id) && isWeekly(window));
const isAgyClaudeGptFiveHour = (window: QuotaWindow): boolean =>
  window.id === "claude-gpt-5h" || (/(claude|gpt|3p)/i.test(window.id) && isFiveHour(window));
const isAgyClaudeGptWeekly = (window: QuotaWindow): boolean =>
  window.id === "claude-gpt-weekly" || (/(claude|gpt|3p)/i.test(window.id) && isWeekly(window));

function antigravityGroupWindows(provider: QuotaProvider | undefined) {
  return {
    gemini: selectActiveWindow(provider, isAgyGeminiFiveHour, isAgyGeminiWeekly),
    claudeGpt: selectActiveWindow(provider, isAgyClaudeGptFiveHour, isAgyClaudeGptWeekly),
  };
}

type CompactQuotaRow = {
  label: string;
  color: string;
  provider: QuotaProvider | undefined;
  window: QuotaWindow | null;
  windowTag: "7d" | null;
};

function buildCompactQuotaRows(report: QuotaReport | null): CompactQuotaRow[] {
  if (!report) return [];
  const providerFor = (family: string): QuotaProvider | undefined =>
    report.providers.find((provider) => provider.family === family);
  const agy = antigravityGroupWindows(providerFor("antigravity"));
  const allRows: CompactQuotaRow[] = [
    { label: "Claude: ", color: BRAND.claude, ...selectActiveWindow(providerFor("claude")) },
    { label: "Codex:  ", color: BRAND.codex, ...selectActiveWindow(providerFor("codex")) },
    { label: "Agy:    ", color: BRAND.antigravity, ...agy.gemini },
    { label: "Agy C/G:", color: AGY_CG_COLOR, ...agy.claudeGpt },
    { label: "OP-Go:  ", color: BRAND["opencode-go"], ...selectActiveWindow(providerFor("opencode-go")) },
  ];
  if (providerFor("copilot")) {
    allRows.push({ label: "Copilot:", color: BRAND.copilot, ...selectActiveWindow(providerFor("copilot")) });
  }
  if (providerFor("openrouter")) {
    allRows.push({ label: "OpenRtr:", color: BRAND.openrouter, ...selectActiveWindow(providerFor("openrouter")) });
  }
  const ghProvider = providerFor("github-actions");
  if (ghProvider) {
    allRows.push({
      label: "GH Actions:",
      color: BRAND["github-actions"],
      provider: ghProvider,
      window: ghProvider.windows.find((window) => window.id === "monthly") ?? null,
      windowTag: null,
    });
  }
  const configuredRows = allRows.filter(({ provider }) => Boolean(provider && provider.notConfigured !== true));
  return configuredRows.length > 0 ? configuredRows : allRows;
}

function effectiveResetSeconds(window: QuotaWindow | null, used: number | null): number | null {
  return (
    window?.resetsInSec ??
    (used === 0 && typeof window?.windowSeconds === "number" && window.windowSeconds > 0
      ? window.windowSeconds
      : null)
  );
}

function formatCompactRow(
  row: CompactQuotaRow,
  theme: Theme,
  options: { styleError: boolean; showStaleIndicator: boolean; showResetWhenUnknown: boolean },
): { left: string; right: string } {
  const { label, color, provider, window, windowTag } = row;
  const name = paint(color, label);
  const showingLastKnownValues = Boolean(provider?.note && /last known values/i.test(provider.note));
  if (!provider || (!provider.ok && !showingLastKnownValues)) {
    const message = `! ${provider ? errorCaption(provider.error) : "not configured"}`;
    return { left: `${name} ${options.styleError ? theme.fg("error", message) : message}`, right: "" };
  }
  const used = usedOf(window);
  if (used === null) {
    if (!options.showResetWhenUnknown) return { left: `${name} ? n/a`, right: "" };
    return {
      left: `${name} ${theme.fg("dim", "? n/a")}`,
      right: `${theme.fg("dim", "R:")}${paint(PACE_ARROW_COLOR, humanDuration(effectiveResetSeconds(window, null)))}`,
    };
  }
  const band = bandFor(used);
  const indicator = options.showStaleIndicator && showingLastKnownValues ? `${theme.fg("warning", "~")} ` : "";
  const pace = isHotPace(window, used) ? paint(PACE_ARROW_COLOR, "↑") : "";
  const tag = windowTag ? ` ${theme.fg("dim", windowTag)}` : "";
  return {
    left: `${name} ${indicator}${paint(band.color, `${band.glyph} ${`${Math.round(used)}%`.padStart(4)}`)}${pace}${tag}`,
    right: `${theme.fg("dim", "R:")}${paint(PACE_ARROW_COLOR, humanDuration(effectiveResetSeconds(window, used)))}`,
  };
}

/** Compact five-row quota widget aligned to the right edge of the editor. */
export function renderBox(report: QuotaReport, theme: Theme, totalWidth?: number): string[] {
  const rows = buildCompactQuotaRows(report);
  const content = rows.map((row) =>
    formatCompactRow(row, theme, { styleError: true, showStaleIndicator: false, showResetWhenUnknown: true }),
  );
  const innerWidth = Math.max(25, ...content.map(({ left, right }) => visibleLength(left) + (right ? 2 + visibleLength(right) : 0)));
  const box = [
    `╭─ Quota ${"─".repeat(Math.max(0, innerWidth - 6))}╮`,
    ...content.map(({ left, right }) => {
      const padding = right
        ? " ".repeat(Math.max(1, innerWidth - visibleLength(left) - visibleLength(right)))
        : " ".repeat(Math.max(0, innerWidth - visibleLength(left)));
      return `│ ${left}${padding}${right} │`;
    }),
    `╰${"─".repeat(innerWidth + 2)}╯`,
  ];
  const width = totalWidth ?? (process.stdout.columns || 80);
  return box.map((line) => `${" ".repeat(Math.max(0, width - visibleLength(line)))}${line}`);
}

function renderSidebarCard(report: QuotaReport | null, theme: Theme, width: number, lastError: string | null = null): string[] {
  const cardWidth = Math.max(4, width);
  const innerWidth = cardWidth - 4;
  const rows = buildCompactQuotaRows(report);
  const content =
    rows.length > 0
      ? rows.map((row) =>
          formatCompactRow(row, theme, { styleError: false, showStaleIndicator: true, showResetWhenUnknown: false }),
        )
      : [
          {
            left: lastError
              ? theme.fg("error", `! quota unavailable: ${lastError}`)
              : theme.fg("dim", "loading quota …"),
            right: "",
          },
        ];
  return [
    `╭─ Quota ${"─".repeat(Math.max(0, cardWidth - 10))}╮`,
    ...content.map(({ left, right }) => {
      // The right column is dropped before the left one is clipped: a reset countdown
      // matters less than the provider name and its percentage.
      const fits = right !== "" && 2 + visibleLength(left) + 2 + visibleLength(right) + 2 <= cardWidth;
      const rightText = fits ? right : "";
      const leftRoom = innerWidth - (rightText === "" ? 0 : visibleLength(rightText) + 1);
      const leftText = clipVisible(left, Math.max(1, leftRoom));
      const padding = " ".repeat(Math.max(0, innerWidth - visibleLength(leftText) - visibleLength(rightText)));
      return `│ ${leftText}${padding}${rightText} │`;
    }),
    `╰${"─".repeat(Math.max(0, cardWidth - 2))}╯`,
  ];
}

/** The detailed panel: every window, with a used-fraction bar. */
function renderPanel(report: QuotaReport, theme: Theme): string[] {
  const lines: string[] = [];
  const active = report.providers.filter((provider) => provider.notConfigured !== true);
  const unconfigured = report.providers.filter((provider) => provider.notConfigured === true);

  for (const provider of active) {
    const name = paint(BRAND[provider.family] ?? FALLBACK_BRAND_COLOR, provider.label);
    const meta = [provider.account];
    if (provider.plan) meta.push(`plan ${provider.plan}`);
    // Multiple stores can back Claude, Codex, or Antigravity; surface which one answered.
    if (provider.sourceKind === "claude-code") meta.push("Claude Code CLI");
    if (provider.sourceKind === "codex-cli") meta.push("Codex CLI");
    if (provider.sourceKind === "agy-cli" && !/agy/i.test(provider.account)) meta.push("agy CLI");
    if (provider.expiresInMin !== null && provider.expiresInMin <= EXPIRY_BADGE_MAX_MIN) {
      meta.push(
        provider.expiresInMin < 0
          ? theme.fg("error", "token expired")
          : theme.fg("dim", `token ${provider.expiresInMin}m`),
      );
    }
    lines.push(`${name} ${theme.fg("dim", `· ${meta.join(" · ")}`)}`);

    if (!provider.ok) {
      const kind = errorKind(provider.error);
      const glyph = errorGlyph(provider.error);
      const color = kind === "transient" || kind === "throttle" ? "warning" : kind === "expired" || kind === "auth" ? "error" : "dim";
      const headlineText = isRecoverableError(provider.error) && provider.note
        ? errorCaption(provider.error)
        : (provider.note ?? errorCaption(provider.error));
      lines.push(`  ${theme.fg(color, glyph)} ${theme.fg("warning", headlineText)}`);
      if (isRecoverableError(provider.error) && provider.note) lines.push(`  ${theme.fg("warning", provider.note)}`);
      continue;
    }
    if (provider.note) lines.push(`  ${theme.fg("warning", `~ ${provider.note}`)}`);
    if (provider.windows.length === 0) {
      lines.push(`  ${theme.fg("dim", "no rate-limit windows reported")}`);
      continue;
    }

    const width = Math.max(...provider.windows.map((window) => window.label.length));
    for (const window of provider.windows) {
      const used = usedOf(window);
      const label = theme.fg("dim", window.label.padEnd(width));
      if (used === null) {
        lines.push(`  ${label}  ${theme.fg("dim", window.note ?? "no percentage reported")}`);
        continue;
      }
      const band = bandFor(used);
      const reset = window.resetsInSec === null ? "" : theme.fg("dim", ` · reset in ${humanDuration(window.resetsInSec)}`);
      lines.push(
        `  ${label}  ${paint(band.color, band.glyph)} ${paint(band.color, bar(used))} ` +
          `${paint(band.color, `${used.toFixed(used < 10 ? 1 : 0)}%`.padStart(5))} ` +
          `${theme.fg("dim", "used")}${reset}`,
      );
    }
  }
  lines.push(theme.fg("dim", `used % · read-only · ${report.generatedAt}`));
  if (unconfigured.length > 0) {
    const names = unconfigured.map((p) => SHORT_NAME[p.family] ?? p.family).join(", ");
    lines.push(theme.fg("dim", `not configured in Pi: ${names}`));
  }
  for (const warning of report.warnings.slice(0, 3)) {
    lines.push(theme.fg("warning", `warn: ${warning}`));
  }
  return lines;
}

function mergeWarnings(existing: string[] | undefined, incoming: string[] | undefined, family: string): string[] {
  const familyPrefix = `${family.toLowerCase()}:`;
  const kept = (existing ?? []).filter((warning) => !warning.toLowerCase().startsWith(familyPrefix));
  const merged = [...kept];
  for (const warning of incoming ?? []) {
    if (!merged.includes(warning)) merged.push(warning);
  }
  return merged;
}

type RefreshRequest = {
  ctx: UiContext;
  bypassCache: boolean;
  bypassBackoff: boolean;
  onlyFamily: string | null;
};

type RefreshOptions = {
  bypassCache?: boolean;
  bypassBackoff?: boolean;
  onlyFamily?: string | null;
  wait?: boolean;
};

export default function quotaPanelExtension(pi: ExtensionAPI): void {
  let report: QuotaReport | null = null;
  let activeRefresh: Promise<void> | null = null;
  let pendingRefresh: RefreshRequest | null = null;
  let cachedOmarchyPresent: boolean | undefined;
  let timer: ReturnType<typeof setInterval> | null = null;
  let agentEndTimer: ReturnType<typeof setTimeout> | null = null;
  let panelVisible = false;
  /** The compact box is the default surface: its own row, nothing competes for it. */
  let lineVisible = true;
  let boxVisible = true;
  let explicitBox = false;
  /** gentle-pi owns the footer and truncates it from the end, so start off. */
  let statusVisible = false;
  let lastError: string | null = null;
  let disposed = false;
  /** True once the installed gentle-pi is known to paint a rail slot for this card. */
  let railMode = false;

  /**
   * Load the rail inspector from the installed CLI tree. A missing patcher disables
   * native-layout detection; the runtime chaining hook remains available.
   */
  async function loadRailPatcher(): Promise<{
    resolveGentlePiLayout: (options?: { dir?: string }) => { layoutPath: string; present: boolean };
    inspectRailPatch: (options: { layoutPath: string }) => { state: string };
  } | null> {
    const cli = resolveCliPath();
    if (!cli) return null;
    const modulePath = join(dirname(cli), "..", "src", "gentle-pi", "rail-patch.js");
    if (!existsSync(modulePath)) return null;
    try {
      return await import(pathToFileURL(modulePath).href);
    } catch {
      return null;
    }
  }

  /** Inspect the gentle-pi rail slot without changing package files. */
  async function syncRailPatch(): Promise<void> {
    railMode = false;
    const patcher = await loadRailPatcher();
    if (!patcher) return;
    const layout = patcher.resolveGentlePiLayout();
    if (!layout.present) return;
    const inspection = patcher.inspectRailPatch({ layoutPath: layout.layoutPath });
    railMode = inspection.state === "patched";
  }

  async function runCli(args: string[]): Promise<QuotaReport | null> {
    const cli = resolveCliPath();
    if (!cli) {
      lastError = "piquota not installed: run install.sh from the pi-quota repo";
      return null;
    }
    try {
      const runner = /node(\.exe)?$/i.test(process.execPath) ? process.execPath : "node";
      const result = await pi.exec(runner, [cli, ...args], { timeout: EXEC_TIMEOUT_MS });
      if (!result.stdout || result.stdout.trim() === "") {
        lastError = result.stderr?.trim() || "piquota produced no output";
        return null;
      }
      const parsed = JSON.parse(result.stdout) as QuotaReport;
      if (!parsed || !Array.isArray(parsed.providers)) {
        lastError = "piquota output was not a quota report";
        return null;
      }
      lastError = null;
      return parsed;
    } catch (error) {
      lastError = (error as { message?: string })?.message ?? String(error);
      return null;
    }
  }

  function paintUi(ctx: UiContext): void {
    if (disposed) return;
    const theme = ctx.ui.theme;
    const activeFamily = resolveActiveFamily(ctx.model);

    if (statusVisible) {
      ctx.ui.setStatus(
        STATUS_KEY,
        report
          ? renderLine(report, theme, activeFamily)
          : lastError
            ? theme.fg("error", "quota unavailable")
            : theme.fg("dim", "quota …"),
      );
    } else {
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }

    if (panelVisible && report) {
      ctx.ui.setWidget(WIDGET_KEY, renderPanel(report, theme), { placement: "aboveEditor" });
      return;
    }

    if (!boxVisible && !lineVisible && !(panelVisible && !report && lastError)) {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }

    ctx.ui.setWidget(
      WIDGET_KEY,
      (tui: any, widgetTheme: Theme) => {
        const rawState = tui?.terminal?.[SIDEBAR_STATE_KEY];
        const activeTheme = widgetTheme || theme;
        const digest = () =>
          report
            ? `${report.generatedAt}:${report.providers
                .map((provider) =>
                  provider.windows
                    .map((window) => [window.id, window.usedPercent, window.remainingPercent, window.resetsAt, window.resetsInSec].join(","))
                    .join(";"),
                )
                .join("|")}`
            : lastError
              ? `error:${lastError}`
              : "loading";
        let nativeQuotaRendered = false;
        const nativeQuotaLengths = new Map<number, number>();
        const quotaRanges = new Map<number, { footerHeight: number; start: number; count: number }>();
        const rail = {
          digest,
          render: (w: number) => {
            nativeQuotaRendered = true;
            const lines = renderSidebarCard(report, activeTheme, w, lastError);
            nativeQuotaLengths.set(w, lines.length);
            return lines;
          },
          cardGroups: (w: number) => {
            const count = nativeQuotaLengths.get(w) ?? 0;
            return {
              groups: [],
              loose: Array.from({ length: count }, (_, index) => index),
            };
          },
          invalidate() {},
        };

        let registeredState: any = null;
        const invalidateSidebarCache = () => {
          const cache = tui?.terminal?.[SIDEBAR_CACHE_KEY];
          if (cache && typeof cache.revision === "number") {
            cache.revision++;
          }
        };

        const ensureSidebarRegistration = (targetState: any): boolean => {
          if (!targetState?.parts) return false;
          registeredState = targetState;
          let changed = false;

          if (targetState.parts.get(RAIL_KEY) !== rail) {
            targetState.parts.set(RAIL_KEY, rail);
            changed = true;
          }

          // Runtime resilience: if gentle-pi's rail has a footer part, but railMode is
          // false (e.g. unpatched gentle-pi, freshly updated package before restart, or
          // read-only filesystem), wrap the footer component so the quota card is
          // seamlessly rendered right under the footer in both tinted and transparent
          // (carded) rail surfaces.
          if (!railMode && targetState.parts.has("footer")) {
            const currentFooter = targetState.parts.get("footer");
            if (currentFooter && !(currentFooter as any).__piQuotaChained) {
              const originalFooter = currentFooter;
              const chainedFooter = {
                ...originalFooter,
                __piQuotaChained: true,
                __piQuotaOriginal: originalFooter,
                digest() {
                  const fd = originalFooter.digest?.() ?? "";
                  return nativeQuotaRendered ? fd : `${fd}:quota:${digest()}`;
                },
                render(w: number) {
                  const fl = [...(originalFooter.render(w) ?? [])];
                  if (nativeQuotaRendered) {
                    quotaRanges.set(w, { footerHeight: fl.length, start: fl.length, count: 0 });
                    return fl;
                  }
                  const ql = renderSidebarCard(report, activeTheme, w, lastError);
                  if (!ql || ql.length === 0) {
                    quotaRanges.set(w, { footerHeight: fl.length, start: fl.length, count: 0 });
                    return fl;
                  }
                  quotaRanges.set(w, { footerHeight: fl.length, start: fl.length + 1, count: ql.length });
                  return [...fl, "", ...ql];
                },
                cardGroups(w: number) {
                  const base = originalFooter.cardGroups?.(w);
                  if (!base || nativeQuotaRendered) return base;
                  const range = quotaRanges.get(w);
                  if (!range || range.count === 0) return base;
                  const quotaLoose = Array.from({ length: range.count }, (_, index) => range.start + index);
                  return {
                    ...base,
                    loose: [...(base.loose ?? []), ...quotaLoose],
                  };
                },
                handleMouse(event: any) {
                  const range = event && typeof event.width === "number" ? quotaRanges.get(event.width) : undefined;
                  if (range && typeof event.y === "number" && event.y >= range.footerHeight) {
                    return undefined;
                  }
                  const forwarded =
                    range && typeof event.height === "number"
                      ? { ...event, height: range.footerHeight }
                      : event;
                  return originalFooter.handleMouse?.(forwarded);
                },
                invalidate() {
                  originalFooter.invalidate?.();
                },
              };
              targetState.parts.set("footer", chainedFooter);
              changed = true;
            }
          }

          if (changed) {
            invalidateSidebarCache();
          }
          return changed;
        };

        ensureSidebarRegistration(rawState);

        return {
          render: (w: number) => {
            const liveState = tui?.terminal?.[SIDEBAR_STATE_KEY] ?? rawState;
            if (ensureSidebarRegistration(liveState)) {
              tui?.requestRender?.();
            }
            const isFullscreen = (tui as any)?.mode === "fullscreen";
            const cols = tui?.terminal?.columns ?? process.stdout.columns ?? 0;
            const isRailActive = Boolean(liveState && (liveState.active || (cols >= NARROW_WIDTH_NO_SIDEBAR && isFullscreen)));
            if (isRailActive) return [];
            if (!report) {
              return [
                lastError
                  ? activeTheme.fg("error", `quota unavailable: ${lastError}`)
                  : activeTheme.fg("dim", "quota …"),
              ];
            }
            // When gentle-pi is present and the sidebar is inactive (narrow screen / breakpoint < 140),
            // or when the terminal is narrow (< 100), collapse to a single line like gentle-pi's other
            // components do, unless the user explicitly requested the box with `/quota box`.
            if ((liveState !== undefined || w < NARROW_WIDTH_SIDEBAR) && !explicitBox) {
              return [renderLine(report, activeTheme, activeFamily)];
            }
            if (boxVisible) return renderBox(report, activeTheme, w);
            if (lineVisible) return [renderLine(report, activeTheme, activeFamily)];
            return [];
          },
          dispose: () => {
            const targetState = tui?.terminal?.[SIDEBAR_STATE_KEY] ?? registeredState ?? rawState;
            if (targetState?.parts?.get(RAIL_KEY) === rail) targetState.parts.delete(RAIL_KEY);
            const currentFooter = targetState?.parts?.get("footer");
            if (currentFooter?.__piQuotaChained && currentFooter.__piQuotaOriginal) {
              targetState.parts.set("footer", currentFooter.__piQuotaOriginal);
            }
            invalidateSidebarCache();
          },
        };
      },
      { placement: "aboveEditor" },
    );
  }

  function isOmarchyPresent(): boolean {
    if (process.env.PI_QUOTA_OMARCHY_DIR) return true;
    if (cachedOmarchyPresent !== undefined) return cachedOmarchyPresent;
    const home = homedir();
    const stateBase = process.env.XDG_STATE_HOME || join(home, ".local", "state");
    cachedOmarchyPresent = existsSync(join(stateBase, "omarchy")) || existsSync(join(home, ".config", "omarchy"));
    return cachedOmarchyPresent;
  }

  function queuePendingRefresh(nextReq: RefreshRequest): void {
    if (!pendingRefresh) {
      pendingRefresh = nextReq;
      return;
    }
    const mergedFamily =
      pendingRefresh.onlyFamily && nextReq.onlyFamily && pendingRefresh.onlyFamily === nextReq.onlyFamily
        ? pendingRefresh.onlyFamily
        : null;
    pendingRefresh = {
      ctx: nextReq.ctx,
      bypassCache: pendingRefresh.bypassCache || nextReq.bypassCache,
      bypassBackoff: pendingRefresh.bypassBackoff || nextReq.bypassBackoff,
      onlyFamily: mergedFamily,
    };
  }

  async function executeRefresh(req: RefreshRequest): Promise<void> {
    const { ctx, bypassCache, bypassBackoff, onlyFamily } = req;
    const cacheFlag = bypassBackoff ? "--force" : bypassCache ? "--no-cache" : null;
    const baseArgs =
      onlyFamily && report
        ? cacheFlag
          ? ["--json", onlyFamily, cacheFlag]
          : ["--json", onlyFamily]
        : cacheFlag
          ? ["--json", cacheFlag]
          : ["--json"];
    const cliArgs = isOmarchyPresent() ? [...baseArgs, "--sync-omarchy"] : baseArgs;
    const next = await runCli(cliArgs);
    if (disposed) return;
    if (next) {
      if (onlyFamily && report) {
        const updatedProviders = next.providers.filter((provider) => provider.family === onlyFamily);
        if (updatedProviders.length > 0) {
          let replaced = false;
          const mergedProviders: QuotaProvider[] = [];
          for (const provider of report.providers) {
            if (provider.family === onlyFamily) {
              if (!replaced) {
                mergedProviders.push(...updatedProviders);
                replaced = true;
              }
            } else {
              mergedProviders.push(provider);
            }
          }
          if (!replaced) {
            mergedProviders.push(...updatedProviders);
          }
          report = {
            ...report,
            generatedAt: next.generatedAt,
            warnings: mergeWarnings(report.warnings, next.warnings, onlyFamily),
            providers: mergedProviders,
            byFamily: {
              ...(report.byFamily ?? {}),
              [onlyFamily]: updatedProviders,
            },
          };
        } else {
          report = next;
        }
      } else {
        report = next;
      }
    }
    paintUi(ctx);
  }

  async function refresh(ctx: UiContext, options: RefreshOptions = {}): Promise<void> {
    const req: RefreshRequest = {
      ctx,
      bypassCache: Boolean(options.bypassCache),
      bypassBackoff: Boolean(options.bypassBackoff),
      onlyFamily: options.onlyFamily ?? null,
    };
    if (activeRefresh) {
      if (req.bypassBackoff || req.bypassCache) {
        queuePendingRefresh(req);
        while (activeRefresh) {
          await activeRefresh;
        }
      } else if (options.wait) {
        await activeRefresh;
      }
      return;
    }

    const loop = (async () => {
      let current: RefreshRequest | null = req;
      try {
        while (current && !disposed) {
          await executeRefresh(current);
          current = pendingRefresh;
          pendingRefresh = null;
        }
      } finally {
        if (activeRefresh === loop) activeRefresh = null;
      }
    })();
    activeRefresh = loop;
    await loop;
  }

  pi.on("session_start", async (_event, ctx) => {
    // SAFETY: Pi's session context implements UiContext when hasUI is true.
    const ui = ctx as unknown as UiContext;
    if (!ui.hasUI) return;
    disposed = false;
    // Resolve the native rail mode before the first paint.
    await syncRailPatch();
    if (disposed) return;
    paintUi(ui);
    void refresh(ui);
    if (timer) clearInterval(timer);
    if (disposed) return;
    timer = setInterval(() => {
      if (!ui.hasUI || disposed) return;
      void refresh(ui);
    }, REFRESH_MS);
    // SAFETY: Node.js Timer provides unref to prevent hanging process exit.
    (timer as unknown as { unref?: () => void }).unref?.();
  });

  pi.on("agent_start", () => {
    if (agentEndTimer) {
      clearTimeout(agentEndTimer);
      agentEndTimer = null;
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    // SAFETY: Pi's agent_end context implements UiContext when hasUI is true.
    const ui = ctx as unknown as UiContext;
    if (!ui.hasUI || disposed) return;
    if (agentEndTimer) clearTimeout(agentEndTimer);
    const debounceMs = Number(process.env.PI_QUOTA_EVENT_DEBOUNCE_MS) || AGENT_END_DEBOUNCE_MS;
    agentEndTimer = setTimeout(() => {
      agentEndTimer = null;
      if (!ui.hasUI || disposed) return;
      // Automatic post-turn refresh bypasses the TTL cache (--no-cache) without
      // clearing active 429 backoff cooldowns (--force is reserved for manual refreshes).
      void refresh(ui, {
        bypassCache: true,
        bypassBackoff: false,
        onlyFamily: resolveActiveFamily(ui.model),
      });
    }, debounceMs);
    // SAFETY: Node.js Timer provides unref to prevent hanging process exit.
    (agentEndTimer as unknown as { unref?: () => void }).unref?.();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    // SAFETY: Pi's session_shutdown context implements UiContext when hasUI is true.
    const ui = ctx as unknown as UiContext;
    disposed = true;
    pendingRefresh = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (agentEndTimer) {
      clearTimeout(agentEndTimer);
      agentEndTimer = null;
    }
    if (ui.hasUI) {
      ui.ui.setStatus(STATUS_KEY, undefined);
      ui.ui.setWidget(WIDGET_KEY, undefined);
    }
  });

  const handler = async (args: string, ctx: UiContext): Promise<void> => {
    if (!ctx.hasUI) return;
    const action = args.trim().toLowerCase();

    switch (action) {
      case "refresh":
        await refresh(ctx, { bypassCache: true, bypassBackoff: true, wait: true });
        ctx.ui.notify(
          report
            ? `Quota refreshed (${report.providers.filter((provider) => provider.ok).length}/${report.providers.length} providers)`
            : `Quota refresh failed: ${lastError ?? "unknown error"}`,
          report ? "info" : "error",
        );
        return;
      case "line":
      case "widget":
        lineVisible = true;
        boxVisible = false;
        explicitBox = false;
        panelVisible = false;
        if (!report) await refresh(ctx, { wait: true });
        paintUi(ctx);
        ctx.ui.notify("Quota line pinned above the editor", "info");
        return;
      case "panel":
        panelVisible = true;
        lineVisible = false;
        boxVisible = false;
        explicitBox = false;
        if (!report) await refresh(ctx, { wait: true });
        paintUi(ctx);
        ctx.ui.notify("Quota panel shown above the editor", "info");
        return;
      case "box":
        lineVisible = true;
        boxVisible = true;
        explicitBox = true;
        panelVisible = false;
        if (!report) await refresh(ctx, { wait: true });
        paintUi(ctx);
        ctx.ui.notify("Quota box pinned above the editor", "info");
        return;
      case "hide":
      case "off":
        panelVisible = false;
        lineVisible = false;
        boxVisible = false;
        explicitBox = false;
        paintUi(ctx);
        ctx.ui.notify("Quota line hidden", "info");
        return;
      case "status":
        statusVisible = true;
        paintUi(ctx);
        ctx.ui.notify("Also showing quota in the footer (may be truncated when the bar is full)", "info");
        return;
      case "nostatus":
        statusVisible = false;
        paintUi(ctx);
        return;
      case "json":
        ctx.ui.notify(`${resolveCliPath() ?? "piquota"} --json   (cached at ~/.cache/pi-quota/usage.json)`, "info");
        return;
      default:
        break;
    }

    // Bare /quota: refresh, show the panel, and report the used percentages.
    panelVisible = true;
    lineVisible = false;
    boxVisible = false;
    await refresh(ctx, { bypassCache: true, bypassBackoff: true, wait: true });
    paintUi(ctx);
    if (!report) {
      ctx.ui.notify(`Quota unavailable: ${lastError ?? "unknown error"}`, "error");
      return;
    }
    const active = report.providers.filter((provider) => provider.notConfigured !== true);
    const summary = active
      .map((provider) => {
        const name = SHORT_NAME[provider.family] ?? provider.family;
        if (!provider.ok) return `${name}: ${errorCaption(provider.error)}`;
        const used = usedOf(headline(provider));
        return `${name}: ${used === null ? "n/a" : `${Math.round(used)}% used`}`;
      })
      .join(" · ");
    ctx.ui.notify(summary || "No active providers configured in Pi", "info");
  };

  pi.registerCommand("quota", {
    description: "Show read-only provider quota (used %, shortest window)",
    getArgumentCompletions: (prefix: string) => {
      const options = ["refresh", "line", "box", "panel", "hide", "status", "nostatus", "json"];
      const matches = options.filter((option) => option.startsWith(prefix));
      return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
    },
    handler,
  });

  pi.registerCommand("usage", {
    description: "Alias of /quota (read-only provider quota)",
    handler,
  });
}

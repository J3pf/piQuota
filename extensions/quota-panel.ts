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
 * Commands: /quota, /usage, /quota refresh | line | box | panel | hide | status |
 * nostatus | json.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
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
const DEFAULT_REFRESH_MS = 300_000;
const MIN_REFRESH_MS = 10_000;
const MAX_REFRESH_MS = 86_400_000;
const AGENT_END_DEBOUNCE_MS = 1_500;
const MIN_EVENT_DEBOUNCE_MS = 0;
const MAX_EVENT_DEBOUNCE_MS = 60_000;
const EXEC_TIMEOUT_MS = 30_000;

function parseBoundedMs(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (typeof raw !== "string" || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function resolveRefreshMs(env: Record<string, string | undefined> = process.env): number {
  return parseBoundedMs(env.PI_QUOTA_REFRESH_MS, DEFAULT_REFRESH_MS, MIN_REFRESH_MS, MAX_REFRESH_MS);
}

export function resolveEventDebounceMs(env: Record<string, string | undefined> = process.env): number {
  return parseBoundedMs(env.PI_QUOTA_EVENT_DEBOUNCE_MS, AGENT_END_DEBOUNCE_MS, MIN_EVENT_DEBOUNCE_MS, MAX_EVENT_DEBOUNCE_MS);
}

export function redactErrorText(value: unknown): string {
  let text = typeof value === "string" ? value : String(value ?? "");
  if (text.includes("@")) {
    text = text.replace(/(?<![\w.+-])[\w.+-]+@(?:[A-Za-z0-9_-]+\.)+[A-Za-z]{2,}/g, "<email>");
  }
  text = text.replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}\b/g, "<jwt>");
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, "$1<redacted>");
  text = text.replace(/\b(gh[pousr]_)[A-Za-z0-9_]+/g, "$1<redacted>");
  text = text.replace(/\b(github_pat_)[A-Za-z0-9_]+/g, "$1<redacted>");
  text = text.replace(/\b(GOCSPX-)[A-Za-z0-9_-]+/g, "$1<redacted>");
  text = text.replace(/\b(Fe26\.2\*)[A-Za-z0-9._~*-]+/g, "$1<redacted>");
  text = text.replace(/\b(ya29\.)[A-Za-z0-9._-]+/g, "$1<redacted>");
  text = text.replace(/\b(1\/\/)[A-Za-z0-9._/-]+/g, "$1<redacted>");
  text = text.replace(/\b(rt\.[\w.]{4})[A-Za-z0-9_-]+/g, "$1<redacted>");
  text = text.replace(/\b(st_)[A-Za-z0-9._-]{8,}/g, "$1<redacted>");
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1<redacted>");
  text = text.replace(/\b((?:__Host-console_session|auth)=)[^;\s]+/gi, "$1<redacted>");
  return text;
}

type WindowPace = {
  elapsedPercent: number;
  deltaPercent: number;
  status: "reserve" | "on-pace" | "deficit";
  runsOutInSec: number | null;
  lastsUntilReset: boolean;
  mode?: "workdays";
};

type ProviderIncident = {
  indicator: string;
  description: string;
};

type QuotaWindow = {
  id: string;
  label: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  resetsInSec: number | null;
  windowSeconds?: number | null;
  note: string | null;
  pace?: WindowPace | null;
  sparkline?: string | null;
  recentBurnPctPerHour?: number | null;
};

type ResetCredits = {
  available: number;
  nextExpiresAt: string | null;
  expirations: string[];
};

type ProviderSpend = {
  usedUsd?: number | null;
  limitUsd?: number | null;
  remainingUsd?: number | null;
  currency?: string;
  period?: string;
  [key: string]: unknown;
};

type ProviderExtraUsage = {
  isEnabled?: boolean;
  usedCredits?: number | null;
  monthlyLimit?: number | null;
  utilization?: number | null;
  currency?: string;
  [key: string]: unknown;
};

type ProviderBalance =
  | number
  | {
      remainingUsd?: number | null;
      totalUsd?: number | null;
      usedUsd?: number | null;
      currency?: string;
      [key: string]: unknown;
    };

type RecommendedProvider = {
  family: string;
  label: string;
  sourceKind: string | null;
  score: number;
  windowId: string | null;
  remainingPercent: number | null;
  resetsInSec: number | null;
  paceStatus: string | null;
  runsOutInSec: number | null;
  recentBurnPctPerHour: number | null;
  provenance: string | null;
  reason: string;
};

type QuotaProvider = {
  family: string;
  label: string;
  primaryWindowId?: string | null;
  account: string;
  plan: string | null;
  source?: string;
  windows: QuotaWindow[];
  error: string | null;
  note?: string | null;
  ok: boolean;
  notConfigured?: boolean;
  sourceKind?: "pi" | "claude-code" | "codex-cli" | "agy-cli";
  provenance?: "live-api" | "cli-usage" | "statusline" | "sticky-cache";
  staleAgeSec?: number | null;
  providerIncident?: ProviderIncident | null;
  resetCredits?: ResetCredits | null;
  spend?: ProviderSpend | null;
  extraUsage?: ProviderExtraUsage | null;
  balance?: ProviderBalance | null;
  updatedAt: string;
  expiresInMin: number | null;
};

type QuotaReport = {
  providers: QuotaProvider[];
  generatedAt: string;
  sources: string[];
  warnings: string[];
  byFamily: Record<string, QuotaProvider[]>;
  recommended?: {
    best: RecommendedProvider | null;
    ranked: RecommendedProvider[];
    summary: string;
  } | null;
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
  if (provider === "agy" || provider.includes("antigravity") || provider === "google") return "antigravity";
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
 * "can I keep working right now". Prefers the window the CLI already chose, and
 * skips auxiliary sub-limits whenever primary windows are available (matching
 * `selectPrimaryWindow()` in `src/model.js`).
 */
export function headline(provider: QuotaProvider): QuotaWindow | null {
  const chosen = provider.windows.find((window) => window.id === provider.primaryWindowId);
  if (chosen) return chosen;

  const scored = provider.windows.filter((window) => usedOf(window) !== null);
  if (scored.length === 0) return provider.windows[0] ?? null;
  const primaryPool = scored.filter((window) => !isAuxiliaryWindow(window));
  const candidates = primaryPool.length > 0 ? primaryPool : scored;
  return candidates.reduce((best, window) => {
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

function humanReset(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "reset unknown";
  if (seconds <= 0) return "resetting now";
  return `reset in ${humanDuration(seconds)}`;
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
    /token expired|token -\d+m|expires in -\d+|sign-in expired|API key expired|re-authenticate|expired or rejected|rejected by .*zen|rejected; run \/login|reconnect OpenCode in Pi/i.test(
      error,
    )
  ) {
    return "expired";
  }
  if (/HTTP 429|rate limit(?:ed)?|backing off|throttle/i.test(error)) {
    return "throttle";
  }
  if (
    /\bHTTP 40[13]\b|\bstatus 40[13]\b|\b40[13]\s+(?:unauthorized|forbidden)\b|unauthorized|forbidden|invalid_grant|revoked|token rejected|not signed in|not authenticated|not logged in|denied organization billing access|API key rejected|access token unusable/i.test(
      error,
    )
  ) {
    return "auth";
  }
  const transientRe =
    /HTTP 5\d\d|timed out|timeout|ECONNRESET|socket|network|fetch failed|ENOTFOUND|ETIMEDOUT|EPIPE|ECONNREFUSED|aborted|hang up/i;
  if (/access token refresh failed/i.test(error)) {
    return transientRe.test(error) ? "transient" : "auth";
  }
  if (
    /no [a-z-]+(?: [a-z-]+)? credential|has no (?:anthropic|openai-codex|antigravity|opencode-go|github-copilot|copilot|openrouter)?\s*(?:access |API )?(?:token|key)|Claude Code store has no access token|no Claude Code access token|access token is missing|no key stored|no (?:OpenCode session|"?__Host-console_session"?|"auth") cookie|no auth cookie:|no opencode\.ai session|Claude Code CLI has no readable credentials|requires the gh CLI|has no claudeAiOauth block|no "Claude Code-credentials" item|agy CLI was not found/i.test(
      error,
    )
  ) {
    return "missing";
  }
  if (transientRe.test(error)) {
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
export function renderLine(
  report: QuotaReport,
  theme: Theme,
  activeFamily: string | null = null,
  maxWidth?: number,
): string {
  // Only display providers that are configured in Pi.
  // A provider that is simply not configured does not belong in the editor line.
  const active = report.providers.filter((provider) => provider.notConfigured !== true);
  if (active.length === 0) {
    const empty = theme.fg("dim", "quota: no providers configured in Pi");
    return typeof maxWidth === "number" && maxWidth > 0 ? clipVisible(empty, maxWidth) : empty;
  }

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
    const stale = provider.provenance === "sticky-cache" ? theme.fg("warning", "~") : "";
    const tag = windowTag ? ` ${theme.fg("dim", `(${windowTag})`)}` : "";
    return `${name}${paint(band.color, band.glyph)} ${paint(band.color, `${Math.round(used)}%`)}${pace}${stale}${tag}`;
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
    if (!provider.ok) {
      return [renderToken(provider, "Agy", null, BRAND.antigravity)];
    }
    const { gemini, claudeGpt } = antigravityGroupWindows(provider);
    const groupTokens: string[] = [];
    if (gemini.window) {
      groupTokens.push(renderToken(provider, "Agy", gemini.window, BRAND.antigravity, gemini.windowTag));
    }
    if (claudeGpt.window) {
      groupTokens.push(renderToken(provider, "Agy C/G", claudeGpt.window, AGY_CG_COLOR, claudeGpt.windowTag));
    }
    if (groupTokens.length === 0) {
      const fallback = selectActiveWindow(provider);
      groupTokens.push(
        renderToken(
          provider,
          "Agy",
          fallback.window ?? headline(provider),
          BRAND.antigravity,
          fallback.window ? fallback.windowTag : null,
        ),
      );
    }
    return groupTokens;
  });
  const line = tokens.join("  ");
  return typeof maxWidth === "number" && maxWidth > 0 ? clipVisible(line, maxWidth) : line;
}

function visibleLength(text: string): number {
  return [...text.replace(/\u001b\[[0-9;]*m/g, "")].length;
}

/**
 * Clip themed text to a visible width without cutting an ANSI sequence or
 * Unicode surrogate pair in half. gentle-pi drops the entire rail when one
 * card line overflows its column, so a long error caption must shorten the
 * line instead of widening it.
 */
function clipVisible(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleLength(text) <= width) return text;
  if (width === 1) return "\u2026";
  const tokens = text.match(/\u001b\[[0-9;]*m|[\s\S]/gu) ?? [];
  let out = "";
  let used = 0;
  let hasAnsi = false;
  for (const token of tokens) {
    if (token.startsWith("\u001b")) {
      hasAnsi = true;
      out += token;
      continue;
    }
    if (used >= width - 1) break;
    out += token;
    used += 1;
  }
  return `${out}\u2026${hasAnsi ? "\u001b[0m" : ""}`;
}

const WEEKLY_ALERT_PERCENT = 60;

function isAuxiliaryWindow(window: QuotaWindow): boolean {
  return /^(?:weekly-(?:opus|sonnet|oauth)|code-review|extra-)/i.test(window.id);
}

function isFiveHour(window: QuotaWindow): boolean {
  if (isAuxiliaryWindow(window)) return false;
  return (
    window.id === "5h" ||
    /5h|session|hour/i.test(`${window.id} ${window.label}`) ||
    (typeof window.windowSeconds === "number" && window.windowSeconds <= 6 * 3600)
  );
}

function isWeekly(window: QuotaWindow): boolean {
  if (isAuxiliaryWindow(window)) return false;
  return (
    window.id === "weekly" ||
    /week|7d|7-day|seven/i.test(`${window.id} ${window.label}`) ||
    (typeof window.windowSeconds === "number" && window.windowSeconds >= 5 * 86_400 && window.windowSeconds <= 8 * 86_400)
  );
}

export function inferWindowSeconds(window: QuotaWindow | null): number | null {
  if (!window) return null;
  if (typeof window.windowSeconds === "number" && window.windowSeconds > 0) return window.windowSeconds;
  if (isFiveHour(window)) return 5 * 3600;
  if (isWeekly(window)) return 7 * 86_400;
  const text = `${window.id} ${window.label}`;
  if (window.id === "monthly" || /month|30d|30-day|thirty/i.test(text)) return 30 * 86_400;
  if (window.id === "daily" || /\bdaily\b|\b24h\b|\b1-?day\b/i.test(text)) return 86_400;
  return null;
}

function isStaleProvider(provider: QuotaProvider | undefined): boolean {
  return Boolean(
    provider &&
      (provider.provenance === "sticky-cache" || (provider.note && /last known values/i.test(provider.note))),
  );
}

export function isHotPace(window: QuotaWindow | null, usedPercent: number | null): boolean {
  if (!window || usedPercent === null || usedPercent < HOT_PACE_MIN_USED || usedPercent >= 100) return false;
  if (window.pace && typeof window.pace.deltaPercent === "number" && Number.isFinite(window.pace.deltaPercent)) {
    const resetsInSec = window.resetsInSec;
    if (typeof resetsInSec === "number" && resetsInSec <= 0) return false;
    return window.pace.deltaPercent >= HOT_PACE_DELTA && window.pace.elapsedPercent > 0;
  }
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
  fallbackToFirst = true,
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
  const fallback = fallbackToFirst ? (provider?.windows[0] ?? null) : null;
  return { provider, window: fiveHour ?? fallback, windowTag: null };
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
    gemini: selectActiveWindow(provider, isAgyGeminiFiveHour, isAgyGeminiWeekly, false),
    claudeGpt: selectActiveWindow(provider, isAgyClaudeGptFiveHour, isAgyClaudeGptWeekly, false),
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
  const providersFor = (family: string): QuotaProvider[] =>
    report.providers.filter((provider) => provider.family === family);
  const agyProviders = providersFor("antigravity");
  const hasBothAgySources =
    agyProviders.some((provider) => provider.sourceKind === "agy-cli") &&
    agyProviders.some((provider) => provider.sourceKind === "pi");

  const allRows: CompactQuotaRow[] = [];
  const pushRowsForProvider = (family: string, provider: QuotaProvider): void => {
    if (family === "claude") {
      allRows.push({ label: "Claude: ", color: BRAND.claude, ...selectActiveWindow(provider) });
      return;
    }
    if (family === "codex") {
      allRows.push({ label: "Codex:  ", color: BRAND.codex, ...selectActiveWindow(provider) });
      return;
    }
    if (family === "antigravity") {
      const isPiWithBoth = hasBothAgySources && provider.sourceKind === "pi";
      const primaryLabel = isPiWithBoth ? "Agy Pi: " : "Agy:    ";
      const claudeGptLabel = isPiWithBoth ? "Agy PiC:" : "Agy C/G:";
      const showingLastKnown = isStaleProvider(provider);
      if (!provider.ok && !showingLastKnown) {
        allRows.push({ label: primaryLabel, color: BRAND.antigravity, provider, window: null, windowTag: null });
        return;
      }
      const agy = antigravityGroupWindows(provider);
      if (agy.gemini.window) {
        allRows.push({ label: primaryLabel, color: BRAND.antigravity, ...agy.gemini });
      }
      if (agy.claudeGpt.window) {
        allRows.push({ label: claudeGptLabel, color: AGY_CG_COLOR, ...agy.claudeGpt });
      }
      if (!agy.gemini.window && !agy.claudeGpt.window) {
        allRows.push({ label: primaryLabel, color: BRAND.antigravity, ...selectActiveWindow(provider) });
      }
      return;
    }
    if (family === "opencode-go") {
      allRows.push({ label: "OP-Go:  ", color: BRAND["opencode-go"], ...selectActiveWindow(provider) });
      return;
    }
    if (family === "copilot") {
      allRows.push({ label: "Copilot:", color: BRAND.copilot, ...selectActiveWindow(provider) });
      return;
    }
    if (family === "openrouter") {
      allRows.push({ label: "OpenRtr:", color: BRAND.openrouter, ...selectActiveWindow(provider) });
      return;
    }
    if (family === "github-actions") {
      allRows.push({
        label: "GH Actions:",
        color: BRAND["github-actions"],
        provider,
        window:
          provider.windows.find((window) => window.id === "monthly") ??
          provider.windows.find((window) => window.id.startsWith("monthly")) ??
          provider.windows[0] ??
          null,
        windowTag: null,
      });
      return;
    }
    const label = `${(SHORT_NAME[family] ?? family).slice(0, 7)}:`.padEnd(8);
    allRows.push({ label, color: BRAND[family] ?? FALLBACK_BRAND_COLOR, ...selectActiveWindow(provider) });
  };

  const canonicalFamilies = ["claude", "codex", "antigravity", "opencode-go", "copilot", "openrouter", "github-actions"];
  const seenFamilies = new Set(canonicalFamilies);
  for (const family of canonicalFamilies) {
    for (const provider of providersFor(family)) {
      pushRowsForProvider(family, provider);
    }
  }
  for (const provider of report.providers) {
    if (!seenFamilies.has(provider.family)) {
      seenFamilies.add(provider.family);
      for (const extra of providersFor(provider.family)) {
        pushRowsForProvider(provider.family, extra);
      }
    }
  }

  const configuredRows = allRows.filter(({ provider }) => Boolean(provider && provider.notConfigured !== true));
  const emptyFallbackRows: CompactQuotaRow[] = [
    { label: "Claude: ", color: BRAND.claude, provider: undefined, window: null, windowTag: null },
    { label: "Codex:  ", color: BRAND.codex, provider: undefined, window: null, windowTag: null },
    { label: "Agy:    ", color: BRAND.antigravity, provider: undefined, window: null, windowTag: null },
    { label: "OP-Go:  ", color: BRAND["opencode-go"], provider: undefined, window: null, windowTag: null },
  ];
  return configuredRows.length > 0 ? configuredRows : allRows.length > 0 ? allRows : emptyFallbackRows;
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
  const showingLastKnownValues = isStaleProvider(provider);
  if (!provider || (!provider.ok && !showingLastKnownValues)) {
    const kind = provider ? errorKind(provider.error) : "missing";
    const glyph = provider ? errorGlyph(provider.error) : "·";
    const caption = provider ? errorCaption(provider.error) : "not configured";
    const tone =
      kind === "transient" || kind === "throttle"
        ? "warning"
        : kind === "expired" || kind === "auth"
          ? "error"
          : "dim";
    const message = `${glyph} ${caption}`;
    return { left: `${name} ${options.styleError ? theme.fg(tone, message) : message}`, right: "" };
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

/** Compact quota widget aligned to the right edge of the editor, clipped to `totalWidth`. */
export function renderBox(report: QuotaReport, theme: Theme, totalWidth?: number): string[] {
  const rows = buildCompactQuotaRows(report);
  const content = rows.map((row) =>
    formatCompactRow(row, theme, { styleError: true, showStaleIndicator: false, showResetWhenUnknown: true }),
  );
  const width = Math.max(1, totalWidth ?? (process.stdout.columns || 80));
  const rawInnerWidth = Math.max(
    25,
    ...content.map(({ left, right }) => visibleLength(left) + (right ? 2 + visibleLength(right) : 0)),
  );
  const innerWidth = width >= 5 ? Math.min(rawInnerWidth, width - 4) : 1;
  const header =
    innerWidth >= 6
      ? `╭─ Quota ${"─".repeat(innerWidth - 6)}╮`
      : clipVisible(`╭─ Quota ╮`, width);
  const box = [
    header,
    ...content.map(({ left, right }) => {
      const fitsRight = right !== "" && visibleLength(left) + 2 + visibleLength(right) <= innerWidth;
      const rightText = fitsRight ? right : "";
      const leftRoom = Math.max(1, innerWidth - (rightText ? visibleLength(rightText) + 1 : 0));
      const leftText = clipVisible(left, leftRoom);
      const padding = " ".repeat(Math.max(0, innerWidth - visibleLength(leftText) - visibleLength(rightText)));
      return clipVisible(`│ ${leftText}${padding}${rightText} │`, width);
    }),
    clipVisible(`╰${"─".repeat(innerWidth + 2)}╯`, width),
  ];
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
    if (
      provider.provenance === "sticky-cache" &&
      typeof provider.staleAgeSec === "number" &&
      Number.isFinite(provider.staleAgeSec)
    ) {
      meta.push(theme.fg("warning", `stale ${humanDuration(provider.staleAgeSec)}`));
    }
    if (
      provider.resetCredits &&
      typeof provider.resetCredits.available === "number" &&
      Number.isFinite(provider.resetCredits.available) &&
      provider.resetCredits.available > 0
    ) {
      const count = Math.floor(provider.resetCredits.available);
      if (count > 0) {
        meta.push(`${count} reset ${count === 1 ? "credit" : "credits"}`);
      }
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
      if (provider.providerIncident?.description) {
        const indicator =
          provider.providerIncident.indicator && provider.providerIncident.indicator !== "none"
            ? ` (${provider.providerIncident.indicator})`
            : "";
        lines.push(`  ${theme.fg("dim", `status${indicator}: ${provider.providerIncident.description}`)}`);
      }
      continue;
    }
    if (provider.note) lines.push(`  ${theme.fg("warning", `~ ${provider.note}`)}`);
    if (provider.providerIncident?.description) {
      const indicator =
        provider.providerIncident.indicator && provider.providerIncident.indicator !== "none"
          ? ` (${provider.providerIncident.indicator})`
          : "";
      lines.push(`  ${theme.fg("dim", `status${indicator}: ${provider.providerIncident.description}`)}`);
    }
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
      const sparkline =
        typeof window.sparkline === "string" && window.sparkline.length > 0
          ? ` ${theme.fg("dim", window.sparkline)}`
          : "";
      const reset = window.resetsInSec === null ? "" : theme.fg("dim", ` · ${humanReset(window.resetsInSec)}`);
      const paceEta =
        window.pace &&
        typeof window.pace.runsOutInSec === "number" &&
        window.pace.runsOutInSec > 0 &&
        window.pace.deltaPercent >= 10
          ? theme.fg("warning", ` · runs out in ${humanDuration(window.pace.runsOutInSec)}`)
          : "";
      lines.push(
        `  ${label}  ${paint(band.color, band.glyph)} ${paint(band.color, bar(used))} ` +
          `${paint(band.color, `${used.toFixed(used < 10 ? 1 : 0)}%`.padStart(5))} ` +
          `${theme.fg("dim", "used")}${sparkline}${reset}${paceEta}`,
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

const AGENT_END_TTL_SEC = 30;

type RefreshRequest = {
  ctx: UiContext;
  bypassCache: boolean;
  bypassBackoff: boolean;
  ttlSec: number | null;
  onlyFamily: string | null;
};

type RefreshOptions = {
  bypassCache?: boolean;
  bypassBackoff?: boolean;
  ttlSec?: number | null;
  onlyFamily?: string | null;
  wait?: boolean;
};

/**
 * Merge a queued refresh request with an incoming one, preserving the strictest
 * freshness guarantee (`bypassBackoff` > `bypassCache` > shortest `ttlSec`).
 */
export function mergeRefreshRequests(current: RefreshRequest | null, nextReq: RefreshRequest): RefreshRequest {
  if (!current) {
    return nextReq.bypassCache ? { ...nextReq, ttlSec: null } : nextReq;
  }
  const mergedFamily =
    current.onlyFamily && nextReq.onlyFamily && current.onlyFamily === nextReq.onlyFamily
      ? current.onlyFamily
      : null;
  const mergedBypassCache = current.bypassCache || nextReq.bypassCache;
  const mergedTtl = mergedBypassCache
    ? null
    : current.ttlSec !== null && nextReq.ttlSec !== null
      ? Math.min(current.ttlSec, nextReq.ttlSec)
      : (current.ttlSec ?? nextReq.ttlSec);
  return {
    ctx: nextReq.ctx,
    bypassCache: mergedBypassCache,
    bypassBackoff: current.bypassBackoff || nextReq.bypassBackoff,
    ttlSec: mergedTtl,
    onlyFamily: mergedFamily,
  };
}

/**
 * Map a refresh request's cache policy to CLI flags, ensuring `--force` takes
 * precedence over `--no-cache`, and `--no-cache` takes precedence over `--ttl`.
 */
export function refreshCacheArgs(req: Pick<RefreshRequest, "bypassBackoff" | "bypassCache" | "ttlSec">): string[] {
  if (req.bypassBackoff) return ["--force"];
  if (req.bypassCache) return ["--no-cache"];
  if (typeof req.ttlSec === "number" && req.ttlSec > 0) return ["--ttl", String(req.ttlSec)];
  return [];
}

export default function quotaPanelExtension(pi: ExtensionAPI): void {
  let report: QuotaReport | null = null;
  let reportVersion = 0;
  let sessionEpoch = 0;
  let latestCtx: UiContext | null = null;
  let activeRefresh: Promise<void> | null = null;
  let activeOnlyFamily: string | null = null;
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
  let widgetMode: "none" | "dynamic" | "panel" = "none";
  let mountedTui: any = null;
  let mountedInvalidateSidebar: (() => void) | null = null;

  function isAnySurfaceVisible(): boolean {
    return panelVisible || lineVisible || boxVisible || statusVisible;
  }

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
    let resolvedCli = cli;
    try {
      resolvedCli = realpathSync(cli);
    } catch {
      // Keep the original path if realpath fails.
    }
    const modulePath = join(dirname(resolvedCli), "..", "src", "gentle-pi", "rail-patch.js");
    if (!existsSync(modulePath)) return null;
    try {
      return await import(pathToFileURL(modulePath).href);
    } catch {
      return null;
    }
  }

  /** Inspect the gentle-pi rail slot without changing package files. */
  async function syncRailPatch(epoch: number): Promise<void> {
    const patcher = await loadRailPatcher();
    if (disposed || epoch !== sessionEpoch) return;
    if (!patcher) {
      railMode = false;
      return;
    }
    const layout = patcher.resolveGentlePiLayout();
    if (!layout.present) {
      railMode = false;
      return;
    }
    const inspection = patcher.inspectRailPatch({ layoutPath: layout.layoutPath });
    if (disposed || epoch !== sessionEpoch) return;
    railMode = inspection.state === "patched";
  }

  async function runCli(args: string[]): Promise<{ report: QuotaReport | null; error: string | null }> {
    const cli = resolveCliPath();
    if (!cli) {
      return { report: null, error: "piquota not installed: run install.sh from the pi-quota repo" };
    }
    try {
      const runner = /node(\.exe)?$/i.test(process.execPath) ? process.execPath : "node";
      const result = await pi.exec(runner, [cli, ...args], { timeout: EXEC_TIMEOUT_MS });
      if (!result.stdout || result.stdout.trim() === "") {
        const stderrText = result.stderr?.trim();
        return { report: null, error: stderrText ? redactErrorText(stderrText) : "piquota produced no output" };
      }
      const parsed = JSON.parse(result.stdout) as QuotaReport;
      if (!parsed || !Array.isArray(parsed.providers)) {
        return { report: null, error: "piquota output was not a quota report" };
      }
      return { report: parsed, error: null };
    } catch (error) {
      return { report: null, error: redactErrorText((error as { message?: string })?.message ?? String(error)) };
    }
  }

  function paintUi(ctx: UiContext): void {
    if (disposed) return;
    latestCtx = ctx;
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
      widgetMode = "panel";
      mountedTui = null;
      mountedInvalidateSidebar = null;
      ctx.ui.setWidget(WIDGET_KEY, renderPanel(report, theme), { placement: "aboveEditor" });
      return;
    }

    if (!boxVisible && !lineVisible && !(panelVisible && !report && lastError)) {
      if (widgetMode !== "none") {
        widgetMode = "none";
        mountedTui = null;
        mountedInvalidateSidebar = null;
        ctx.ui.setWidget(WIDGET_KEY, undefined);
      }
      return;
    }

    // Keep one persistent widget factory per session instead of tearing down and
    // remounting on every refresh. Updates advance `reportVersion` and nudge the
    // mounted TUI / sidebar cache directly.
    if (widgetMode === "dynamic") {
      mountedInvalidateSidebar?.();
      mountedTui?.requestRender?.();
      return;
    }

    widgetMode = "dynamic";
    ctx.ui.setWidget(
      WIDGET_KEY,
      (tui: any, widgetTheme: Theme) => {
        const rawState = tui?.terminal?.[SIDEBAR_STATE_KEY];
        const activeTheme = widgetTheme || theme;
        const digest = () => `v${reportVersion}:${lastError ? "err" : report ? "ok" : "loading"}`;
        let nativeQuotaRendered = false;
        const nativeQuotaLengths = new Map<number, number>();
        const quotaRanges = new Map<number, { footerHeight: number; start: number; count: number }>();

        let cachedCardKey = "";
        let cachedCardLines: string[] = [];
        const renderMemoizedCard = (w: number): string[] => {
          const key = `${reportVersion}|${w}|${colorEnabled() ? 1 : 0}`;
          if (key === cachedCardKey) return cachedCardLines;
          cachedCardLines = renderSidebarCard(report, activeTheme, w, lastError);
          cachedCardKey = key;
          return cachedCardLines;
        };

        const rail = {
          digest,
          render: (w: number) => {
            nativeQuotaRendered = true;
            const lines = renderMemoizedCard(w);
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
          invalidate() {
            cachedCardKey = "";
          },
        };

        let registeredState: any = null;
        const invalidateSidebarCache = () => {
          const cache = tui?.terminal?.[SIDEBAR_CACHE_KEY];
          if (cache && typeof cache.revision === "number") {
            cache.revision++;
          }
        };

        mountedTui = tui;
        mountedInvalidateSidebar = invalidateSidebarCache;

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
            if (currentFooter && (currentFooter as any).__piQuotaOwner !== rail) {
              let originalFooter = currentFooter;
              while (originalFooter && (originalFooter as any).__piQuotaOriginal) {
                originalFooter = (originalFooter as any).__piQuotaOriginal;
              }
              const chainedFooter = {
                ...originalFooter,
                __piQuotaChained: true,
                __piQuotaOwner: rail,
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
                  const ql = renderMemoizedCard(w);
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
                  cachedCardKey = "";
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

        let cachedRenderKey = "";
        let cachedRenderLines: string[] = [];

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

            const currentActiveFamily = resolveActiveFamily((latestCtx ?? ctx).model);
            let surfaceMode: "loading" | "line" | "box" | "none";
            if (!report) {
              surfaceMode = "loading";
            } else if ((liveState !== undefined || w < NARROW_WIDTH_SIDEBAR) && !explicitBox) {
              surfaceMode = "line";
            } else if (boxVisible) {
              surfaceMode = "box";
            } else if (lineVisible) {
              surfaceMode = "line";
            } else {
              surfaceMode = "none";
            }

            const renderKey = `${reportVersion}|${currentActiveFamily ?? ""}|${w}|${surfaceMode}|${colorEnabled() ? 1 : 0}`;
            if (renderKey === cachedRenderKey) {
              return cachedRenderLines;
            }

            let lines: string[];
            if (surfaceMode === "loading") {
              const text = lastError
                ? activeTheme.fg("error", `quota unavailable: ${lastError}`)
                : activeTheme.fg("dim", "quota …");
              lines = [clipVisible(text, w)];
            } else if (surfaceMode === "line" && report) {
              lines = [renderLine(report, activeTheme, currentActiveFamily, w)];
            } else if (surfaceMode === "box" && report) {
              lines = renderBox(report, activeTheme, w);
            } else {
              lines = [];
            }

            cachedRenderKey = renderKey;
            cachedRenderLines = lines;
            return lines;
          },
          dispose: () => {
            const targetState = tui?.terminal?.[SIDEBAR_STATE_KEY] ?? registeredState ?? rawState;
            if (targetState?.parts?.get(RAIL_KEY) === rail) targetState.parts.delete(RAIL_KEY);
            const currentFooter = targetState?.parts?.get("footer");
            if (
              currentFooter?.__piQuotaChained &&
              currentFooter.__piQuotaOriginal &&
              (!currentFooter.__piQuotaOwner || currentFooter.__piQuotaOwner === rail)
            ) {
              targetState.parts.set("footer", currentFooter.__piQuotaOriginal);
            }
            if (mountedTui === tui) {
              mountedTui = null;
              mountedInvalidateSidebar = null;
            }
            invalidateSidebarCache();
          },
        };
      },
      { placement: "aboveEditor" },
    );
  }

  function isOmarchySyncDisabled(): boolean {
    const raw = process.env.PI_QUOTA_OMARCHY_SYNC;
    return typeof raw === "string" && /^(0|false|no|off)$/i.test(raw.trim());
  }

  function isOmarchyPresent(): boolean {
    if (isOmarchySyncDisabled()) return false;
    if (process.env.PI_QUOTA_OMARCHY_DIR) return true;
    if (cachedOmarchyPresent !== undefined) return cachedOmarchyPresent;
    const home = homedir();
    const stateBase = process.env.XDG_STATE_HOME || join(home, ".local", "state");
    cachedOmarchyPresent = existsSync(join(stateBase, "omarchy")) || existsSync(join(home, ".config", "omarchy"));
    return cachedOmarchyPresent;
  }

  function queuePendingRefresh(nextReq: RefreshRequest): void {
    pendingRefresh = mergeRefreshRequests(pendingRefresh, nextReq);
  }

  async function executeRefresh(req: RefreshRequest, epoch: number): Promise<void> {
    const { ctx, onlyFamily } = req;
    const cacheArgs = refreshCacheArgs(req);
    const baseArgs = onlyFamily && report ? ["--json", onlyFamily, ...cacheArgs] : ["--json", ...cacheArgs];
    const cliArgs = isOmarchyPresent() ? [...baseArgs, "--sync-omarchy"] : baseArgs;
    const outcome = await runCli(cliArgs);
    if (disposed || epoch !== sessionEpoch) return;
    lastError = outcome.error;
    const next = outcome.report;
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
        }
        // When an `onlyFamily` refresh returns 0 matching providers, preserve
        // the existing multi-provider report rather than wiping it out.
      } else {
        report = next;
      }
    }
    reportVersion += 1;
    paintUi(latestCtx ?? ctx);
  }

  async function refresh(ctx: UiContext, options: RefreshOptions = {}): Promise<void> {
    const epoch = sessionEpoch;
    latestCtx = ctx;
    const req: RefreshRequest = {
      ctx,
      bypassCache: Boolean(options.bypassCache),
      bypassBackoff: Boolean(options.bypassBackoff),
      ttlSec: options.ttlSec ?? null,
      onlyFamily: options.onlyFamily ?? null,
    };
    if (activeRefresh) {
      const needsCoverage =
        activeOnlyFamily !== null && (req.onlyFamily === null || req.onlyFamily !== activeOnlyFamily);
      if (req.bypassBackoff || req.bypassCache || req.ttlSec !== null || needsCoverage) {
        queuePendingRefresh(req);
        while (activeRefresh && !disposed && epoch === sessionEpoch) {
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
        while (current && !disposed && epoch === sessionEpoch) {
          activeOnlyFamily = current.onlyFamily && report ? current.onlyFamily : null;
          await executeRefresh(current, epoch);
          if (disposed || epoch !== sessionEpoch) break;
          current = pendingRefresh;
          pendingRefresh = null;
        }
      } finally {
        if (activeRefresh === loop) {
          activeRefresh = null;
          activeOnlyFamily = null;
        }
      }
    })();
    activeRefresh = loop;
    await loop;
  }

  pi.on("session_start", async (_event, ctx) => {
    // SAFETY: Pi's session context implements UiContext when hasUI is true.
    const ui = ctx as unknown as UiContext;
    if (!ui.hasUI) return;
    const epoch = ++sessionEpoch;
    disposed = false;
    latestCtx = ui;
    activeRefresh = null;
    activeOnlyFamily = null;
    pendingRefresh = null;
    widgetMode = "none";
    mountedTui = null;
    mountedInvalidateSidebar = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (agentEndTimer) {
      clearTimeout(agentEndTimer);
      agentEndTimer = null;
    }
    // Resolve the native rail mode before the first paint.
    await syncRailPatch(epoch);
    if (disposed || epoch !== sessionEpoch) return;
    paintUi(latestCtx ?? ui);
    if (isAnySurfaceVisible()) {
      void refresh(latestCtx ?? ui);
    }
    if (disposed || epoch !== sessionEpoch) return;
    timer = setInterval(() => {
      const currentCtx = latestCtx ?? ui;
      if (!currentCtx.hasUI || disposed || epoch !== sessionEpoch) return;
      if (!isAnySurfaceVisible()) return;
      void refresh(currentCtx);
    }, resolveRefreshMs(process.env));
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
    latestCtx = ui;
    if (!isAnySurfaceVisible()) return;
    if (agentEndTimer) clearTimeout(agentEndTimer);
    const epoch = sessionEpoch;
    const debounceMs = resolveEventDebounceMs(process.env);
    agentEndTimer = setTimeout(() => {
      agentEndTimer = null;
      const currentCtx = latestCtx ?? ui;
      if (!currentCtx.hasUI || disposed || epoch !== sessionEpoch) return;
      if (!isAnySurfaceVisible()) return;
      // Automatic post-turn refresh uses a short TTL (--ttl 30) so `withCache()`
      // refreshes and populates usage.json while preserving 429 backoff cooldowns
      // (--force is reserved for manual refreshes).
      void refresh(currentCtx, {
        ttlSec: AGENT_END_TTL_SEC,
        bypassBackoff: false,
        onlyFamily: resolveActiveFamily(currentCtx.model),
      });
    }, debounceMs);
    // SAFETY: Node.js Timer provides unref to prevent hanging process exit.
    (agentEndTimer as unknown as { unref?: () => void }).unref?.();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    // SAFETY: Pi's session_shutdown context implements UiContext when hasUI is true.
    const ui = ctx as unknown as UiContext;
    sessionEpoch += 1;
    disposed = true;
    latestCtx = null;
    activeRefresh = null;
    activeOnlyFamily = null;
    pendingRefresh = null;
    widgetMode = "none";
    mountedTui = null;
    mountedInvalidateSidebar = null;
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
    latestCtx = ctx;
    const action = args.trim().toLowerCase();

    switch (action) {
      case "refresh":
        await refresh(ctx, { bypassCache: true, bypassBackoff: true, wait: true });
        if (lastError) {
          ctx.ui.notify(
            report
              ? `Quota refresh failed (showing cached data): ${lastError}`
              : `Quota refresh failed: ${lastError}`,
            "error",
          );
        } else if (report) {
          ctx.ui.notify(
            `Quota refreshed (${report.providers.filter((provider) => provider.ok).length}/${report.providers.length} providers)`,
            "info",
          );
        } else {
          ctx.ui.notify("Quota refresh failed: unknown error", "error");
        }
        return;
      case "line":
      case "widget": {
        const wasHidden = !isAnySurfaceVisible();
        lineVisible = true;
        boxVisible = false;
        explicitBox = false;
        panelVisible = false;
        if (!report) await refresh(ctx, { wait: true });
        else if (wasHidden) void refresh(ctx);
        paintUi(ctx);
        ctx.ui.notify("Quota line pinned above the editor", "info");
        return;
      }
      case "panel": {
        const wasHidden = !isAnySurfaceVisible();
        panelVisible = true;
        lineVisible = false;
        boxVisible = false;
        explicitBox = false;
        if (!report) await refresh(ctx, { wait: true });
        else if (wasHidden) void refresh(ctx);
        paintUi(ctx);
        ctx.ui.notify("Quota panel shown above the editor", "info");
        return;
      }
      case "box": {
        const wasHidden = !isAnySurfaceVisible();
        lineVisible = true;
        boxVisible = true;
        explicitBox = true;
        panelVisible = false;
        if (!report) await refresh(ctx, { wait: true });
        else if (wasHidden) void refresh(ctx);
        paintUi(ctx);
        ctx.ui.notify("Quota box pinned above the editor", "info");
        return;
      }
      case "hide":
      case "off":
        panelVisible = false;
        lineVisible = false;
        boxVisible = false;
        explicitBox = false;
        paintUi(ctx);
        ctx.ui.notify("Quota line hidden", "info");
        return;
      case "status": {
        const wasHidden = !isAnySurfaceVisible();
        statusVisible = true;
        if (!report) await refresh(ctx, { wait: true });
        else if (wasHidden) void refresh(ctx);
        paintUi(ctx);
        ctx.ui.notify("Also showing quota in the footer (may be truncated when the bar is full)", "info");
        return;
      }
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
    if (lastError) {
      ctx.ui.notify(`Quota refresh failed (showing cached data): ${lastError}`, "error");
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

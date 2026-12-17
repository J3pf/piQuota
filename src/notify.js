/**
 * Opt-in desktop threshold & reset recovery notifications (`--notify`).
 *
 * Persists per-window hysteresis state atomically under
 * `${XDG_STATE_HOME:-~/.local/state}/pi-quota/notify-state.json` so each
 * threshold crossing fires once per window cycle and a single recovery notice
 * fires when a previously-alerted window resets.
 *
 * Dispatches via `runCommandAsync` (`notify-send` on Linux; `osascript` argv
 * passing on macOS with zero script interpolation). Never throws on missing
 * notification daemons or unwritable state directories.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { runCommandAsync } from "./exec.js";
import { resolveStateDir, writeFileAtomically } from "./fs-utils.js";
import { redact } from "./http.js";
import { buildGroupAccountSuffixes, humanDuration, selectPrimaryWindow } from "./model.js";

/** Default percentage thresholds that trigger desktop alerts. */
export const DEFAULT_NOTIFY_THRESHOLDS = Object.freeze([80, 95, 100]);

const STATE_VERSION = 1;
const RESET_SHIFT_MS = 60_000;
const RECOVERY_USED_MAX = 10;
const NOTIFY_TIMEOUT_MS = 5_000;
const STALE_WINDOW_MS = 30 * 86_400_000;

/**
 * Resolve the path to `notify-state.json`.
 *
 * Honors `options.statePath`, then explicit `options.env.XDG_STATE_HOME`, then
 * `options.home`, then ambient `XDG_STATE_HOME`, then `env.HOME` / `homedir()`.
 *
 * @param {{
 *   statePath?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {string}
 */
export function resolveNotifyStatePath(options = {}) {
  if (typeof options.statePath === "string" && options.statePath.trim() !== "") {
    return options.statePath.trim();
  }
  return join(resolveStateDir(options), "notify-state.json");
}

/**
 * Parse sorted ascending percentage thresholds (`1..100`) from `options.thresholds`
 * or `env.PI_QUOTA_NOTIFY_THRESHOLDS`, defaulting to `[80, 95, 100]`.
 *
 * @param {{
 *   thresholds?: number[] | string,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {number[]}
 */
export function parseThresholds(options = {}) {
  const env = options.env ?? process.env;
  const raw = options.thresholds !== undefined ? options.thresholds : env.PI_QUOTA_NOTIFY_THRESHOLDS;
  if (raw === undefined || raw === null) {
    return [...DEFAULT_NOTIFY_THRESHOLDS];
  }
  const tokens = Array.isArray(raw) ? raw : String(raw).split(",");
  /** @type {Set<number>} */
  const parsed = new Set();
  for (const token of tokens) {
    const trimmed = typeof token === "string" ? token.trim() : token;
    if (trimmed === "" || trimmed === null || trimmed === undefined) continue;
    const value = Number(trimmed);
    if (Number.isFinite(value) && value >= 1 && value <= 100) {
      parsed.add(value);
    }
  }
  if (parsed.size === 0) {
    return [...DEFAULT_NOTIFY_THRESHOLDS];
  }
  return [...parsed].sort((a, b) => a - b);
}

/**
 * @typedef {Object} WindowNotifyState
 * @property {number} lastThreshold
 * @property {string | null} resetsAt
 * @property {number} updatedAt
 */

/**
 * @typedef {Object} NotifyStateFile
 * @property {number} version
 * @property {Record<string, WindowNotifyState>} windows
 */

/**
 * @param {string} statePath
 * @returns {NotifyStateFile}
 */
function readNotifyState(statePath) {
  try {
    const raw = readFileSync(statePath, { encoding: "utf-8", flag: "r" });
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { version: STATE_VERSION, windows: {} };
    }
    const rawWindows = parsed.windows && typeof parsed.windows === "object" && !Array.isArray(parsed.windows)
      ? parsed.windows
      : {};
    /** @type {Record<string, WindowNotifyState>} */
    const windows = {};
    for (const [key, entry] of Object.entries(rawWindows)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const lastThreshold =
        typeof entry.lastThreshold === "number" && Number.isFinite(entry.lastThreshold) && entry.lastThreshold >= 0
          ? entry.lastThreshold
          : 0;
      const resetsAt = typeof entry.resetsAt === "string" && entry.resetsAt.trim() !== "" ? entry.resetsAt : null;
      const updatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
      windows[key] = { lastThreshold, resetsAt, updatedAt };
    }
    return { version: STATE_VERSION, windows };
  } catch {
    return { version: STATE_VERSION, windows: {} };
  }
}

/**
 * Pick the headline window (or first window with a finite `usedPercent`) for a
 * healthy provider.
 *
 * @param {import("./model.js").QuotaResult} provider
 * @returns {import("./model.js").QuotaWindow | null}
 */
function pickNotifyWindow(provider) {
  const windows = Array.isArray(provider?.windows) ? provider.windows : [];
  if (windows.length === 0) return null;
  const byId = provider.primaryWindowId
    ? windows.find((win) => win?.id === provider.primaryWindowId) ?? null
    : null;
  const candidate = byId ?? selectPrimaryWindow(windows);
  if (candidate && typeof candidate.usedPercent === "number" && Number.isFinite(candidate.usedPercent)) {
    return candidate;
  }
  return windows.find((win) => typeof win?.usedPercent === "number" && Number.isFinite(win.usedPercent)) ?? null;
}

/**
 * Signed difference in milliseconds between two ISO reset timestamps, or 0 if
 * either timestamp is absent or unparseable.
 *
 * @param {string | null | undefined} prevIso
 * @param {string | null | undefined} nextIso
 * @returns {number}
 */
function resetsAtShiftMs(prevIso, nextIso) {
  if (!prevIso || !nextIso) return 0;
  const prevMs = Date.parse(prevIso);
  const nextMs = Date.parse(nextIso);
  if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs)) return 0;
  return nextMs - prevMs;
}

/**
 * @param {import("./model.js").QuotaResult} provider
 * @returns {string}
 */
function providerDisplayName(provider) {
  const raw = String(provider.label || provider.family || "Provider").replace(/\s*\(Pi\)\s*$/i, "").trim();
  return redact(raw || provider.family || "Provider");
}

/**
 * @typedef {Object} NotifyEvent
 * @property {"threshold" | "reset"} type
 * @property {string} key
 * @property {string} family
 * @property {string} windowId
 * @property {number} threshold
 * @property {number} usedPercent
 * @property {"normal" | "critical"} urgency
 * @property {string} title
 * @property {string} body
 */

/**
 * Dispatch a desktop notification via the OS native notifier (`notify-send` on
 * Linux, `osascript` argv-passing on macOS). Never throws.
 *
 * @param {NotifyEvent} event
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   runCommand?: typeof runCommandAsync,
 *   dispatch?: (event: NotifyEvent) => Promise<void> | void,
 * }} [options]
 * @returns {Promise<boolean>}
 */
export async function dispatchDesktopNotification(event, options = {}) {
  try {
    if (typeof options.dispatch === "function") {
      await options.dispatch(event);
      return true;
    }
    const platform = options.platform ?? process.platform;
    const runner = options.runCommand ?? runCommandAsync;
    const env = options.env ?? process.env;

    if (platform === "linux") {
      const result = await runner(
        "notify-send",
        ["-a", "piQuota", "-u", event.urgency, "--", event.title, event.body],
        { timeoutMs: NOTIFY_TIMEOUT_MS, env },
      );
      return result.status === 0 && !result.error;
    }

    if (platform === "darwin") {
      const result = await runner(
        "osascript",
        [
          "-e",
          "on run argv",
          "-e",
          "display notification (item 1 of argv) with title (item 2 of argv)",
          "-e",
          "end run",
          "--",
          event.body,
          event.title,
        ],
        { timeoutMs: NOTIFY_TIMEOUT_MS, env },
      );
      return result.status === 0 && !result.error;
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Evaluate a quota report for threshold crossings and reset recoveries,
 * persisting hysteresis state atomically before dispatching async desktop
 * notifications so concurrent callers never emit duplicate alerts. Never throws.
 *
 * @param {{ providers?: import("./model.js").QuotaResult[] } | null | undefined} report
 * @param {{
 *   statePath?: string,
 *   home?: string,
 *   env?: Record<string, string | undefined>,
 *   thresholds?: number[] | string,
 *   now?: number,
 *   platform?: string,
 *   runCommand?: typeof runCommandAsync,
 *   dispatch?: (event: NotifyEvent) => Promise<void> | void,
 * }} [options]
 * @returns {Promise<{ events: NotifyEvent[], statePath: string, stateChanged: boolean }>}
 */
export async function notifyReport(report, options = {}) {
  const now = options.now ?? Date.now();
  const statePath = resolveNotifyStatePath(options);
  const thresholds = parseThresholds(options);
  const providers = Array.isArray(report?.providers) ? report.providers : [];
  const state = readNotifyState(statePath);

  /** @type {NotifyEvent[]} */
  const events = [];
  let stateChanged = false;

  // Prune stale window entries older than 30 days so notify-state.json stays bounded.
  for (const [winKey, entry] of Object.entries(state.windows)) {
    if (now - entry.updatedAt > STALE_WINDOW_MS) {
      delete state.windows[winKey];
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
    const window = pickNotifyWindow(provider);
    if (!window || typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent)) continue;

    const used = Math.min(100, Math.max(0, window.usedPercent));
    const safeFamily = redact(String(provider.family || "unknown")).trim();
    const safeSourceKind = redact(String(provider.sourceKind ?? "pi")).trim();
    const safeWindowId = redact(String(window.id || "window")).trim();
    const groupKey = `${safeFamily}:${safeSourceKind}`;
    const suffix = groupSuffixes.get(providerIndex);
    const key = suffix ? `${groupKey}:${safeWindowId}:${suffix}` : `${groupKey}:${safeWindowId}`;
    const prev = state.windows[key] ?? { lastThreshold: 0, resetsAt: null, updatedAt: 0 };
    const nextResetsAt = typeof window.resetsAt === "string" && window.resetsAt.trim() !== "" ? window.resetsAt : null;

    let crossed = 0;
    for (const threshold of thresholds) {
      if (threshold <= used) crossed = threshold;
    }

    const shiftMs = resetsAtShiftMs(prev.resetsAt, nextResetsAt);
    const resetsAdvanced = shiftMs > RESET_SHIFT_MS;

    const name = providerDisplayName(provider);
    const windowLabel = redact(window.label || window.id || "window");
    const resetSuffix =
      typeof window.resetsInSec === "number" && Number.isFinite(window.resetsInSec)
        ? window.resetsInSec <= 0
          ? " · resetting now"
          : ` · resets in ${humanDuration(window.resetsInSec)}`
        : "";

    if (crossed > 0 && (crossed > prev.lastThreshold || resetsAdvanced)) {
      /** @type {NotifyEvent} */
      const event = {
        type: "threshold",
        key,
        family: provider.family,
        windowId: window.id,
        threshold: crossed,
        usedPercent: used,
        urgency: crossed >= 95 ? "critical" : "normal",
        title: redact(`${name} quota at ${Math.round(used)}%`),
        body: redact(`${windowLabel} crossed ${crossed}% threshold${resetSuffix}`),
      };
      events.push(event);
      state.windows[key] = {
        lastThreshold: crossed,
        resetsAt: nextResetsAt,
        updatedAt: now,
      };
      stateChanged = true;
    } else if (
      prev.lastThreshold > 0 &&
      crossed === 0 &&
      (used <= RECOVERY_USED_MAX || (resetsAdvanced && used < prev.lastThreshold))
    ) {
      /** @type {NotifyEvent} */
      const event = {
        type: "reset",
        key,
        family: provider.family,
        windowId: window.id,
        threshold: 0,
        usedPercent: used,
        urgency: "normal",
        title: redact(`${name} quota reset`),
        body: redact(`${windowLabel} recovered to ${Math.round(used)}% used${resetSuffix}`),
      };
      events.push(event);
      state.windows[key] = {
        lastThreshold: 0,
        resetsAt: nextResetsAt,
        updatedAt: now,
      };
      stateChanged = true;
    }
  }

  if (stateChanged) {
    try {
      writeFileAtomically(statePath, `${JSON.stringify(state, null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      });
    } catch {
      // Best-effort state persistence; never crash CLI on unwritable state dir.
    }
  }

  if (events.length > 0) {
    await Promise.all(events.map((event) => dispatchDesktopNotification(event, options)));
  }

  return { events, statePath, stateChanged };
}

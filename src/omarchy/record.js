/**
 * Map piQuota's normalized report onto Omarchy's agent usage records.
 *
 * Omarchy's "Agents" bar panel draws whatever `*.json` record it finds in its
 * usage directory. This module is pure: it turns a `PiQuotaReport` into the
 * minimal valid record per provider and never touches the disk, the network or
 * credentials. Only plan names, window labels, percentages and reset times can
 * reach a record; accounts and e-mail addresses are never copied, and every free
 * text field goes through `redact()` first.
 *
 * Record contract (see Omarchy's plugins/agents/Main.qml):
 *   id, name, ready, updatedAt, schemaVersion, tierLabel, usageStatusText,
 *   authHelpText and `limits[{label, title, percent, resetsAt}]`. The local
 *   token statistics are optional and are deliberately left out; the panel
 *   treats their absence as "no local stats".
 *
 * `percent` is a FRACTION in 0..1 (the panel multiplies it by 100), so 40.3% used
 * is written as 0.403.
 */

import { redact } from "../http.js";
import { finiteNumber } from "../model.js";
import { errorKind } from "../providers/error-kind.js";

export const RECORD_PREFIX = "pi-";
export const SCHEMA_VERSION = 1;

/**
 * Pi's own provider name per family, for the "sign in again" hint.
 */
const LOGIN_HINT = {
  claude: "Run `claude` once, or `/login anthropic` in Pi, to restore usage.",
  codex: "Run `/login openai-codex` in Pi (or `codex` CLI) to restore usage.",
  antigravity: "Run `/login antigravity` in Pi to restore usage.",
  "opencode-go": "Reconnect OpenCode in Pi (`/login opencode-go`) or run `piquota auth opencode`.",
  copilot: "Run `/login github-copilot` in Pi to restore usage.",
  openrouter: "Update your OpenRouter API key in Pi (`/login openrouter`).",
};

const HELP_MAX = 200;

/**
 * The panel hides a provider that has no limits and no local stats. An error
 * record has neither, so it carries one placeholder window with a negative
 * percent: the panel's own filter (`percent >= 0`) never draws it, but its
 * presence keeps the provider's tab, and the status card, on screen.
 */
const PLACEHOLDER_LIMIT = Object.freeze({ label: "Unavailable", title: "Unavailable", percent: -1, resetsAt: "" });

/**
 * @param {string} family
 * @returns {string}
 */
export function recordId(family) {
  return `${RECORD_PREFIX}${family}`;
}

/**
 * @param {string | null | undefined} id
 * @returns {boolean}
 */
export function isPiRecordId(id) {
  return typeof id === "string" && /^pi-[a-z0-9][a-z0-9-]*$/.test(id);
}

/**
 * @param {import("../model.js").QuotaWindow} window
 * @param {import("../model.js").QuotaResult} [provider]
 * @returns {string}
 */
function windowTitle(window, provider) {
  if (provider?.family === "github-actions") {
    const match = typeof window.note === "string"
      ? window.note.match(/(\d+(?:\.\d+)?)\s+of\s+(\d+(?:\.\d+)?)\s+min/i)
      : null;
    const minutesLabel = match ? `${match[1]} / ${match[2]} min` : null;

    let org = "";
    if (window.label && window.label !== "Monthly window" && window.label !== "monthly") {
      org = window.label.replace(/\s+(?:monthly.*|\(monthly.*\))$/i, "").trim();
    }
    if (!org && provider.account) {
      org = provider.account;
    }

    if (minutesLabel) {
      return org ? `${org} (${minutesLabel})` : `Monthly (${minutesLabel})`;
    }
    if (org && org !== "GitHub Actions") {
      return org;
    }
    return "Monthly";
  }

  if (provider?.family === "openrouter") {
    if (window.label) return window.label;
    switch (window.id) {
      case "limit":
        return "Key limit";
      case "credits":
        return "Credits";
      case "spend":
        return "Spend";
      default:
        return "Credits";
    }
  }

  switch (window.id) {
    case "5h":
      return "Session";
    case "weekly":
      return "Weekly";
    case "monthly":
      return "Monthly";
    default:
      return window.label || window.id || "Limit";
  }
}

/**
 * @param {import("../model.js").QuotaWindow[]} windows
 * @param {import("../model.js").QuotaResult} [provider]
 * @returns {Array<{ label: string, title: string, percent: number, resetsAt: string }>}
 */
function mapLimits(windows, provider) {
  const limits = [];
  for (const window of windows ?? []) {
    let percent;
    if (typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)) {
      percent = Math.min(1, Math.max(0, window.usedPercent / 100));
    } else if (provider?.family === "openrouter" && provider.ok === true && window.usedPercent === null) {
      // Healthy OpenRouter accounts emit null percentages for $0 funded credits
      // (depleted -> 100% used) and uncapped pay-as-you-go spend (0% capped usage).
      percent = window.id === "credits" ? 1 : 0;
    } else {
      // A window without a percentage would otherwise read as "0% used".
      continue;
    }
    limits.push({
      label: redact(window.label || window.id || "Limit"),
      title: redact(windowTitle(window, provider)),
      percent,
      resetsAt: typeof window.resetsAt === "string" ? window.resetsAt : "",
    });
  }
  return limits;
}

/**
 * @param {string} family
 * @param {string | null | undefined} error
 * @param {string | null | undefined} [sourceKind] Which store answered, so the hint names it.
 * @returns {{ usageStatusText: string, authHelpText: string }}
 */
export function describeError(family, error, sourceKind) {
  const kind = errorKind(error);
  const login =
    sourceKind === "agy-cli"
      ? "Run `agy` once in a terminal to sign in again."
      : LOGIN_HINT[family] ?? "Sign in again to restore usage.";
  switch (kind) {
    case "expired":
      return { usageStatusText: "Sign-in expired", authHelpText: login };
    case "auth":
      return { usageStatusText: "Credential rejected", authHelpText: login };
    case "throttle":
      return { usageStatusText: "Rate limited", authHelpText: "The provider throttled the usage endpoint; piQuota retries on its next run." };
    case "transient":
      return { usageStatusText: "Temporarily unavailable", authHelpText: "The provider did not answer; piQuota retries on its next run." };
    case "missing":
      return { usageStatusText: "Not configured", authHelpText: login };
    default:
      return { usageStatusText: "Quota unavailable", authHelpText: redact(error ?? "no data").slice(0, HELP_MAX) };
  }
}

const SHORT_NAMES = {
  "github-actions": "GH Actions",
  antigravity: "Agy",
  "opencode-go": "OP-Go",
  copilot: "Copilot",
  openrouter: "OpenRouter",
};

/**
 * @param {import("../model.js").QuotaResult} provider
 * @param {{ nativeFamilies?: Set<string> }} [options]
 * @returns {string}
 */
function recordName(provider, options = {}) {
  const base =
    SHORT_NAMES[provider.family] ??
    redact(String(provider.label || provider.family).replace(/\s*\(Pi\)\s*$/i, ""));
  if (options.nativeFamilies?.has?.(provider.family)) {
    return `${base} (Pi)`;
  }
  return base;
}

/**
 * Extract an Omarchy prepaid `balance` ledger (`{ remaining, funded, spent, currency }`)
 * when a provider reports USD credit usage in its window notes (e.g. OpenRouter `"$4.25 / $20.00"`).
 *
 * @param {import("../model.js").QuotaResult} provider
 * @returns {{ remaining: number, funded: number, spent: number, currency: string } | undefined}
 */
function extractBalance(provider) {
  if (provider?.family !== "openrouter" || !provider.ok) return undefined;
  for (const window of provider.windows ?? []) {
    if (typeof window?.note !== "string") continue;
    const match = window.note.match(/^\$(\d+(?:\.\d+)?)\s*\/\s*\$(\d+(?:\.\d+)?)$/);
    if (!match) continue;
    const spent = Number(match[1]);
    const funded = Number(match[2]);
    if (!Number.isFinite(spent) || !Number.isFinite(funded) || funded <= 0) continue;
    const remaining = Math.max(0, Number((funded - spent).toFixed(2)));
    return {
      remaining,
      funded,
      spent,
      currency: "USD",
    };
  }
  return undefined;
}

/**
 * Extract an Omarchy 4 pay-as-you-go `spend` summary matching
 * `/usr/share/omarchy/shell/plugins/agents/Main.qml:spendValue`:
 *   `{ amount, cap, currency, days: [], through, utc: true, estimated: false }`
 *
 * Reads structured `provider.spend` (e.g. OpenRouter or Claude extra usage) and
 * falls back to `provider.extraUsage` when `provider.spend` is not set.
 *
 * @param {import("../model.js").QuotaResult} provider
 * @param {number} updatedAtMs
 * @returns {{ amount: number, cap: number, currency: string, days: number[], through: string, utc: boolean, estimated: boolean } | undefined}
 */
function extractSpend(provider, updatedAtMs) {
  if (!provider?.ok) return undefined;
  let amount = null;
  let rawCap = null;
  let rawCurrency = null;

  if (provider.spend && typeof provider.spend === "object") {
    amount = provider.spend.amount;
    rawCap = provider.spend.cap;
    rawCurrency = provider.spend.currency;
  } else if (provider.extraUsage && typeof provider.extraUsage === "object") {
    amount = provider.extraUsage.used;
    rawCap = provider.extraUsage.limit;
    rawCurrency = provider.extraUsage.currency;
  }

  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    return undefined;
  }
  const cap = typeof rawCap === "number" && Number.isFinite(rawCap) && rawCap > 0 ? rawCap : 0;
  const currency =
    typeof rawCurrency === "string" && rawCurrency.trim() !== ""
      ? redact(rawCurrency.trim())
      : "USD";
  const through = new Date(updatedAtMs).toISOString().slice(0, 10);

  return {
    amount,
    cap,
    currency,
    days: [],
    through,
    utc: true,
    estimated: false,
  };
}

/**
 * Extract sanitized Omarchy 4 `resetCredits` (`{ available, nextExpiresAt, expirations }`)
 * matching `/usr/share/omarchy/shell/plugins/agents/Main.qml:513` and `:359`.
 *
 * @param {import("../model.js").QuotaResult} provider
 * @returns {import("../model.js").ResetCredits | undefined}
 */
function extractResetCredits(provider) {
  if (!provider?.ok || !provider.resetCredits || typeof provider.resetCredits !== "object") {
    return undefined;
  }
  const rawAvailable = finiteNumber(provider.resetCredits.available);
  const available = rawAvailable !== null ? Math.floor(rawAvailable) : 0;
  if (available <= 0) {
    return undefined;
  }
  const parseIso = (value) => {
    if (typeof value !== "string" || value.trim() === "") return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  };
  const expirations = Array.isArray(provider.resetCredits.expirations)
    ? provider.resetCredits.expirations.map(parseIso).filter((ts) => ts !== null)
    : [];
  const nextExpiresAt = parseIso(provider.resetCredits.nextExpiresAt) ?? expirations[0] ?? null;
  return {
    available,
    nextExpiresAt,
    expirations,
  };
}

/**
 * @param {import("../model.js").QuotaResult} provider
 * @returns {string}
 */
function recordTierLabel(provider) {
  if (provider.family === "github-actions") {
    const account = provider.account ? redact(provider.account) : "";
    const plan = provider.plan ? redact(provider.plan) : "";
    if (account && plan) return `${account} · ${plan}`;
    return account || plan || "";
  }
  return provider.plan ? redact(provider.plan) : "";
}

/**
 * Build the record for one provider, or `null` when the provider is simply not
 * configured: a tab that only says "not configured" is noise, so it is omitted
 * (and any record from an earlier run is removed by the publisher).
 *
 * @param {import("../model.js").QuotaResult} provider
 * @param {{ now?: number, nativeFamilies?: Set<string> }} [options]
 * @returns {{ id: string, record: Record<string, unknown> } | null}
 */
export function buildRecord(provider, options = {}) {
  const now = options.now ?? Date.now();
  const updatedAt =
    typeof provider.updatedAt === "string" && provider.updatedAt
      ? provider.updatedAt
      : new Date(now).toISOString();
  const parsedUpdatedAt = Date.parse(updatedAt);
  const updatedAtMs = Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : now;

  const limits = mapLimits(provider.windows, provider);
  const balance = extractBalance(provider);
  const spend = extractSpend(provider, updatedAtMs);
  const resetCredits = extractResetCredits(provider);
  const failed = !provider.ok || (limits.length === 0 && !balance && !spend);

  if (failed && (provider.notConfigured === true || errorKind(provider.error) === "missing")) return null;

  const status = failed
    ? describeError(provider.family, provider.error ?? "no usage windows", provider.sourceKind)
    : { usageStatusText: "", authHelpText: "" };

  const staleAgeSec =
    typeof provider.staleAgeSec === "number" && Number.isFinite(provider.staleAgeSec) && provider.staleAgeSec > 0
      ? provider.staleAgeSec
      : 0;
  const limitsStale = provider.provenance === "sticky-cache";
  const limitsFetchedAt = failed
    ? 0
    : limitsStale
      ? updatedAtMs < now - 1000
        ? Math.max(0, Math.round(updatedAtMs))
        : staleAgeSec > 0
          ? Math.max(0, Math.round(now - staleAgeSec * 1000))
          : Math.max(0, Math.round(updatedAtMs))
      : Math.max(0, Math.round(updatedAtMs));

  const id = recordId(provider.family);
  /** @type {Record<string, unknown>} */
  const record = {
    schemaVersion: SCHEMA_VERSION,
    id,
    name: recordName(provider, options),
    ready: !failed,
    tierLabel: recordTierLabel(provider),
    limits: failed && limits.length === 0 ? [{ ...PLACEHOLDER_LIMIT }] : limits,
    limitsStale,
    limitsFetchedAt,
    usageStatusText: status.usageStatusText,
    authHelpText: status.authHelpText,
    hasLocalStats: false,
    hasPromptStats: false,
    updatedAt,
  };
  if (balance) {
    record.balance = balance;
  }
  if (spend) {
    record.spend = spend;
  }
  if (resetCredits) {
    record.resetCredits = resetCredits;
  }
  return {
    id,
    record,
  };
}

/**
 * Map a built provider entry onto Omarchy 4's `accounts[]` item schema
 * (see `/usr/share/omarchy/shell/plugins/agents/Main.qml:accountLines`).
 * Never copies emails, tokens, or credential paths.
 *
 * @param {import("../model.js").QuotaResult} provider
 * @param {Record<string, unknown>} rec
 * @param {number} index
 * @param {boolean} uniqueSourceKinds
 * @returns {Record<string, unknown>}
 */
function buildAccountEntry(provider, rec, index, uniqueSourceKinds) {
  const sourceTag = typeof provider.sourceKind === "string" && provider.sourceKind ? provider.sourceKind : provider.family;
  const id = uniqueSourceKinds ? sourceTag : `${sourceTag}-${index + 1}`;
  const tierLabel = String(rec.tierLabel || "");
  /** @type {Record<string, unknown>} */
  const entry = {
    id,
    name: redact(String(provider.label || rec.name || provider.family)),
    plan: tierLabel,
    tierLabel,
    limits: Array.isArray(rec.limits) ? rec.limits : [],
    stale: rec.limitsStale === true,
    fetchedAt: typeof rec.limitsFetchedAt === "number" && Number.isFinite(rec.limitsFetchedAt) ? rec.limitsFetchedAt : 0,
    usageStatusText: String(rec.usageStatusText || ""),
    authHelpText: String(rec.authHelpText || ""),
  };
  if (rec.balance) {
    entry.balance = rec.balance;
  }
  if (rec.spend) {
    entry.spend = rec.spend;
  }
  if (rec.resetCredits) {
    entry.resetCredits = rec.resetCredits;
  }
  return entry;
}

/**
 * One record per family, preferring healthy (`ok: true`) entries over degraded
 * ones while preserving first-seen family order. When 2+ usable entries exist
 * for the same family (e.g. `PI_QUOTA_ANTIGRAVITY_SOURCE=both` or multi-account
 * Codex), attaches Omarchy 4's `accounts[]` array onto the primary record
 * instead of discarding secondary entries. Never throws: malformed or
 * unconfigured provider entries are skipped without blocking sibling entries.
 *
 * @param {import("../engine.js").PiQuotaReport} report
 * @param {{ now?: number, nativeFamilies?: Set<string> }} [options]
 * @returns {Array<{ id: string, record: Record<string, unknown> }>}
 */
export function buildRecords(report, options = {}) {
  const providers = Array.isArray(report?.providers) ? report.providers : [];
  /** @type {Map<string, import("../model.js").QuotaResult[]>} */
  const byFamily = new Map();
  for (const provider of providers) {
    if (!provider || typeof provider.family !== "string" || !provider.family) continue;
    let list = byFamily.get(provider.family);
    if (!list) {
      list = [];
      byFamily.set(provider.family, list);
    }
    list.push(provider);
  }

  const seen = new Set();
  const records = [];
  for (const [family, entries] of byFamily) {
    if (seen.has(family)) continue;
    const ordered = [
      ...entries.filter((entry) => entry.ok === true),
      ...entries.filter((entry) => entry.ok !== true),
    ];
    /** @type {Array<{ provider: import("../model.js").QuotaResult, built: { id: string, record: Record<string, unknown> } }>} */
    const usable = [];
    for (const provider of ordered) {
      try {
        const built = buildRecord(provider, options);
        if (built) {
          usable.push({ provider, built });
        }
      } catch {
        // A broken entry must not take the other providers' records down with it.
      }
    }
    if (usable.length === 0) continue;
    seen.add(family);
    const primary = usable[0].built;
    if (usable.length >= 2) {
      const kinds = usable.map(({ provider }) => provider.sourceKind || "");
      const uniqueSourceKinds = kinds.every((kind) => kind !== "") && new Set(kinds).size === kinds.length;
      primary.record.accounts = usable.map(({ provider, built }, index) =>
        buildAccountEntry(provider, built.record, index, uniqueSourceKinds),
      );
    }
    records.push(primary);
  }
  return records;
}

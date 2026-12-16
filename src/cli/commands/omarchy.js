/**
 * `piquota omarchy`: publish the quota as Omarchy agent usage records.
 *
 * One shot, opt-in, never throws: a provider that fails becomes a record that
 * says so, and a write failure is reported with a non-zero exit code.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { resolveAuthPaths } from "../../auth/pi-auth.js";
import { redact } from "../../http.js";
import { publishRecords, resolveOmarchyDir } from "../../omarchy/publish.js";
import { buildRecords } from "../../omarchy/record.js";
import { err, out } from "../output.js";

/** Default maximum age (30 minutes) before a native Omarchy record is considered stale. */
export const DEFAULT_MAX_NATIVE_AGE_MS = 30 * 60_000;

/**
 * Omarchy 4 native usage record filenames keyed by piQuota family.
 * These files are owned by Omarchy's own collectors and are only ever opened
 * strictly read-only here.
 */
export const NATIVE_BY_FAMILY = Object.freeze({
  claude: "claude.json",
  codex: "codex.json",
  antigravity: "agy.json",
  copilot: "copilot.json",
  "opencode-go": "opencode.json",
  openrouter: "openrouter.json",
});

/**
 * @param {string | undefined} value
 * @returns {boolean}
 */
function isTruthyFlag(value) {
  return typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim());
}

/**
 * @param {Record<string, string | undefined> | undefined} env
 * @param {{ includeNative?: boolean } | undefined} options
 * @returns {boolean}
 */
function includeNativeEnabled(env, options) {
  return options?.includeNative === true || isTruthyFlag(env?.PI_QUOTA_OMARCHY_ALL);
}

/**
 * Return true when an array contains at least one limit object with a finite
 * non-negative `percent` (placeholder error limits use `percent: -1`).
 *
 * @param {unknown} limits
 * @returns {boolean}
 */
function hasValidLimitsArray(limits) {
  return (
    Array.isArray(limits) &&
    limits.some(
      (limit) =>
        limit &&
        typeof limit === "object" &&
        typeof limit.percent === "number" &&
        Number.isFinite(limit.percent) &&
        limit.percent >= 0,
    )
  );
}

/**
 * Inspect Omarchy's usage directory once for all native Omarchy 4 provider
 * records (`claude.json`, `codex.json`, `agy.json`, `copilot.json`,
 * `opencode.json`, `openrouter.json`) and whether each carries fresh, ready,
 * usable quota data (`limits`, `balance`, `spend`, or multi-account limits).
 *
 * @param {string} [targetDir]
 * @param {{ env?: Record<string, string | undefined>, now?: number, maxNativeAgeMs?: number }} [options]
 * @returns {{ native: Set<string>, hasLimits: Set<string>, emptyLimits: Set<string> }}
 */
export function inspectNativeRecords(targetDir, options = {}) {
  const env = options.env ?? process.env;
  const dir = targetDir ?? resolveOmarchyDir({ env });
  const now = options.now ?? Date.now();
  const maxNativeAgeMs = options.maxNativeAgeMs ?? DEFAULT_MAX_NATIVE_AGE_MS;
  const native = new Set();
  const hasLimits = new Set();
  const emptyLimits = new Set();
  try {
    for (const [family, filename] of Object.entries(NATIVE_BY_FAMILY)) {
      const filePath = join(dir, filename);
      let raw;
      try {
        raw = readFileSync(filePath, { encoding: "utf-8", flag: "r" });
      } catch (error) {
        if (/** @type {{ code?: string }} */ (error)?.code !== "ENOENT") {
          native.add(family);
        }
        continue;
      }
      native.add(family);
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const readyOk = parsed.ready === undefined ? true : parsed.ready === true;
        const hasLimitsArray = Array.isArray(parsed.limits);
        const hasValidLimit = hasValidLimitsArray(parsed.limits);
        const hasValidBalance = Boolean(
          parsed.balance &&
            typeof parsed.balance === "object" &&
            !Array.isArray(parsed.balance) &&
            typeof parsed.balance.remaining === "number" &&
            Number.isFinite(parsed.balance.remaining) &&
            parsed.balance.remaining >= 0,
        );
        const hasValidSpend = Boolean(
          parsed.spend &&
            typeof parsed.spend === "object" &&
            !Array.isArray(parsed.spend) &&
            typeof parsed.spend.amount === "number" &&
            Number.isFinite(parsed.spend.amount) &&
            parsed.spend.amount >= 0,
        );
        const hasValidAccountLimits =
          Array.isArray(parsed.accounts) &&
          parsed.accounts.some(
            (account) => account && typeof account === "object" && hasValidLimitsArray(account.limits),
          );
        const hasUsableData = hasValidLimit || hasValidBalance || hasValidSpend || hasValidAccountLimits;
        let freshOk = true;
        if (parsed.updatedAt !== undefined) {
          const ts =
            typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
              ? parsed.updatedAt < 1e11
                ? parsed.updatedAt * 1000
                : parsed.updatedAt
              : typeof parsed.updatedAt === "string" && parsed.updatedAt.trim() !== ""
                ? Date.parse(parsed.updatedAt)
                : NaN;
          freshOk = Number.isFinite(ts) && now - ts <= maxNativeAgeMs;
        }
        if (readyOk && hasUsableData && freshOk) {
          hasLimits.add(family);
        } else if (
          hasLimitsArray ||
          parsed.ready === false ||
          !freshOk ||
          parsed.balance !== undefined ||
          parsed.spend !== undefined
        ) {
          emptyLimits.add(family);
        }
      } catch {}
    }
  } catch {}
  return { native, hasLimits, emptyLimits };
}

/**
 * Check whether any resolvable Pi auth store (`PI_QUOTA_AUTH_PATH`, `PI_AUTH_PATH`,
 * `~/.pi/agent/auth.json`, or WSL stores) contains a distinct `anthropic` entry
 * that Omarchy's native Claude collector does not inspect.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
function hasPiAnthropicCredential(env = process.env) {
  for (const authPath of resolveAuthPaths({ env })) {
    try {
      const parsed = JSON.parse(readFileSync(authPath, { encoding: "utf-8", flag: "r" }));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.anthropic) {
        return true;
      }
    } catch {
      // Continue inspecting remaining candidate stores.
    }
  }
  return false;
}

/**
 * Parse an explicit `PI_QUOTA_OMARCHY_SKIP` override, or return null when unset.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Set<string> | null}
 */
function parseExplicitSkip(env) {
  if (env.PI_QUOTA_OMARCHY_SKIP === undefined) return null;
  return new Set(
    String(env.PI_QUOTA_OMARCHY_SKIP)
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Detect which families already have a native Omarchy record in the usage
 * directory so any coexisting `pi-<family>.json` tab can be disambiguated.
 *
 * @param {string} [dir]
 * @param {Record<string, string | undefined>} [env]
 * @returns {Set<string>}
 */
export function nativeFamilies(dir, env = process.env) {
  const targetDir = dir ?? resolveOmarchyDir({ env });
  return inspectNativeRecords(targetDir, { env }).native;
}

/**
 * Resolve families that can be skipped BEFORE network collection in `piquota omarchy`
 * so `collectQuota()` never makes redundant HTTP requests for providers Omarchy already covers.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [dir]
 * @param {{
 *   native?: Set<string>,
 *   hasLimits?: Set<string>,
 *   emptyLimits?: Set<string>,
 *   inspected?: { native: Set<string>, hasLimits: Set<string>, emptyLimits: Set<string> },
 *   now?: number,
 *   maxNativeAgeMs?: number,
 *   includeNative?: boolean,
 * }} [inspectedOrOptions]
 * @returns {Set<string>}
 */
export function preSkippedFamilies(env = process.env, dir, inspectedOrOptions) {
  const explicit = parseExplicitSkip(env);
  if (explicit) return explicit;
  if (includeNativeEnabled(env, inspectedOrOptions)) return new Set();
  const targetDir = dir ?? resolveOmarchyDir({ env });
  const preInspected =
    inspectedOrOptions && inspectedOrOptions.native instanceof Set
      ? /** @type {{ native: Set<string>, hasLimits: Set<string>, emptyLimits: Set<string> }} */ (inspectedOrOptions)
      : inspectedOrOptions?.inspected;
  const { native, hasLimits, emptyLimits } =
    preInspected ??
    inspectNativeRecords(targetDir, {
      env,
      now: inspectedOrOptions?.now,
      maxNativeAgeMs: inspectedOrOptions?.maxNativeAgeMs,
    });
  const skip = new Set();
  for (const family of Object.keys(NATIVE_BY_FAMILY)) {
    if (family === "claude") {
      if (native.has("claude") && (!emptyLimits.has("claude") || !hasPiAnthropicCredential(env))) {
        skip.add("claude");
      }
      continue;
    }
    if (hasLimits.has(family)) {
      skip.add(family);
    }
  }
  return skip;
}

/**
 * Families to leave out, e.g. PI_QUOTA_OMARCHY_SKIP=claude when Omarchy's own
 * collector already covers that provider. Their stale pi-*.json is removed.
 *
 * Defaults to skipping `claude` when Omarchy's native `claude.json` exists in
 * the destination directory (unless `claude.json` has an empty, unready, or stale
 * payload and Pi's `claude` provider has live quota windows), and skipping any
 * other native Omarchy 4 family (`codex`, `antigravity`, `copilot`, `opencode-go`,
 * `openrouter`) whose native record carries fresh, ready, usable data. Set
 * `PI_QUOTA_OMARCHY_ALL=1` or pass `options.includeNative: true` to bypass
 * native deduplication.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} [dir]
 * @param {import("../../model.js").QuotaResult[]} [providers]
 * @param {{ native: Set<string>, hasLimits: Set<string>, emptyLimits: Set<string> }} [inspected]
 * @param {{ now?: number, maxNativeAgeMs?: number, includeNative?: boolean }} [options]
 * @returns {Set<string>}
 */
export function skippedFamilies(env, dir, providers, inspected, options = {}) {
  const explicit = parseExplicitSkip(env);
  if (explicit) return explicit;
  if (includeNativeEnabled(env, options)) return new Set();
  const skip = new Set();
  const targetDir = dir ?? resolveOmarchyDir({ env });
  const { native, hasLimits, emptyLimits } =
    inspected ?? inspectNativeRecords(targetDir, { env, now: options.now, maxNativeAgeMs: options.maxNativeAgeMs });
  for (const family of Object.keys(NATIVE_BY_FAMILY)) {
    if (family === "claude") {
      if (native.has("claude")) {
        const piClaudeHealthy =
          Array.isArray(providers) &&
          providers.some((p) => p?.family === "claude" && p.ok && Array.isArray(p.windows) && p.windows.length > 0);
        if (!emptyLimits.has("claude") || !piClaudeHealthy) {
          skip.add("claude");
        }
      }
      continue;
    }
    if (hasLimits.has(family)) {
      skip.add(family);
    }
  }
  return skip;
}

/**
 * @param {{
 *   load: () => Promise<import("../../engine.js").PiQuotaReport>,
 *   dir?: string,
 *   env?: Record<string, string | undefined>,
 *   inspected?: { native: Set<string>, hasLimits: Set<string>, emptyLimits: Set<string> },
 *   now?: number,
 *   maxNativeAgeMs?: number,
 *   includeNative?: boolean,
 *   quiet?: boolean,
 *   notify?: boolean,
 *   prune?: boolean,
 * }} options
 * @returns {Promise<number>}
 */
export async function runOmarchyCommand(options) {
  let report;
  try {
    report = await options.load();
  } catch (error) {
    err(`omarchy: could not collect quota: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`);
    return 1;
  }

  const env = options.env ?? process.env;
  const targetDir = options.dir ?? resolveOmarchyDir({ env });
  const inspected =
    options.inspected ??
    inspectNativeRecords(targetDir, { env, now: options.now, maxNativeAgeMs: options.maxNativeAgeMs });
  const skip = skippedFamilies(env, options.dir, report.providers, inspected, {
    now: options.now,
    maxNativeAgeMs: options.maxNativeAgeMs,
    includeNative: options.includeNative,
  });
  const records = buildRecords(
    skip.size > 0 ? { ...report, providers: (report.providers ?? []).filter((p) => !skip.has(p?.family)) } : report,
    { nativeFamilies: inspected.native },
  );
  let result;
  try {
    result = publishRecords(records, {
      dir: options.dir,
      env: options.env,
      prune: options.prune,
      notify: options.notify ?? (!options.dir && !env.PI_QUOTA_OMARCHY_DIR),
    });
  } catch (error) {
    err(`omarchy: could not write records: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`);
    return 1;
  }

  if (!options.quiet) {
    out(`omarchy: wrote ${result.written.length} record(s) to ${result.dir}`);
    for (const path of result.written) out(`  ${path}`);
    for (const path of result.removed) out(`  removed stale ${path}`);
  }
  return 0;
}

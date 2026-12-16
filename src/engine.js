/**
 * Quota collection engine.
 *
 * Loads Pi credentials (read-only), asks each provider for its windows and
 * returns one normalized report. Providers never throw: a failure becomes a
 * degraded result with an actionable message.
 */

import { join } from "node:path";

import {
  checkFreshness,
  LABEL_BY_FAMILY,
  loadCodexCliCredential,
  loadPiCredentials,
  normalizeCodexSourceMode,
  resolveAuthPaths,
} from "./auth/pi-auth.js";
import { loadAgyCredential, resolveAgySource } from "./auth/agy-auth.js";
import { loadClaudeCodeCredential, loadClaudeCodeCredentialAsync } from "./auth/claude-code-auth.js";
import { redact } from "./http.js";
import { computeWindowPace, degradedResult, displayIdentity, selectPrimaryWindow } from "./model.js";
import {
  backoffKey,
  backoffState,
  clearBackoff,
  isAuthFailure,
  isThrottled,
  recordBackoff,
  retryAfterFromError,
} from "./providers/backoff.js";
import { errorKind } from "./providers/error-kind.js";
import { checkIncidentsForFamilies } from "./providers/incidents.js";
import { fetchQuota as fetchClaude } from "./providers/claude.js";
import { fetchQuota as fetchCodex } from "./providers/codex.js";
import { fetchQuota as fetchAntigravity } from "./providers/antigravity.js";
import { fetchQuota as fetchAntigravityAgy } from "./providers/antigravity-agy.js";
import { fetchQuota as fetchOpenCodeGo } from "./providers/opencode-go.js";
import { fetchQuota as fetchCopilot } from "./providers/copilot.js";
import { fetchQuota as fetchOpenRouter } from "./providers/openrouter.js";
import { fetchQuota as fetchGithubActions } from "./providers/github-actions.js";
import { readStatuslineSnapshot } from "./statusline/ingest.js";

import { FAMILIES, enabledFamilies } from "./families.js";

export { FAMILIES, enabledFamilies };
const GH_CLI_CREDENTIAL = {
  family: "github-actions",
  label: "GitHub Actions",
  source: "gh CLI",
  identity: "GitHub CLI",
  expiresAtMs: null,
};

/** @param {string | undefined} value */
function isTruthyFlag(value) {
  return typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim());
}

/**
 * Claude has two possible sources, and a user may have either or both.
 *
 * `auto` prefers the Claude Code CLI, because the plugin that drives it is what a
 * user reaches for when Pi's own `anthropic` token cannot serve requests. If the
 * preferred Claude Code token fails authentication (`401`/`403`) in `auto` mode,
 * Pi's `anthropic` entry is tried as a runtime fallback; explicit source pins
 * (`claude-code` or `pi`) never fall back to the other store.
 */
export const CLAUDE_SOURCE_MODES = ["auto", "claude-code", "pi"];

/**
 * @param {unknown} value
 * @returns {"auto" | "claude-code" | "pi"}
 */
export function normalizeClaudeSourceMode(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "claude-code" || text === "claude" || text === "cli") return "claude-code";
  if (text === "pi" || text === "anthropic" || text === "oauth") return "pi";
  return "auto";
}

/**
 * @param {{
 *   mode: "auto" | "claude-code" | "pi",
 *   fromPi: import("./auth/pi-auth.js").PiCredential[],
 *   claudeCode: ReturnType<typeof loadClaudeCodeCredential>,
 *   now: number,
 * }} input
 */
function planClaudeCredentials({ mode, fromPi, claudeCode, now }) {
  if (claudeCode.ok) {
    if (mode === "auto") {
      const ccFresh = checkFreshness(claudeCode.credential, now).fresh;
      const piHasFresh = fromPi.some((credential) => checkFreshness(credential, now).fresh);
      if (!ccFresh && piHasFresh) {
        return {
          credentials: fromPi,
          fallbackCredentials: [],
          mode: "pi",
          unavailable: null,
          notConfigured: false,
          claudeCodePaths: claudeCode.paths,
          recoveredLock: claudeCode.recoveredLock ?? null,
          staleLock: claudeCode.staleLock ?? null,
        };
      }
    }
    return {
      credentials: [claudeCode.credential],
      fallbackCredentials: mode === "auto" ? fromPi : [],
      mode: "claude-code",
      unavailable: null,
      notConfigured: false,
      claudeCodePaths: claudeCode.paths,
      recoveredLock: claudeCode.recoveredLock ?? null,
      staleLock: claudeCode.staleLock ?? null,
    };
  }

  if (mode === "claude-code") {
    return {
      credentials: [],
      fallbackCredentials: [],
      mode,
      unavailable: claudeCode.error,
      notConfigured: claudeCode.paths.length === 0,
      claudeCodePaths: claudeCode.paths,
      recoveredLock: claudeCode.recoveredLock ?? null,
      staleLock: claudeCode.staleLock ?? null,
    };
  }

  if (fromPi.length > 0) {
    return {
      credentials: fromPi,
      fallbackCredentials: [],
      mode: "pi",
      unavailable: null,
      notConfigured: false,
      claudeCodePaths: claudeCode.paths,
      recoveredLock: claudeCode.recoveredLock ?? null,
      staleLock: claudeCode.staleLock ?? null,
    };
  }

  // When a Claude Code credential file actually existed on disk but failed to
  // load (corrupt JSON, empty token, etc.) and Pi has no Claude entry, preserve
  // the real Claude Code error instead of hiding it behind a generic notConfigured.
  const storeExisted = claudeCode.paths.length > 0;
  return {
    credentials: [],
    fallbackCredentials: [],
    mode: storeExisted ? "claude-code" : "pi",
    unavailable: storeExisted ? claudeCode.error : null,
    notConfigured: !storeExisted,
    claudeCodePaths: claudeCode.paths,
    recoveredLock: claudeCode.recoveredLock ?? null,
    staleLock: claudeCode.staleLock ?? null,
  };
}

/**
 * Pick the Claude credential set for this run (synchronous).
 *
 * @param {{
 *   credentials: import("./auth/pi-auth.js").PiCredential[],
 *   env: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 *   claudeCodePaths?: string[] | null,
 *   keychainReader?: () => string | null,
 *   now?: number,
 * }} input
 * @returns {{
 *   credentials: import("./auth/pi-auth.js").PiCredential[],
 *   fallbackCredentials: import("./auth/pi-auth.js").PiCredential[],
 *   mode: string,
 *   unavailable: string | null,
 *   notConfigured?: boolean,
 *   claudeCodePaths: string[],
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 * }}
 */
export function resolveClaudeCredentials(input) {
  const mode = normalizeClaudeSourceMode(input.env.PI_QUOTA_CLAUDE_SOURCE);
  const fromPi = input.credentials.filter((credential) => credential.family === "claude");
  const claudeCodePaths = input.claudeCodePaths === undefined ? undefined : input.claudeCodePaths;
  const now = input.now ?? Date.now();

  if (mode === "pi") {
    return {
      credentials: fromPi,
      fallbackCredentials: [],
      mode,
      unavailable: null,
      notConfigured: fromPi.length === 0,
      claudeCodePaths: claudeCodePaths ?? [],
      recoveredLock: null,
      staleLock: null,
    };
  }

  const claudeCode = loadClaudeCodeCredential({
    env: input.env,
    home: input.home,
    platform: input.platform,
    usersRoot: input.usersRoot,
    paths: claudeCodePaths ?? undefined,
    keychainReader: input.keychainReader,
    now,
    recoverStaleLock: isTruthyFlag(input.env.PI_QUOTA_RECOVER_STALE_LOCK),
  });

  return planClaudeCredentials({ mode, fromPi, claudeCode, now });
}

/**
 * Async variant of `resolveClaudeCredentials` that uses non-blocking macOS
 * Keychain lookups so sibling provider workers never stall on `security`.
 *
 * @param {{
 *   credentials: import("./auth/pi-auth.js").PiCredential[],
 *   env: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 *   claudeCodePaths?: string[] | null,
 *   keychainReader?: () => string | null | Promise<string | null>,
 *   now?: number,
 *   timeoutMs?: number,
 * }} input
 */
export async function resolveClaudeCredentialsAsync(input) {
  const mode = normalizeClaudeSourceMode(input.env.PI_QUOTA_CLAUDE_SOURCE);
  const fromPi = input.credentials.filter((credential) => credential.family === "claude");
  const claudeCodePaths = input.claudeCodePaths === undefined ? undefined : input.claudeCodePaths;
  const now = input.now ?? Date.now();

  if (mode === "pi") {
    return {
      credentials: fromPi,
      fallbackCredentials: [],
      mode,
      unavailable: null,
      notConfigured: fromPi.length === 0,
      claudeCodePaths: claudeCodePaths ?? [],
      recoveredLock: null,
      staleLock: null,
    };
  }

  const claudeCode = await loadClaudeCodeCredentialAsync({
    env: input.env,
    home: input.home,
    platform: input.platform,
    usersRoot: input.usersRoot,
    paths: claudeCodePaths ?? undefined,
    keychainReader: input.keychainReader,
    now,
    timeoutMs: input.timeoutMs,
    recoverStaleLock: isTruthyFlag(input.env.PI_QUOTA_RECOVER_STALE_LOCK),
  });

  return planClaudeCredentials({ mode, fromPi, claudeCode, now });
}

/** @type {Record<string, (credential: any, options?: any) => Promise<import("./model.js").QuotaResult>>} */
const PROVIDERS = {
  claude: fetchClaude,
  codex: fetchCodex,
  antigravity: fetchAntigravity,
  "opencode-go": fetchOpenCodeGo,
  copilot: fetchCopilot,
  openrouter: fetchOpenRouter,
  "github-actions": fetchGithubActions,
};

/**
 * Pick the fetcher for one credential.
 *
 * Antigravity has two sources and only the credential knows which one it is:
 * Pi's OAuth store answers over HTTP, the `agy` CLI answers through its own
 * print mode.
 *
 * @param {any} credential
 * @returns {(credential: any, options?: any) => Promise<import("./model.js").QuotaResult>}
 */
function providerFor(credential) {
  return credential.sourceKind === "agy-cli" ? fetchAntigravityAgy : PROVIDERS[credential.family];
}

/**
 * @typedef {Object} PiQuotaReport
 * @property {string} engine
 * @property {number} schemaVersion
 * @property {true} readOnly
 * @property {string} generatedAt
 * @property {string[]} sources               Pi auth stores that were read.
 * @property {{ mode: string, paths: string[], unavailable: string | null }} [claudeSource]
 * @property {string[]} warnings
 * @property {import("./model.js").QuotaResult[]} providers   Flattened, family-ordered.
 * @property {Record<string, import("./model.js").QuotaResult[]>} byFamily
 */

/**
 * @param {{
 *   families?: string[],
 *   excludeFamilies?: Set<string> | string[],
 *   explicit?: boolean,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 *   paths?: string[],
 *   codexAuthPath?: string | null,
 *   agyBin?: string,
 *   now?: number,
 *   fetchFn?: typeof fetch,
 *   runCommand?: typeof import("./exec.js").runCommand,
 *   timeoutMs?: number,
 *   refresh?: boolean,
 *   force?: boolean,
 *   stores?: import("./browser/cookies.js").CookieStore[],
 *   allowBrowser?: boolean,
 *   claudeCodePaths?: string[] | null,
 *   useStatusline?: boolean,
 *   statuslineDir?: string,
 *   statuslineTtlMs?: number,
 *   checkIncidents?: boolean,
 * }} [options]
 * @returns {Promise<PiQuotaReport>}
 */
export async function collectQuota(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  let families = enabledFamilies({ env, requested: options.families, explicit: options.explicit });

  const loaded = loadPiCredentials({
    env,
    home: options.home,
    platform: options.platform,
    usersRoot: options.usersRoot,
    paths: options.paths,
    now,
  });

  if (!options.families) {
    for (const extraFamily of ["copilot", "openrouter"]) {
      const hasCredential = loaded.credentials.some((credential) => credential.family === extraFamily);
      const envEnabled =
        (extraFamily === "copilot" && isTruthyFlag(env.PI_QUOTA_COPILOT)) ||
        (extraFamily === "openrouter" && isTruthyFlag(env.PI_QUOTA_OPENROUTER));
      if ((hasCredential || envEnabled) && !families.includes(extraFamily)) {
        families.push(extraFamily);
      }
    }
  }

  if (options.excludeFamilies) {
    const excludeSet = new Set(Array.from(options.excludeFamilies, (family) => String(family).trim().toLowerCase()));
    if (excludeSet.size > 0) {
      families = families.filter((family) => !excludeSet.has(family));
    }
  }

  const claudeSource = {
    mode: normalizeClaudeSourceMode(env.PI_QUOTA_CLAUDE_SOURCE),
    paths: options.claudeCodePaths ?? [],
    unavailable: /** @type {string | null} */ (null),
  };

  // Keep unit tests hermetic: when explicit Pi `paths` are passed without an
  // isolated `home` or `statuslineDir`, never read the host's statusline store.
  const canReadStatusline =
    !options.force &&
    options.useStatusline !== false &&
    (!Array.isArray(options.paths) || Boolean(options.home) || Boolean(options.statuslineDir));

  /** @type {Record<string, import("./model.js").QuotaResult[]>} */
  const byFamily = {};
  /** @type {string[]} */
  const warnings = [...loaded.warnings];
  /** @type {Record<string, string[]>} */
  const familyWarnings = {};

  const hasOpenAi = loaded.rawProviders?.includes("openai") || Boolean(env.OPENAI_API_KEY);
  const hasOpenAiChatGptOAuth = Boolean(loaded.hasOpenAiChatGptOAuth);
  const codexSource = normalizeCodexSourceMode(env.PI_QUOTA_CODEX_SOURCE);
  const codexAuthDisplayPath =
    options.codexAuthPath ??
    (typeof env.PI_QUOTA_CODEX_AUTH_PATH === "string" && env.PI_QUOTA_CODEX_AUTH_PATH.trim() !== ""
      ? env.PI_QUOTA_CODEX_AUTH_PATH.trim()
      : typeof env.CODEX_HOME === "string" && env.CODEX_HOME.trim() !== ""
        ? join(env.CODEX_HOME.trim(), "auth.json")
        : "~/.codex/auth.json");

  /**
   * Read source-scoped backoff plus legacy bare-family backoff (for backward
   * compatibility with callers/tests that record bare family keys).
   *
   * @param {string} family
   * @param {string | undefined} sourceKind
   */
  const inspectBackoff = (family, sourceKind) => {
    const scopedKey = backoffKey(family, sourceKind);
    const hasScoped = scopedKey !== family;
    const scoped = backoffState(scopedKey, { now, env, home: options.home });
    const legacy = hasScoped ? backoffState(family, { now, env, home: options.home }) : null;
    let active = null;
    if (scoped.active) active = scoped;
    if (legacy?.active && (!active || (legacy.untilMs ?? 0) > (active.untilMs ?? 0))) {
      active = legacy;
    }
    const clear = () => {
      if (scoped.untilMs !== null || options.force) {
        clearBackoff(scopedKey, { env, home: options.home });
      }
      if (hasScoped && (legacy?.untilMs !== null || options.force)) {
        clearBackoff(family, { env, home: options.home });
      }
    };
    return { scopedKey, active, clear };
  };

  await Promise.all(
    families.map(async (family) => {
      /** @type {string[]} */
      const familyWarnList = [];
      /** @type {import("./auth/pi-auth.js").PiCredential[]} */
      let credentials = [];
      /** @type {(() => import("./auth/pi-auth.js").PiCredential[]) | null} */
      let resolveFallbacks = null;
      /** @type {string | null} */
      let unavailableError = null;
      let missingNotConfigured = true;

      // Per-family credential resolution runs inside each family's worker so
      // async macOS Keychain reads never stall sibling providers, and native
      // CLI fallback discovery (`~/.codex/auth.json`, `agy` PATH scan) is
      // deferred lazily until Pi is absent, stale, or returns an auth failure.
      if (family === "claude") {
        if (canReadStatusline && normalizeClaudeSourceMode(env.PI_QUOTA_CLAUDE_SOURCE) !== "pi") {
          const snapshot = readStatuslineSnapshot("claude", {
            env,
            home: options.home,
            statuslineDir: options.statuslineDir,
            ttlMs: options.statuslineTtlMs,
            now,
          });
          if (snapshot) {
            claudeSource.mode = "claude-code";
            byFamily[family] = [snapshot];
            familyWarnings[family] = familyWarnList;
            return;
          }
        }
        const claude = await resolveClaudeCredentialsAsync({
          credentials: loaded.credentials,
          env,
          home: options.home,
          platform: options.platform,
          usersRoot: options.usersRoot,
          claudeCodePaths: options.claudeCodePaths,
          keychainReader: options.keychainReader,
          now,
          timeoutMs: options.timeoutMs,
        });
        claudeSource.mode = claude.mode;
        claudeSource.paths = claude.claudeCodePaths;
        claudeSource.unavailable = claude.unavailable;
        if (claude.recoveredLock) {
          familyWarnList.push(
            `claude: removed abandoned OAuth refresh lock (${Math.round((claude.recoveredLock.ageMs ?? 0) / 1000)}s old) at ${claude.recoveredLock.lockPath}`,
          );
        } else if (claude.staleLock) {
          familyWarnList.push(
            `claude: detected abandoned OAuth refresh lock (${Math.round((claude.staleLock.ageMs ?? 0) / 1000)}s old) at ${claude.staleLock.lockPath}; set PI_QUOTA_RECOVER_STALE_LOCK=1 or remove the directory manually`,
          );
        }
        credentials = claude.credentials;
        if (claude.fallbackCredentials.length > 0) {
          resolveFallbacks = () => claude.fallbackCredentials;
        }
        unavailableError = claude.unavailable;
        missingNotConfigured = claude.notConfigured ?? true;
      } else if (family === "codex") {
        const piCodexCredentials = loaded.credentials.filter((credential) => credential.family === "codex");
        let codexCliLoaded = false;
        /** @type {import("./auth/pi-auth.js").PiCredential | null} */
        let codexCliCredential = null;
        const getCodexCli = () => {
          if (!codexCliLoaded) {
            codexCliLoaded = true;
            codexCliCredential = loadCodexCliCredential({
              env,
              home: options.home,
              paths: options.paths,
              codexAuthPath: options.codexAuthPath,
            });
          }
          return codexCliCredential;
        };

        if (codexSource === "pi") {
          credentials = piCodexCredentials;
        } else if (codexSource === "codex-cli") {
          const cli = getCodexCli();
          credentials = cli ? [cli] : [];
        } else if (piCodexCredentials.length === 0) {
          const cli = getCodexCli();
          credentials = cli ? [cli] : [];
        } else {
          const piHasFresh = piCodexCredentials.some((credential) => checkFreshness(credential, now).fresh);
          if (!piHasFresh) {
            const cli = getCodexCli();
            if (cli && checkFreshness(cli, now).fresh) {
              credentials = [cli];
            } else {
              credentials = piCodexCredentials;
              if (cli) resolveFallbacks = () => [cli];
            }
          } else {
            credentials = piCodexCredentials;
            resolveFallbacks = () => {
              const cli = getCodexCli();
              return cli ? [cli] : [];
            };
          }
        }
      } else if (family === "antigravity") {
        const antigravitySource = resolveAgySource({ env });
        if (canReadStatusline && (antigravitySource === "auto" || antigravitySource === "agy")) {
          const snapshot = readStatuslineSnapshot("antigravity", {
            env,
            home: options.home,
            statuslineDir: options.statuslineDir,
            ttlMs: options.statuslineTtlMs,
            now,
          });
          if (snapshot) {
            byFamily[family] = [snapshot];
            familyWarnings[family] = familyWarnList;
            return;
          }
        }
        const piAntigravityCredentials = loaded.credentials.filter((credential) => credential.family === "antigravity");
        let agyLoaded = false;
        /** @type {import("./auth/pi-auth.js").PiCredential | null} */
        let agyCredential = null;
        const getAgy = () => {
          if (!agyLoaded) {
            agyLoaded = true;
            agyCredential = loadAgyCredential({
              env,
              home: options.home,
              platform: options.platform,
              paths: options.paths,
              binary: options.agyBin,
            });
          }
          return agyCredential;
        };

        if (antigravitySource === "pi") {
          credentials = piAntigravityCredentials;
        } else if (antigravitySource === "agy") {
          const cli = getAgy();
          credentials = cli ? [cli] : [];
        } else if (antigravitySource === "both") {
          const cli = getAgy();
          credentials = [...(cli ? [cli] : []), ...piAntigravityCredentials];
        } else {
          // `auto` prefers the native `agy` CLI when installed (consistent with
          // Claude preferring Claude Code CLI) and falls back to Pi's stored
          // OAuth entry if `agy` is missing or fails.
          const cli = getAgy();
          if (cli) {
            credentials = [cli];
            if (piAntigravityCredentials.length > 0) {
              resolveFallbacks = () => piAntigravityCredentials;
            }
          } else {
            credentials = piAntigravityCredentials;
          }
        }
      } else if (family === "github-actions") {
        credentials = [GH_CLI_CREDENTIAL];
      } else {
        credentials = loaded.credentials.filter((credential) => credential.family === family);
      }

      if (credentials.length === 0) {
        // `notConfigured` is stated rather than inferred: the message now names a
        // second source, and every renderer keys off this flag to avoid painting a
        // failure icon for a provider the user simply does not use.
        byFamily[family] = [
          degradedResult({
            family,
            label: LABEL_BY_FAMILY[family] ?? family,
            error:
              unavailableError && family === "claude"
                ? unavailableError
                : missingCredentialMessage(family, {
                    hasOpenAi,
                    hasOpenAiChatGptOAuth,
                    codexSource,
                    codexAuthPath: codexAuthDisplayPath,
                  }),
            notConfigured: missingNotConfigured,
            source: loaded.paths[0] ?? resolveAuthPaths({ env, home: options.home })[0] ?? "~/.pi/agent/auth.json",
            now,
          }),
        ];
        familyWarnings[family] = familyWarnList;
        return;
      }

      const isRefreshable = (credential) =>
        (family === "antigravity" && credential.sourceKind !== "agy-cli" && Boolean(credential.refresh) && options.refresh !== false) ||
        (family === "copilot" && Boolean(credential.refresh));

      /**
       * Execute a single credential fetch and return its result plus any
       * expiry warnings (without mutating family-level state yet so a
       * successful fallback can supersede an expired primary cleanly).
       *
       * @param {import("./auth/pi-auth.js").PiCredential} credential
       */
      const executeCredential = async (credential) => {
        const freshness = checkFreshness(credential, now);
        /** @type {string[]} */
        const credWarnings = [];
        if (!freshness.fresh && !isRefreshable(credential)) {
          credWarnings.push(
            `${family}: the ${expiredTokenName(credential)} expired ${Math.abs(freshness.expiresInMin ?? 0)}m ago; ${refreshHint(credential)}`,
          );
        }
        const fetchQuota = providerFor(credential);
        try {
          const result = await fetchQuota(credential, {
            now,
            fetchFn: options.fetchFn,
            runCommand: options.runCommand,
            timeoutMs: options.timeoutMs,
            expiresInMin: freshness.expiresInMin,
            env,
            home: options.home,
            refresh: options.refresh,
            stores: options.stores,
            allowBrowser: options.allowBrowser,
          });
          if (
            isRefreshable(credential) &&
            typeof result.expiresInMin === "number" &&
            result.expiresInMin < 0
          ) {
            credWarnings.push(
              `${family}: the ${expiredTokenName(credential)} expired ${Math.abs(result.expiresInMin)}m ago; ${refreshHint(credential)}`,
            );
          }
          return { result, warnings: credWarnings };
        } catch (error) {
          // A provider must never take the whole report down.
          return {
            result: degradedResult({
              family,
              label: credential.label,
              account: displayIdentity(credential),
              error: redact(`provider crashed: ${/** @type {{ message?: string }} */ (error)?.message ?? String(error)}`),
              source: credential.source,
              sourceKind: credential.sourceKind,
              now,
              expiresInMin: freshness.expiresInMin,
            }),
            warnings: credWarnings,
          };
        }
      };

      /** @type {Set<string>} */
      const claimedFallbacks = new Set();

      /**
       * Aggregate backoff mutations per `scopedKey` across concurrent sibling
       * credentials so a succeeding/forced sibling can never clear a 429
       * backoff written by another sibling sharing the same `sourceKind`.
       *
       * @type {Map<string, {
       *   throttled: boolean,
       *   retryAfterSec: number | null,
       *   shouldClear: boolean,
       *   clear: () => void,
       *   throttleWarnings: Array<{ fallbackLabel?: string }>,
       * }>}
       */
      const backoffActions = new Map();
      const getBackoffAction = (backoffInfo) => {
        let action = backoffActions.get(backoffInfo.scopedKey);
        if (!action) {
          action = {
            throttled: false,
            retryAfterSec: null,
            shouldClear: false,
            clear: backoffInfo.clear,
            throttleWarnings: [],
          };
          backoffActions.set(backoffInfo.scopedKey, action);
        }
        return action;
      };
      const noteBackoffClear = (backoffInfo) => {
        getBackoffAction(backoffInfo).shouldClear = true;
      };
      const noteBackoffThrottle = (backoffInfo, retryAfterSec, fallbackLabel) => {
        const action = getBackoffAction(backoffInfo);
        action.throttled = true;
        if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
          action.retryAfterSec =
            action.retryAfterSec === null ? retryAfterSec : Math.max(action.retryAfterSec, retryAfterSec);
        }
        action.throttleWarnings.push({ fallbackLabel });
      };

      const outcomes = await Promise.all(
        credentials.map(async (credential) => {
          /** @type {string[]} */
          const credWarnList = [];
          const backoff = inspectBackoff(family, credential.sourceKind);
          const isExpired = !isRefreshable(credential) && !checkFreshness(credential, now).fresh;

          // Authentication failures supersede throttling: if this credential is
          // already known to be expired, clear backoff so the auth failure
          // surfaces instead of hiding behind a pause.
          if (isExpired || options.force) {
            noteBackoffClear(backoff);
          } else if (backoff.active) {
            const pausedExpiresInMin = isRefreshable(credential)
              ? null
              : checkFreshness(credential, now).expiresInMin;
            return {
              result: degradedResult({
                family,
                label: credential.label ?? LABEL_BY_FAMILY[family] ?? family,
                // Keep the identity visible while paused: "unknown" on screen is
                // worse than a stale-but-labelled account.
                account: displayIdentity(credential),
                error: `backing off after a throttle: next attempt in ${backoff.active.secondsLeft}s`,
                source: credential.source,
                sourceKind: credential.sourceKind,
                now,
                expiresInMin: pausedExpiresInMin,
              }),
              warnings: credWarnList,
            };
          }

          let outcome = await executeCredential(credential);

          if (!outcome.result.ok && (isAuthFailure(outcome.result.error) || credential.sourceKind === "agy-cli")) {
            if (isAuthFailure(outcome.result.error)) {
              noteBackoffClear(backoff);
            } else if (isThrottled(outcome.result.error)) {
              noteBackoffThrottle(backoff, retryAfterFromError(outcome.result.error));
            }
            const candidateFallbacks = resolveFallbacks ? resolveFallbacks() : [];
            /** @type {string[]} */
            const fallbackFailureNotes = [];

            for (const fallback of candidateFallbacks) {
              // Skip identical access tokens, exact same store+identity, any
              // account already represented by another primary credential, or
              // any fallback already claimed by another sibling credential.
              if (credential.access && fallback.access && credential.access === fallback.access) continue;
              if (credential.sourceKind === fallback.sourceKind && credential.identity === fallback.identity) continue;
              if (
                fallback.identity &&
                credentials.some((other) => other !== credential && other.identity === fallback.identity)
              ) {
                continue;
              }
              const claimKey = `${fallback.sourceKind ?? ""}:${fallback.identity ?? fallback.source}`;
              if (claimedFallbacks.has(claimKey)) continue;
              claimedFallbacks.add(claimKey);

              const fbBackoff = inspectBackoff(family, fallback.sourceKind);
              const fbExpired = !isRefreshable(fallback) && !checkFreshness(fallback, now).fresh;
              if (fbExpired || options.force) {
                noteBackoffClear(fbBackoff);
              } else if (fbBackoff.active) {
                fallbackFailureNotes.push(
                  `${fallback.sourceKind ?? "fallback"} backing off (${fbBackoff.active.secondsLeft}s left)`,
                );
                continue;
              }

              const fallbackOutcome = await executeCredential(fallback);
              if (fallbackOutcome.result.ok) {
                noteBackoffClear(fbBackoff);
                outcome = fallbackOutcome;
                if (family === "claude" && fallback.sourceKind) {
                  claudeSource.mode = fallback.sourceKind;
                }
                fallbackFailureNotes.length = 0;
                break;
              }

              if (isThrottled(fallbackOutcome.result.error)) {
                noteBackoffThrottle(
                  fbBackoff,
                  retryAfterFromError(fallbackOutcome.result.error),
                  fallback.sourceKind ?? fallback.source,
                );
                fallbackFailureNotes.push(
                  `${fallback.sourceKind ?? "fallback"}: ${fallbackOutcome.result.error}`,
                );
              } else {
                if (isAuthFailure(fallbackOutcome.result.error)) {
                  noteBackoffClear(fbBackoff);
                }
                fallbackFailureNotes.push(
                  `${fallback.sourceKind ?? "fallback"}: ${fallbackOutcome.result.error ?? "failed"}`,
                );
              }
            }

            if (!outcome.result.ok && fallbackFailureNotes.length > 0) {
              credWarnList.push(`${family}: fallback failed (${fallbackFailureNotes.join("; ")})`);
            }
          } else if (isThrottled(outcome.result.error)) {
            noteBackoffThrottle(backoff, retryAfterFromError(outcome.result.error));
          } else if (outcome.result.ok) {
            noteBackoffClear(backoff);
          }

          return {
            result: outcome.result,
            warnings: [...outcome.warnings, ...credWarnList],
          };
        }),
      );

      for (const [scopedKey, action] of backoffActions) {
        if (action.throttled) {
          const { seconds } = recordBackoff(scopedKey, {
            retryAfterSec: action.retryAfterSec,
            now,
            env,
            home: options.home,
          });
          for (const item of action.throttleWarnings) {
            if (item.fallbackLabel) {
              familyWarnList.push(
                `${family}: fallback (${item.fallbackLabel}) throttled upstream; pausing for ${seconds}s`,
              );
            } else {
              familyWarnList.push(`${family}: throttled upstream; pausing that family for ${seconds}s`);
            }
          }
        } else if (action.shouldClear) {
          action.clear();
        }
      }

      byFamily[family] = outcomes.map((entry) => entry.result);
      for (const entry of outcomes) {
        familyWarnList.push(...entry.warnings);
      }
      familyWarnings[family] = familyWarnList;
    }),
  );

  for (const family of families) {
    if (familyWarnings[family]) {
      warnings.push(...familyWarnings[family]);
    }
  }

  const providers = families.flatMap((family) => byFamily[family] ?? []);

  // Lazily check public Statuspage.io incident status only when explicitly
  // requested and at least one provider failed with a transient error.
  if (options.checkIncidents === true) {
    const transientProviders = providers.filter(
      (provider) => !provider.ok && errorKind(provider.error) === "transient",
    );
    if (transientProviders.length > 0) {
      const transientFamilies = Array.from(new Set(transientProviders.map((provider) => provider.family)));
      const incidentTimeoutMs =
        typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
          ? Math.min(options.timeoutMs, 4_000)
          : 4_000;
      try {
        const incidents = await checkIncidentsForFamilies(transientFamilies, {
          now,
          env,
          home: options.home,
          fetchFn: options.fetchFn,
          timeoutMs: incidentTimeoutMs,
        });
        for (const provider of transientProviders) {
          const incident = incidents[provider.family];
          if (incident) {
            provider.providerIncident = incident;
          }
        }
      } catch {
        // Incident checks are strictly best-effort and never fail quota collection.
      }
    }
  }

  // Stamp the primary window so the terminal, the Pi TUI and external JSON
  // consumers all agree on which window represents a provider, with no duplicated rules.
  for (const provider of providers) {
    if (options.env !== undefined && Array.isArray(provider.windows)) {
      for (const win of provider.windows) {
        if (win && typeof win === "object" && "pace" in win) {
          win.pace = computeWindowPace(win, now, { env });
        }
      }
    }
    provider.primaryWindowId = selectPrimaryWindow(provider.windows ?? [])?.id ?? null;
  }

  return {
    engine: "pi-quota",
    schemaVersion: 1,
    readOnly: true,
    generatedAt: new Date(now).toISOString(),
    sources: loaded.paths,
    // Named so `piquota --explain` can state which Claude source was chosen and
    // every surface agrees, instead of each one guessing.
    claudeSource,
    warnings,
    providers,
    byFamily,
  };
}

/**
 * @param {string} family
 * @param {{ hasOpenAi?: boolean, hasOpenAiChatGptOAuth?: boolean, codexSource?: string, codexAuthPath?: string }} [context]
 * @returns {string}
 */
function missingCredentialMessage(family, context = {}) {
  if (family === "claude") {
    return "no claude credential in the Pi store or from the Claude Code CLI";
  }
  if (family === "github-actions") {
    return "GitHub Actions uses the authenticated gh CLI; no Pi-store credential is required";
  }
  if (family === "antigravity") {
    return "no antigravity credential in the Pi store and no agy CLI on PATH (run /login antigravity in Pi, or install the Antigravity CLI and sign in once)";
  }
  if (family === "codex" && context.codexSource === "codex-cli") {
    const codexPath = context.codexAuthPath ?? "~/.codex/auth.json";
    return `no Codex CLI credential found in ${codexPath} (run \`codex\` once to sign in)`;
  }
  if (family === "codex" && context.hasOpenAi) {
    return context.hasOpenAiChatGptOAuth
      ? "no codex credential in the Pi store (found 'openai' API Sign in with ChatGPT OAuth without wham/usage claims; also run /login openai-codex in Pi for subscription quota)"
      : "no codex credential in the Pi store (found 'openai' API; run /login openai-codex in Pi for subscription quota)";
  }
  return `no ${family} credential in the Pi store`;
}

/**
 * @param {{ sourceKind?: string }} credential
 * @returns {string}
 */
function expiredTokenName(credential) {
  if (credential.sourceKind === "claude-code") return "Claude Code token";
  if (credential.sourceKind === "codex-cli") return "Codex CLI token";
  return "Pi token";
}

/**
 * @param {{ sourceKind?: string }} credential
 * @returns {string}
 */
function refreshHint(credential) {
  if (credential.sourceKind === "claude-code") return "run `claude` once to refresh it";
  if (credential.sourceKind === "codex-cli") return "run `codex` once to refresh it";
  return "use that provider in Pi to refresh it";
}

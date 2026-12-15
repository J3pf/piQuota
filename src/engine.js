/**
 * Quota collection engine.
 *
 * Loads Pi credentials (read-only), asks each provider for its windows and
 * returns one normalized report. Providers never throw: a failure becomes a
 * degraded result with an actionable message.
 */

import {
  checkFreshness,
  LABEL_BY_FAMILY,
  loadCodexCliCredential,
  loadPiCredentials,
  normalizeCodexSourceMode,
  resolveAuthPaths,
} from "./auth/pi-auth.js";
import { loadAgyCredential, resolveAgySource } from "./auth/agy-auth.js";
import { loadClaudeCodeCredential } from "./auth/claude-code-auth.js";
import { redact } from "./http.js";
import { degradedResult, displayIdentity, selectPrimaryWindow } from "./model.js";
import { backoffState, clearBackoff, isAuthFailure, isThrottled, recordBackoff, retryAfterFromError } from "./providers/backoff.js";
import { fetchQuota as fetchClaude } from "./providers/claude.js";
import { fetchQuota as fetchCodex } from "./providers/codex.js";
import { fetchQuota as fetchAntigravity } from "./providers/antigravity.js";
import { fetchQuota as fetchAntigravityAgy } from "./providers/antigravity-agy.js";
import { fetchQuota as fetchOpenCodeGo } from "./providers/opencode-go.js";
import { fetchQuota as fetchCopilot } from "./providers/copilot.js";
import { fetchQuota as fetchOpenRouter } from "./providers/openrouter.js";
import { fetchQuota as fetchGithubActions } from "./providers/github-actions.js";

/** Canonical family order used by every surface. */
export const FAMILIES = ["claude", "codex", "antigravity", "opencode-go", "github-actions"];

/**
 * Return the ordered families enabled for a run.
 *
 * GitHub Actions joins a default family list only when the env flag is truthy.
 * A positional family selection sets `explicit` to record user consent directly,
 * independent of whether the requested array has been copied or transformed.
 *
 * @param {{ env?: Record<string, string | undefined>, requested?: string[], explicit?: boolean }} [input]
 * @returns {string[]}
 */
export function enabledFamilies(input = {}) {
  const env = input.env ?? process.env;
  const requested = input.requested;
  const families = requested ?? FAMILIES;
  const explicit = input.explicit ?? false;
  const includeGithubActions = isTruthyFlag(env.PI_QUOTA_GITHUB_ACTIONS) || explicit;
  return families.filter((family) => family !== "github-actions" || includeGithubActions);
}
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
 * Pick the Claude credential set for this run.
 *
 * @param {{
 *   credentials: import("./auth/pi-auth.js").PiCredential[],
 *   env: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 *   claudeCodePaths?: string[] | null,
 *   now?: number,
 * }} input
 * @returns {{
 *   credentials: import("./auth/pi-auth.js").PiCredential[],
 *   fallbackCredentials: import("./auth/pi-auth.js").PiCredential[],
 *   mode: string,
 *   unavailable: string | null,
 *   claudeCodePaths: string[],
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 * }}
 */
export function resolveClaudeCredentials(input) {
  const mode = normalizeClaudeSourceMode(input.env.PI_QUOTA_CLAUDE_SOURCE);
  const fromPi = input.credentials.filter((credential) => credential.family === "claude");
  const claudeCodePaths = input.claudeCodePaths === undefined ? undefined : input.claudeCodePaths;

  if (mode === "pi") {
    return {
      credentials: fromPi,
      fallbackCredentials: [],
      mode,
      unavailable: null,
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
    now: input.now,
    recoverStaleLock: isTruthyFlag(input.env.PI_QUOTA_RECOVER_STALE_LOCK),
  });

  if (claudeCode.ok) {
    return {
      credentials: [claudeCode.credential],
      fallbackCredentials: mode === "auto" ? fromPi : [],
      mode: "claude-code",
      unavailable: null,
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
      claudeCodePaths: claudeCode.paths,
      recoveredLock: claudeCode.recoveredLock ?? null,
      staleLock: claudeCode.staleLock ?? null,
    };
  }
  return {
    credentials: fromPi,
    fallbackCredentials: [],
    mode: "pi",
    unavailable: null,
    claudeCodePaths: claudeCode.paths,
    recoveredLock: claudeCode.recoveredLock ?? null,
    staleLock: claudeCode.staleLock ?? null,
  };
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

  // Multi-source families (Claude Code CLI, Codex CLI, Antigravity `agy` CLI)
  // are resolved before the per-family loop only when their family is requested.
  const claude = families.includes("claude")
    ? resolveClaudeCredentials({
        credentials: loaded.credentials,
        env,
        home: options.home,
        platform: options.platform,
        usersRoot: options.usersRoot,
        claudeCodePaths: options.claudeCodePaths,
        now: options.now,
      })
    : {
        credentials: [],
        fallbackCredentials: [],
        mode: normalizeClaudeSourceMode(env.PI_QUOTA_CLAUDE_SOURCE),
        unavailable: null,
        claudeCodePaths: options.claudeCodePaths ?? [],
        recoveredLock: null,
        staleLock: null,
      };

  const codexSource = normalizeCodexSourceMode(env.PI_QUOTA_CODEX_SOURCE);
  const piCodexCredentials = families.includes("codex")
    ? loaded.credentials.filter((credential) => credential.family === "codex")
    : [];
  const codexCliFallback =
    families.includes("codex") && codexSource !== "pi"
      ? loadCodexCliCredential({
          env,
          home: options.home,
          paths: options.paths,
          codexAuthPath: options.codexAuthPath,
        })
      : null;

  const antigravitySource = resolveAgySource({ env });
  const piAntigravityCredentials = families.includes("antigravity")
    ? loaded.credentials.filter((credential) => credential.family === "antigravity")
    : [];
  const antigravityCliFallback =
    families.includes("antigravity") && antigravitySource !== "pi"
      ? loadAgyCredential({
          env,
          home: options.home,
          platform: options.platform,
          paths: options.paths,
          binary: options.agyBin,
        })
      : null;

  /**
   * Resolve primary credentials and optional auto-mode fallback credentials for a family.
   *
   * In `auto` mode, active/non-expired native CLI credentials are preferred over
   * expired Pi credentials, and native CLI stores remain available as a runtime
   * fallback whenever Pi returns an authentication/refresh failure. Explicit
   * source pins (`pi`, `claude-code`, `codex-cli`, `agy`) never fall back.
   *
   * @param {string} family
   * @returns {{ credentials: import("./auth/pi-auth.js").PiCredential[], fallbacks: import("./auth/pi-auth.js").PiCredential[] }}
   */
  const credentialPlanFor = (family) => {
    if (family === "claude") {
      return { credentials: claude.credentials, fallbacks: claude.fallbackCredentials ?? [] };
    }
    if (family === "codex") {
      if (codexSource === "pi") return { credentials: piCodexCredentials, fallbacks: [] };
      if (codexSource === "codex-cli") return { credentials: codexCliFallback ? [codexCliFallback] : [], fallbacks: [] };
      if (piCodexCredentials.length === 0) {
        return { credentials: codexCliFallback ? [codexCliFallback] : [], fallbacks: [] };
      }
      if (!codexCliFallback) return { credentials: piCodexCredentials, fallbacks: [] };
      const piHasFresh = piCodexCredentials.some((credential) => checkFreshness(credential, now).fresh);
      const cliIsFresh = checkFreshness(codexCliFallback, now).fresh;
      if (!piHasFresh && cliIsFresh) {
        return { credentials: [codexCliFallback], fallbacks: [] };
      }
      return { credentials: piCodexCredentials, fallbacks: [codexCliFallback] };
    }
    if (family === "antigravity") {
      // Explicit source pins never cross over.
      if (antigravitySource === "pi") return { credentials: piAntigravityCredentials, fallbacks: [] };
      if (antigravitySource === "agy") {
        return { credentials: antigravityCliFallback ? [antigravityCliFallback] : [], fallbacks: [] };
      }
      if (piAntigravityCredentials.length === 0) {
        return { credentials: antigravityCliFallback ? [antigravityCliFallback] : [], fallbacks: [] };
      }
      if (!antigravityCliFallback) return { credentials: piAntigravityCredentials, fallbacks: [] };
      const piCanRun = piAntigravityCredentials.some(
        (credential) => checkFreshness(credential, now).fresh || (Boolean(credential.refresh) && options.refresh !== false),
      );
      if (!piCanRun) {
        return { credentials: [antigravityCliFallback], fallbacks: [] };
      }
      return { credentials: piAntigravityCredentials, fallbacks: [antigravityCliFallback] };
    }
    if (family === "github-actions") return { credentials: [GH_CLI_CREDENTIAL], fallbacks: [] };
    return {
      credentials: loaded.credentials.filter((credential) => credential.family === family),
      fallbacks: [],
    };
  };

  /** @type {Record<string, import("./model.js").QuotaResult[]>} */
  const byFamily = {};
  /** @type {string[]} */
  const warnings = [...loaded.warnings];
  if (claude.recoveredLock) {
    warnings.push(
      `claude: removed abandoned OAuth refresh lock (${Math.round((claude.recoveredLock.ageMs ?? 0) / 1000)}s old) at ${claude.recoveredLock.lockPath}`,
    );
  } else if (claude.staleLock) {
    warnings.push(
      `claude: detected abandoned OAuth refresh lock (${Math.round((claude.staleLock.ageMs ?? 0) / 1000)}s old) at ${claude.staleLock.lockPath}; set PI_QUOTA_RECOVER_STALE_LOCK=1 or remove the directory manually`,
    );
  }
  /** @type {Record<string, string[]>} */
  const familyWarnings = {};

  const hasOpenAi = loaded.rawProviders?.includes("openai") || Boolean(env.OPENAI_API_KEY);
  const hasOpenAiChatGptOAuth = Boolean(loaded.hasOpenAiChatGptOAuth);

  await Promise.all(
    families.map(async (family) => {
      const { credentials, fallbacks } = credentialPlanFor(family);
      if (credentials.length === 0) {
        // `notConfigured` is stated rather than inferred: the message now names a
        // second source, and every renderer keys off this flag to avoid painting a
        // failure icon for a provider the user simply does not use.
        byFamily[family] = [
          degradedResult({
            family,
            label: LABEL_BY_FAMILY[family] ?? family,
            error:
              claude.unavailable && family === "claude"
                ? claude.unavailable
                : missingCredentialMessage(family, { hasOpenAi, hasOpenAiChatGptOAuth, codexSource }),
            notConfigured: true,
            source: loaded.paths[0] ?? resolveAuthPaths({ env, home: options.home })[0] ?? "~/.pi/agent/auth.json",
            now,
          }),
        ];
        return;
      }

      // A family that is currently throttled is skipped entirely, so the
      // caller's sticky layer can republish the previous good snapshot instead
      // of adding more pressure to a rate-limited endpoint.
      //
      // Authentication failures supersede throttling: if any credential for this
      // family is already known to be expired, waiting out a rate limit is useless
      // and misleading. We clear backoff immediately so the auth failure surfaces.
      const isRefreshable = (credential) =>
        (family === "antigravity" && credential.sourceKind !== "agy-cli" && Boolean(credential.refresh) && options.refresh !== false) ||
        (family === "copilot" && Boolean(credential.refresh));
      const hasExpiredToken = credentials.some((credential) => {
        if (isRefreshable(credential)) return false;
        const freshness = checkFreshness(credential, now);
        return !freshness.fresh;
      });
      if (hasExpiredToken || options.force) {
        clearBackoff(family, { env, home: options.home });
      }

      const throttle = backoffState(family, { now, env, home: options.home });
      if (throttle.active && !options.force) {
        const pausedExpiresInMin = isRefreshable(credentials[0])
          ? null
          : checkFreshness(credentials[0], now).expiresInMin;
        byFamily[family] = [
          degradedResult({
            family,
            label: LABEL_BY_FAMILY[family] ?? family,
            // Keep the identity visible while paused: "unknown" on screen is
            // worse than a stale-but-labelled account.
            account: displayIdentity(credentials[0]),
            error: `backing off after a throttle: next attempt in ${throttle.secondsLeft}s`,
            source: credentials[0].source,
            now,
            expiresInMin: pausedExpiresInMin,
          }),
        ];
        return;
      }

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
              now,
              expiresInMin: freshness.expiresInMin,
            }),
            warnings: credWarnings,
          };
        }
      };

      /** @type {import("./model.js").QuotaResult[]} */
      const results = [];
      const familyWarnList = [];
      let fallbackConsumed = false;
      for (const credential of credentials) {
        let outcome = await executeCredential(credential);

        if (!outcome.result.ok && isAuthFailure(outcome.result.error) && fallbacks.length > 0 && !fallbackConsumed) {
          for (const fallback of fallbacks) {
            // Skip identical access tokens to avoid a duplicate failing request.
            if (credential.access && fallback.access && credential.access === fallback.access) continue;
            const fallbackOutcome = await executeCredential(fallback);
            if (fallbackOutcome.result.ok) {
              outcome = fallbackOutcome;
              fallbackConsumed = true;
              break;
            }
          }
        }

        familyWarnList.push(...outcome.warnings);
        if (isThrottled(outcome.result.error)) {
          const seconds = recordBackoff(family, {
            retryAfterSec: retryAfterFromError(outcome.result.error),
            now,
            env,
            home: options.home,
          }).seconds;
          familyWarnList.push(`${family}: throttled upstream; pausing that family for ${seconds}s`);
        } else if (outcome.result.ok || isAuthFailure(outcome.result.error)) {
          clearBackoff(family, { env, home: options.home });
        }
        results.push(outcome.result);
      }
      byFamily[family] = results;
      familyWarnings[family] = familyWarnList;
    }),
  );

  for (const family of families) {
    if (familyWarnings[family]) {
      warnings.push(...familyWarnings[family]);
    }
  }

  const providers = families.flatMap((family) => byFamily[family] ?? []);

  // Stamp the primary window so the terminal, the Pi TUI and external JSON
  // consumers all agree on which window represents a provider, with no duplicated rules.
  for (const provider of providers) {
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
    claudeSource: { mode: claude.mode, paths: claude.claudeCodePaths, unavailable: claude.unavailable },
    warnings,
    providers,
    byFamily,
  };
}

/**
 * @param {string} family
 * @param {{ hasOpenAi?: boolean, hasOpenAiChatGptOAuth?: boolean, codexSource?: string }} [context]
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
    return "no Codex CLI credential found in ~/.codex/auth.json (run `codex` once to sign in)";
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

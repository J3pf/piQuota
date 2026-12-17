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
import {
  CLAUDE_SOURCE_MODES,
  loadClaudeCodeCredentialAsync,
  normalizeClaudeSourceMode,
} from "./auth/claude-code-auth.js";
import { redact } from "./http.js";
import {
  computeWindowPace,
  degradedResult,
  displayIdentity,
  isTruthyFlag,
  selectPrimaryWindow,
} from "./model.js";
import {
  backoffKey,
  backoffState,
  clearBackoff,
  createBackoffSnapshot,
  isAuthFailure,
  isThrottled,
  recordBackoff,
  retryAfterFromError,
} from "./providers/backoff.js";
import { errorKind } from "./providers/error-kind.js";
import { readStatuslineSnapshot } from "./statusline/ingest.js";

import { FAMILIES, enabledFamilies } from "./families.js";

export { CLAUDE_SOURCE_MODES, FAMILIES, enabledFamilies, normalizeClaudeSourceMode };
const GH_CLI_CREDENTIAL = {
  family: "github-actions",
  label: "GitHub Actions",
  source: "gh CLI",
  identity: "GitHub CLI",
  expiresAtMs: null,
};

/**
 * @param {{
 *   mode: "auto" | "claude-code" | "pi",
 *   fromPi: import("./auth/pi-auth.js").PiCredential[],
 *   claudeCode: Awaited<ReturnType<typeof loadClaudeCodeCredentialAsync>>,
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

  const storeExisted = claudeCode.storeFound ?? claudeCode.paths.length > 0;

  if (mode === "claude-code") {
    return {
      credentials: [],
      fallbackCredentials: [],
      mode,
      unavailable: claudeCode.error,
      notConfigured: !storeExisted,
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

  // When a Claude Code store actually existed (file on disk or macOS Keychain
  // item) but failed to load (corrupt JSON, empty token, Keychain timeout, etc.)
  // and Pi has no Claude entry, preserve the real Claude Code error instead of
  // hiding it behind a generic notConfigured.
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
 * Resolve the Claude credential set asynchronously using non-blocking macOS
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

/** @type {Record<string, () => Promise<{ fetchQuota: (credential: any, options?: any) => Promise<import("./model.js").QuotaResult> }>>} */
const PROVIDER_LOADERS = {
  claude: () => import("./providers/claude.js"),
  codex: () => import("./providers/codex.js"),
  antigravity: () => import("./providers/antigravity.js"),
  "agy-cli": () => import("./providers/antigravity-agy.js"),
  "opencode-go": () => import("./providers/opencode-go.js"),
  copilot: () => import("./providers/copilot.js"),
  openrouter: () => import("./providers/openrouter.js"),
  "github-actions": () => import("./providers/github-actions.js"),
};

/** @type {Map<string, Promise<(credential: any, options?: any) => Promise<import("./model.js").QuotaResult>>>} */
const loadedProviders = new Map();

/**
 * Lazily resolve and cache the fetcher for one credential so single-family or
 * subset runs avoid parsing unused provider/browser modules.
 *
 * @param {any} credential
 * @returns {Promise<(credential: any, options?: any) => Promise<import("./model.js").QuotaResult>>}
 */
function resolveProviderFetch(credential) {
  const key = credential.sourceKind === "agy-cli" ? "agy-cli" : credential.family;
  let pending = loadedProviders.get(key);
  if (!pending) {
    const load = PROVIDER_LOADERS[key];
    if (!load) {
      return Promise.reject(new Error(`unsupported provider family: ${key}`));
    }
    pending = load().then(
      (mod) => mod.fetchQuota,
      (error) => {
        loadedProviders.delete(key);
        throw error;
      },
    );
    loadedProviders.set(key, pending);
  }
  return pending;
}

/**
 * Whether a credential's access token can be refreshed or does not depend on
 * short-lived access-token expiry for quota polling.
 *
 * @param {string} family
 * @param {import("./auth/pi-auth.js").PiCredential} credential
 * @param {{ refresh?: boolean }} options
 * @returns {boolean}
 */
function isRefreshableCredential(family, credential, options) {
  return (
    (family === "antigravity" &&
      credential.sourceKind !== "agy-cli" &&
      Boolean(credential.refresh) &&
      options.refresh !== false) ||
    (family === "copilot" && Boolean(credential.refresh))
  );
}

/**
 * Read source-scoped backoff plus legacy bare-family backoff (for backward
 * compatibility with callers/tests that record bare family keys).
 *
 * @param {string} family
 * @param {string | undefined} sourceKind
 * @param {{
 *   now: number,
 *   env: Record<string, string | undefined>,
 *   home?: string,
 *   backoffSnapshot?: ReturnType<typeof createBackoffSnapshot>,
 * }} context
 */
function inspectCredentialBackoff(family, sourceKind, context) {
  const { now, env, home, backoffSnapshot } = context;
  const scopedKey = backoffKey(family, sourceKind);
  const hasScoped = scopedKey !== family;
  const scoped = backoffState(scopedKey, { now, env, home, snapshot: backoffSnapshot });
  const legacy = hasScoped ? backoffState(family, { now, env, home, snapshot: backoffSnapshot }) : null;
  let active = null;
  if (scoped.active) active = scoped;
  if (legacy?.active && (!active || (legacy.untilMs ?? 0) > (active.untilMs ?? 0))) {
    active = legacy;
  }
  const clear = () => {
    if (scoped.untilMs !== null) {
      clearBackoff(scopedKey, { env, home });
    }
    if (hasScoped && legacy !== null && legacy.untilMs !== null) {
      clearBackoff(family, { env, home });
    }
  };
  return { scopedKey, active, clear };
}

/**
 * Create a per-family backoff aggregator so concurrent sibling credentials
 * sharing a `sourceKind` never clobber a 429 throttle recorded by a sibling.
 *
 * @param {string} family
 * @param {{ now: number, env: Record<string, string | undefined>, home?: string }} context
 */
function createBackoffCoordinator(family, context) {
  /** @type {Map<string, {
   *   throttled: boolean,
   *   retryAfterSec: number | null,
   *   shouldClear: boolean,
   *   clear: () => void,
   *   throttleWarnings: Array<{ fallbackLabel?: string }>,
   * }>} */
  const actions = new Map();

  /** @param {{ scopedKey: string, clear: () => void }} backoffInfo */
  const getAction = (backoffInfo) => {
    let action = actions.get(backoffInfo.scopedKey);
    if (!action) {
      action = {
        throttled: false,
        retryAfterSec: null,
        shouldClear: false,
        clear: backoffInfo.clear,
        throttleWarnings: [],
      };
      actions.set(backoffInfo.scopedKey, action);
    }
    return action;
  };

  return {
    /** @param {{ scopedKey: string, clear: () => void }} backoffInfo */
    noteClear(backoffInfo) {
      getAction(backoffInfo).shouldClear = true;
    },
    /**
     * @param {{ scopedKey: string, clear: () => void }} backoffInfo
     * @param {number | null} retryAfterSec
     * @param {string} [fallbackLabel]
     */
    noteThrottle(backoffInfo, retryAfterSec, fallbackLabel) {
      const action = getAction(backoffInfo);
      action.throttled = true;
      if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        action.retryAfterSec =
          action.retryAfterSec === null ? retryAfterSec : Math.max(action.retryAfterSec, retryAfterSec);
      }
      action.throttleWarnings.push({ fallbackLabel });
    },
    /** @param {string[]} familyWarnList */
    commit(familyWarnList) {
      for (const [scopedKey, action] of actions) {
        if (action.throttled) {
          const { seconds } = recordBackoff(scopedKey, {
            retryAfterSec: action.retryAfterSec,
            now: context.now,
            env: context.env,
            home: context.home,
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
    },
  };
}

/**
 * Resolve per-family credentials, statusline short-circuit, and lazy fallback
 * resolvers inside the family's own worker so async macOS Keychain reads never
 * stall sibling providers.
 *
 * @param {string} family
 * @param {{
 *   loaded: import("./auth/pi-auth.js").PiAuthLoadResult,
 *   env: Record<string, string | undefined>,
 *   options: Record<string, any>,
 *   now: number,
 *   canReadStatusline: boolean,
 *   claudeSource: { mode: string, paths: string[], unavailable: string | null },
 *   codexSource: "auto" | "codex-cli" | "pi",
 *   familyWarnList: string[],
 * }} context
 */
async function resolveFamilyCredentials(family, context) {
  const { loaded, env, options, now, canReadStatusline, claudeSource, codexSource, familyWarnList } = context;

  /** @type {import("./auth/pi-auth.js").PiCredential[]} */
  let credentials = [];
  /** @type {(() => import("./auth/pi-auth.js").PiCredential[]) | null} */
  let resolveFallbacks = null;
  /** @type {string | null} */
  let unavailableError = null;
  let missingNotConfigured = true;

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
        return { snapshot };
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
        return { snapshot };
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

  return { snapshot: null, credentials, resolveFallbacks, unavailableError, missingNotConfigured };
}

/**
 * Execute a single credential fetch and return its result plus any expiry
 * warnings without mutating family-level state.
 *
 * @param {string} family
 * @param {import("./auth/pi-auth.js").PiCredential} credential
 * @param {{ now: number, env: Record<string, string | undefined>, options: Record<string, any> }} context
 */
async function executeSingleCredential(family, credential, context) {
  const { now, env, options } = context;
  const freshness = checkFreshness(credential, now);
  const refreshable = isRefreshableCredential(family, credential, options);
  /** @type {string[]} */
  const credWarnings = [];
  if (!freshness.fresh && !refreshable) {
    credWarnings.push(
      `${family}: the ${expiredTokenName(credential)} expired ${Math.abs(freshness.expiresInMin ?? 0)}m ago; ${refreshHint(credential)}`,
    );
  }
  const fetchQuota = await resolveProviderFetch(credential);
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
    if (refreshable && typeof result.expiresInMin === "number" && result.expiresInMin < 0) {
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
}

/**
 * Try fallback credentials after a primary failure (or active backoff on a
 * source whose fallback policy applies on throttle, e.g. `agy-cli` in `auto` mode).
 *
 * @param {string} family
 * @param {import("./auth/pi-auth.js").PiCredential} credential
 * @param {import("./auth/pi-auth.js").PiCredential[]} credentials
 * @param {{ result: import("./model.js").QuotaResult, warnings: string[] }} initialOutcome
 * @param {(() => import("./auth/pi-auth.js").PiCredential[]) | null} resolveFallbacks
 * @param {{
 *   now: number,
 *   env: Record<string, string | undefined>,
 *   options: Record<string, any>,
 *   bypassBackoff: boolean,
 *   backoffSnapshot?: ReturnType<typeof createBackoffSnapshot>,
 *   claudeSource: { mode: string, paths: string[], unavailable: string | null },
 *   claimedFallbacks: Set<string>,
 *   backoffCoordinator: ReturnType<typeof createBackoffCoordinator>,
 *   credWarnList: string[],
 * }} context
 */
async function runFallbackChain(family, credential, credentials, initialOutcome, resolveFallbacks, context) {
  const { now, env, options, bypassBackoff, backoffSnapshot, claudeSource, claimedFallbacks, backoffCoordinator, credWarnList } = context;
  let outcome = initialOutcome;
  const candidateFallbacks = resolveFallbacks ? resolveFallbacks() : [];
  /** @type {string[]} */
  const fallbackFailureNotes = [];

  for (const fallback of candidateFallbacks) {
    // Skip identical access tokens, exact same store+identity, any account
    // already represented by another primary credential, or any fallback
    // already claimed by another sibling credential.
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

    const fbBackoff = inspectCredentialBackoff(family, fallback.sourceKind, {
      now,
      env,
      home: options.home,
      backoffSnapshot,
    });
    const fbExpired = !isRefreshableCredential(family, fallback, options) && !checkFreshness(fallback, now).fresh;
    if (fbExpired || bypassBackoff) {
      backoffCoordinator.noteClear(fbBackoff);
    } else if (fbBackoff.active) {
      fallbackFailureNotes.push(
        `${fallback.sourceKind ?? "fallback"} backing off (${fbBackoff.active.secondsLeft}s left)`,
      );
      continue;
    }

    const fallbackOutcome = await executeSingleCredential(family, fallback, { now, env, options });
    if (fallbackOutcome.result.ok) {
      backoffCoordinator.noteClear(fbBackoff);
      outcome = fallbackOutcome;
      if (family === "claude" && fallback.sourceKind) {
        claudeSource.mode = fallback.sourceKind;
      }
      fallbackFailureNotes.length = 0;
      break;
    }

    if (isThrottled(fallbackOutcome.result.error)) {
      backoffCoordinator.noteThrottle(
        fbBackoff,
        retryAfterFromError(fallbackOutcome.result.error),
        fallback.sourceKind ?? fallback.source,
      );
      fallbackFailureNotes.push(`${fallback.sourceKind ?? "fallback"}: ${fallbackOutcome.result.error}`);
    } else {
      if (isAuthFailure(fallbackOutcome.result.error)) {
        backoffCoordinator.noteClear(fbBackoff);
      }
      fallbackFailureNotes.push(`${fallback.sourceKind ?? "fallback"}: ${fallbackOutcome.result.error ?? "failed"}`);
    }
  }

  if (!outcome.result.ok && fallbackFailureNotes.length > 0) {
    credWarnList.push(`${family}: fallback failed (${fallbackFailureNotes.join("; ")})`);
  }
  return outcome;
}

/**
 * Collect quota for a single family, coordinating backoff, primary fetches,
 * and source fallbacks.
 *
 * @param {string} family
 * @param {{
 *   loaded: import("./auth/pi-auth.js").PiAuthLoadResult,
 *   env: Record<string, string | undefined>,
 *   options: Record<string, any>,
 *   now: number,
 *   bypassBackoff: boolean,
 *   backoffSnapshot: ReturnType<typeof createBackoffSnapshot>,
 *   canReadStatusline: boolean,
 *   claudeSource: { mode: string, paths: string[], unavailable: string | null },
 *   hasOpenAi: boolean,
 *   hasOpenAiChatGptOAuth: boolean,
 *   codexSource: "auto" | "codex-cli" | "pi",
 *   codexAuthDisplayPath: string,
 * }} context
 * @returns {Promise<{ results: import("./model.js").QuotaResult[], warnings: string[] }>}
 */
async function collectFamily(family, context) {
  const { loaded, env, options, now, bypassBackoff, backoffSnapshot, claudeSource, hasOpenAi, hasOpenAiChatGptOAuth, codexSource, codexAuthDisplayPath } = context;
  /** @type {string[]} */
  const familyWarnList = [];

  const resolved = await resolveFamilyCredentials(family, { ...context, familyWarnList });
  if (resolved.snapshot) {
    return { results: [resolved.snapshot], warnings: familyWarnList };
  }

  const { credentials, resolveFallbacks, unavailableError, missingNotConfigured } = resolved;
  if (credentials.length === 0) {
    // `notConfigured` is stated rather than inferred: the message now names a
    // second source, and every renderer keys off this flag to avoid painting a
    // failure icon for a provider the user simply does not use.
    return {
      results: [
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
      ],
      warnings: familyWarnList,
    };
  }

  /** @type {Set<string>} */
  const claimedFallbacks = new Set();
  const backoffCoordinator = createBackoffCoordinator(family, { now, env, home: options.home });

  const outcomes = await Promise.all(
    credentials.map(async (credential) => {
      /** @type {string[]} */
      const credWarnList = [];
      const backoff = inspectCredentialBackoff(family, credential.sourceKind, {
        now,
        env,
        home: options.home,
        backoffSnapshot,
      });
      const refreshable = isRefreshableCredential(family, credential, options);
      const isExpired = !refreshable && !checkFreshness(credential, now).fresh;

      // Authentication failures supersede throttling: if this credential is
      // already known to be expired, clear backoff so the auth failure
      // surfaces instead of hiding behind a pause.
      if (isExpired || bypassBackoff) {
        backoffCoordinator.noteClear(backoff);
      } else if (backoff.active) {
        const pausedExpiresInMin = refreshable ? null : checkFreshness(credential, now).expiresInMin;
        const pausedOutcome = {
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
          warnings: [],
        };
        if (credential.sourceKind === "agy-cli" && resolveFallbacks) {
          const fallbackOutcome = await runFallbackChain(family, credential, credentials, pausedOutcome, resolveFallbacks, {
            now,
            env,
            options,
            bypassBackoff,
            backoffSnapshot,
            claudeSource,
            claimedFallbacks,
            backoffCoordinator,
            credWarnList,
          });
          return {
            result: fallbackOutcome.result,
            warnings: [...fallbackOutcome.warnings, ...credWarnList],
          };
        }
        return { result: pausedOutcome.result, warnings: credWarnList };
      }

      let outcome = await executeSingleCredential(family, credential, { now, env, options });

      if (!outcome.result.ok && (isAuthFailure(outcome.result.error) || credential.sourceKind === "agy-cli")) {
        if (isAuthFailure(outcome.result.error)) {
          backoffCoordinator.noteClear(backoff);
        } else if (isThrottled(outcome.result.error)) {
          backoffCoordinator.noteThrottle(backoff, retryAfterFromError(outcome.result.error));
        }
        outcome = await runFallbackChain(family, credential, credentials, outcome, resolveFallbacks, {
          now,
          env,
          options,
          bypassBackoff,
          backoffSnapshot,
          claudeSource,
          claimedFallbacks,
          backoffCoordinator,
          credWarnList,
        });
      } else if (isThrottled(outcome.result.error)) {
        backoffCoordinator.noteThrottle(backoff, retryAfterFromError(outcome.result.error));
      } else if (outcome.result.ok) {
        backoffCoordinator.noteClear(backoff);
      }

      return {
        result: outcome.result,
        warnings: [...outcome.warnings, ...credWarnList],
      };
    }),
  );

  backoffCoordinator.commit(familyWarnList);
  for (const entry of outcomes) {
    familyWarnList.push(...entry.warnings);
  }
  return {
    results: outcomes.map((entry) => entry.result),
    warnings: familyWarnList,
  };
}

/**
 * Per-run incident lookup coordinator that overlaps public Statuspage.io
 * probes with slower sibling families while deduplicating shared status URLs
 * (e.g. `copilot` and `github-actions`).
 *
 * @param {{ now: number, env: Record<string, string | undefined>, options: Record<string, any> }} context
 */
function createIncidentLookupCoordinator({ now, env, options }) {
  /** @type {Promise<typeof import("./providers/incidents.js")> | null} */
  let modPromise = null;
  /** @type {Map<string, Promise<import("./model.js").ProviderIncident | null>>} */
  const inFlightByUrl = new Map();
  const incidentTimeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, 4_000)
      : 4_000;

  const loadIncidentsMod = () => {
    if (!modPromise) {
      modPromise = import("./providers/incidents.js");
    }
    return modPromise;
  };

  /**
   * @param {string} family
   * @returns {Promise<import("./model.js").ProviderIncident | null>}
   */
  const lookupFamily = async (family) => {
    try {
      const mod = await loadIncidentsMod();
      const url = mod.incidentEndpointFor(family);
      if (!url) return null;
      let pending = inFlightByUrl.get(url);
      if (!pending) {
        pending = mod
          .checkIncidentsForFamilies([family], {
            now,
            env,
            home: options.home,
            fetchFn: options.fetchFn,
            timeoutMs: incidentTimeoutMs,
          })
          .then(
            (results) => results[family] ?? null,
            () => null,
          );
        inFlightByUrl.set(url, pending);
      }
      const incident = await pending;
      return incident ? { ...incident } : null;
    } catch {
      return null;
    }
  };

  /**
   * @param {string} family
   * @param {import("./model.js").QuotaResult[]} results
   */
  const enrichFamilyResults = async (family, results) => {
    const transient = results.filter((provider) => !provider.ok && errorKind(provider.error) === "transient");
    if (transient.length === 0) return;
    const incident = await lookupFamily(family);
    if (!incident) return;
    for (const provider of transient) {
      provider.providerIncident = { ...incident };
    }
  };

  return { enrichFamilyResults };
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
 *   bypassBackoff?: boolean,
 *   stores?: import("./browser/cookies.js").CookieStore[],
 *   allowBrowser?: boolean,
 *   claudeCodePaths?: string[] | null,
 *   keychainReader?: () => string | null | Promise<string | null>,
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
  const bypassBackoff = options.bypassBackoff ?? options.force === true;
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

  const backoffSnapshot = createBackoffSnapshot({ env, home: options.home });

  const familyContext = {
    loaded,
    env,
    options,
    now,
    bypassBackoff,
    backoffSnapshot,
    canReadStatusline,
    claudeSource,
    hasOpenAi,
    hasOpenAiChatGptOAuth,
    codexSource,
    codexAuthDisplayPath,
  };

  const incidentLookup =
    options.checkIncidents === true ? createIncidentLookupCoordinator({ now, env, options }) : null;

  /** @type {Record<string, import("./model.js").QuotaResult[]>} */
  const byFamily = {};
  /** @type {Record<string, string[]>} */
  const familyWarnings = {};

  await Promise.all(
    families.map(async (family) => {
      const { results, warnings: famWarnings } = await collectFamily(family, familyContext);
      if (incidentLookup) {
        await incidentLookup.enrichFamilyResults(family, results);
      }
      byFamily[family] = results;
      familyWarnings[family] = famWarnings;
    }),
  );

  /** @type {string[]} */
  const warnings = [...loaded.warnings];
  for (const family of families) {
    if (familyWarnings[family]) {
      warnings.push(...familyWarnings[family]);
    }
  }

  const providers = families.flatMap((family) => byFamily[family] ?? []);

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

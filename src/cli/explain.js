/**
 * Family aliases, family resolution and diagnostic explain formatting.
 */

import { loadAgyCredential, resolveAgySource } from "../auth/agy-auth.js";
import { describeClaudeCodeSource, normalizeClaudeSourceMode } from "../auth/claude-code-auth.js";
import {
  checkFreshness,
  describeStore,
  loadCodexCliCredential,
  loadPiCredentials,
  normalizeCodexSourceMode,
  resolveAuthPaths,
} from "../auth/pi-auth.js";
import { isSqliteAvailable } from "../browser/cookies.js";
import { describeCache, resolveCachePath } from "../cache.js";
import { ALL_FAMILIES, FAMILY_ALIASES, resolveFamilies } from "../families.js";
import { redact } from "../http.js";
import { resolveCookie } from "../opencode/session.js";
import { readBackoff, resolveBackoffPath } from "../providers/backoff.js";

export { FAMILY_ALIASES, resolveFamilies };

const OPENCODE_PRIMARY_ENDPOINT = "GET https://opencode.ai/zen/go/v1/usage (Bearer API key)";

/**
 * Recursively redact every string leaf in a JSON-compatible diagnostic object
 * so emails, tokens, or secrets embedded in WSL/Entra paths or env values never
 * leak into `--explain` or `--explain --json`.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function redactDeep(value) {
  if (typeof value === "string") return /** @type {T} */ (redact(value));
  if (Array.isArray(value)) return /** @type {T} */ (value.map((item) => redactDeep(item)));
  if (value && typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = redactDeep(entry);
    }
    return /** @type {T} */ (out);
  }
  return value;
}

/**
 * Collect structured, strictly redacted, offline-only diagnostics for
 * `piquota --explain` and `piquota --explain --json`.
 *
 * Never reads or returns access tokens, refresh tokens, API keys, or cookie
 * values.
 *
 * @param {string[]} families
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 *   paths?: string[],
 *   codexAuthPath?: string | null,
 *   claudeCodePaths?: string[] | null,
 *   agyBin?: string,
 *   now?: number,
 *   cachePath?: string,
 *   backoffPath?: string,
 *   stores?: import("../browser/cookies.js").CookieStore[],
 *   allowBrowser?: boolean,
 *   sqliteAvailable?: boolean,
 * }} [options]
 */
export function explainData(families, options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const storeOptions = {
    env,
    home: options.home,
    platform: options.platform,
    usersRoot: options.usersRoot,
  };
  const paths = options.paths ?? resolveAuthPaths(storeOptions);
  const stores = paths.map((path) => {
    const info = describeStore(path);
    return {
      path,
      exists: info.exists,
      isFile: info.isFile,
      sizeBytes: info.sizeBytes ?? null,
    };
  });

  const loaded = loadPiCredentials({ ...storeOptions, paths });
  const counts = new Map();
  for (const credential of loaded.credentials) counts.set(credential.family, (counts.get(credential.family) ?? 0) + 1);

  // Claude has two sources, and which one is in use is the single most useful
  // diagnostic for a provider that answers 400 or "not configured".
  const claudeCodeRaw = describeClaudeCodeSource({
    ...storeOptions,
    paths: options.claudeCodePaths ?? undefined,
    now,
  });
  const claudePreference = env.PI_QUOTA_CLAUDE_SOURCE ?? "auto";
  const claudeAllowsCli = normalizeClaudeSourceMode(env.PI_QUOTA_CLAUDE_SOURCE) !== "pi";
  if (claudeAllowsCli && claudeCodeRaw.hasAccessToken && (counts.get("claude") ?? 0) === 0) {
    counts.set("claude", 1);
  }

  const codexSource = normalizeCodexSourceMode(env.PI_QUOTA_CODEX_SOURCE);
  const codexCli =
    codexSource !== "pi"
      ? loadCodexCliCredential({
          env,
          home: options.home,
          paths: options.paths,
          codexAuthPath: options.codexAuthPath,
        })
      : null;
  if (codexCli && (counts.get("codex") ?? 0) === 0) counts.set("codex", 1);
  const codexFreshness = codexCli ? checkFreshness(codexCli, now) : null;

  const agySource = resolveAgySource({ env });
  const agyCli =
    agySource !== "pi"
      ? loadAgyCredential({
          env,
          home: options.home,
          platform: options.platform,
          paths: options.paths,
          binary: options.agyBin,
        })
      : null;
  if (agyCli && (counts.get("antigravity") ?? 0) === 0) counts.set("antigravity", 1);

  const hasOpenCodeEnvKey = typeof env.OPENCODE_API_KEY === "string" && env.OPENCODE_API_KEY.trim() !== "";
  if (hasOpenCodeEnvKey && (counts.get("opencode-go") ?? 0) === 0) counts.set("opencode-go", 1);

  /** @type {Record<string, number>} */
  const credentials = {};
  for (const family of ALL_FAMILIES) {
    credentials[family] = counts.get(family) ?? 0;
  }

  const hasOpenCodeKey =
    loaded.credentials.some((c) => c.family === "opencode-go" && Boolean(c.key || c.access)) || hasOpenCodeEnvKey;
  const cookie = resolveCookie({
    env,
    home: options.home,
    stores: options.stores,
    allowBrowser: options.allowBrowser === true,
  });

  const cacheOpts = { env, home: options.home, path: options.cachePath };
  const cachePath = resolveCachePath(cacheOpts);
  const cacheInfo = describeCache(cacheOpts);

  const backoffOpts = { env, home: options.home, path: options.backoffPath };
  const backoffPath = resolveBackoffPath(backoffOpts);
  const backoffMap = readBackoff(backoffOpts);
  const activeBackoffs = Object.entries(backoffMap)
    .filter(([, untilMs]) => typeof untilMs === "number" && untilMs > now)
    .map(([family, untilMs]) => ({
      family,
      remainingSec: Math.round((untilMs - now) / 1000),
      untilIso: new Date(untilMs).toISOString(),
    }));

  const redacted = redactDeep({
    stores,
    credentials,
    sources: {
      claude: {
        preference: claudePreference,
        allowsCli: claudeAllowsCli,
      },
      codex: {
        preference: codexSource,
        envValue: env.PI_QUOTA_CODEX_SOURCE ?? "auto",
        cliStore: codexCli && codexFreshness
          ? {
              source: codexCli.source,
              fresh: codexFreshness.fresh,
              expiresInMin: codexFreshness.expiresInMin,
            }
          : null,
      },
      antigravity: {
        preference: agySource,
        envValue: env.PI_QUOTA_ANTIGRAVITY_SOURCE ?? "auto",
        cli: agyCli
          ? {
              source: agyCli.source,
              note:
                agySource === "both"
                  ? "zero-token /usage, alongside Pi"
                  : agySource === "agy"
                    ? "zero-token /usage, pinned"
                    : "zero-token /usage, preferred in auto; Pi fallback",
            }
          : null,
      },
    },
    claudeCode: {
      ok: claudeCodeRaw.ok,
      path: claudeCodeRaw.path,
      paths: claudeCodeRaw.paths,
      hasAccessToken: claudeCodeRaw.hasAccessToken,
      hasRefreshToken: claudeCodeRaw.hasRefreshToken,
      hasStaleLock: claudeCodeRaw.hasStaleLock,
      lockAgeSec: claudeCodeRaw.lockAgeSec,
      expiresInMin: claudeCodeRaw.expiresInMin,
      plan: claudeCodeRaw.plan,
      error: claudeCodeRaw.error ?? null,
    },
    openCode: {
      hasApiKey: hasOpenCodeKey,
      hasEnvKey: hasOpenCodeEnvKey,
      cookie: {
        found: Boolean(cookie.found),
        origin: cookie.origin ?? null,
        detail: cookie.detail ?? "",
      },
    },
    cache: {
      path: cachePath,
      exists: Boolean(cacheInfo.exists),
      sizeBytes: cacheInfo.sizeBytes ?? null,
    },
    backoff: {
      path: backoffPath,
      active: activeBackoffs,
    },
    sqliteAvailable: options.sqliteAvailable ?? isSqliteAvailable(),
    families: [...families],
    warnings: loaded.warnings,
  });

  return {
    ...redacted,
    openCode: {
      primaryEndpoint: OPENCODE_PRIMARY_ENDPOINT,
      ...redacted.openCode,
    },
  };
}

/**
 * @param {string[]} families
 * @param {Parameters<typeof explainData>[1]} [options]
 * @returns {string[]}
 */
export function explainLines(families, options = {}) {
  const data = explainData(families, options);
  const lines = ["", "Credential resolution:"];
  if (data.stores.length === 0) {
    lines.push("  no Pi auth store found (looked for $PI_AUTH_PATH, ~/.pi/agent/auth.json, /mnt/c/Users/*/.pi/agent/auth.json)");
  }
  for (const store of data.stores) {
    lines.push(`  store  ${store.path}  exists=${store.exists} file=${store.isFile} bytes=${store.sizeBytes ?? "?"}`);
  }

  lines.push(
    "  credentials: " + Object.entries(data.credentials).map(([family, count]) => `${family}=${count}`).join(" "),
  );
  lines.push(
    `  Codex source preference: ${data.sources.codex.preference} (PI_QUOTA_CODEX_SOURCE=${data.sources.codex.envValue})`,
  );
  if (data.sources.codex.cliStore) {
    const cliStore = data.sources.codex.cliStore;
    const expiryLabel =
      cliStore.expiresInMin === null
        ? "expiry unknown"
        : cliStore.fresh
          ? `expires in ${cliStore.expiresInMin}m`
          : `expired ${Math.abs(cliStore.expiresInMin)}m ago`;
    lines.push(
      `  Codex CLI store (${data.sources.codex.preference}): ${cliStore.source} (${expiryLabel}, read-only, refresh_token never read)`,
    );
  }
  lines.push(
    `  Antigravity source preference: ${data.sources.antigravity.preference} (PI_QUOTA_ANTIGRAVITY_SOURCE=${data.sources.antigravity.envValue})`,
  );
  if (data.sources.antigravity.cli) {
    lines.push(
      `  Antigravity CLI (${data.sources.antigravity.preference}): ${data.sources.antigravity.cli.source} (${data.sources.antigravity.cli.note})`,
    );
  }
  lines.push("  fields read from auth.json: type, access, refresh, expires, accountId, projectId, email, key");
  lines.push("  derived from the Codex JWT (payload only): chatgpt_account_id, chatgpt_plan_type, email");

  lines.push(`  opencode-go primary: ${data.openCode.primaryEndpoint}`);
  const cookie = data.openCode.cookie;
  lines.push(
    `  opencode.ai cookie (fallback): ${cookie.found ? `found via ${cookie.origin} (${cookie.detail})` : `not found (${cookie.detail})`}`,
  );
  lines.push("");
  lines.push("Claude source resolution:");
  lines.push(`  preference: ${data.sources.claude.preference} (auto prefers the Claude Code CLI)`);
  lines.push(`  Claude Code store: ${data.claudeCode.path ?? "none found"}`);
  if (data.claudeCode.path) {
    lines.push(
      `    access token: ${data.claudeCode.hasAccessToken ? "yes" : "no"}` +
        ` · refresh token present: ${data.claudeCode.hasRefreshToken ? "yes (never read, never used)" : "no"}` +
        ` · expires in: ${data.claudeCode.expiresInMin === null ? "unknown" : `${data.claudeCode.expiresInMin}m`}` +
        ` · plan: ${data.claudeCode.plan ?? "unknown"}`,
    );
  }
  if (data.claudeCode.hasStaleLock) {
    lines.push(
      `    stale OAuth refresh lock detected (${data.claudeCode.lockAgeSec ?? "?"}s old); set PI_QUOTA_RECOVER_STALE_LOCK=1 or remove .oauth_refresh.lock manually`,
    );
  }
  if (data.claudeCode.error) {
    lines.push(`    ${data.claudeCode.error}`);
  }
  lines.push("  fields read from that store: claudeAiOauth.accessToken, expiresAt, subscriptionType, rateLimitTier");
  lines.push("  never read from that store: the refresh token value, and nothing is ever written back");
  lines.push(`  cache: ${data.cache.path} (${data.cache.exists ? "present" : "absent"})`);
  const activeBackoffs = data.backoff.active.map((entry) => `${entry.family} (${entry.remainingSec}s left)`);
  lines.push(
    `  backoff: ${data.backoff.path} (${activeBackoffs.length > 0 ? `active: ${activeBackoffs.join(", ")}` : "none active"})`,
  );
  lines.push(`  families requested: ${data.families.join(", ")}`);
  for (const warning of data.warnings) lines.push(`  warn: ${warning}`);
  lines.push("");
  return lines;
}

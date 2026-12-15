/**
 * Family aliases, family resolution and diagnostic explain formatting.
 */

import { loadAgyCredential, resolveAgySource } from "../auth/agy-auth.js";
import { describeClaudeCodeSource } from "../auth/claude-code-auth.js";
import {
  checkFreshness,
  describeStore,
  loadCodexCliCredential,
  loadPiCredentials,
  normalizeCodexSourceMode,
  resolveAuthPaths,
} from "../auth/pi-auth.js";
import { describeCache, resolveCachePath } from "../cache.js";
import { FAMILIES } from "../engine.js";
import { redact } from "../http.js";
import { resolveCookie } from "../opencode/session.js";
import { readBackoff, resolveBackoffPath } from "../providers/backoff.js";

export const FAMILY_ALIASES = {
  claude: "claude",
  anthropic: "claude",
  codex: "codex",
  "openai-codex": "codex",
  chatgpt: "codex",
  antigravity: "antigravity",
  google: "antigravity",
  agy: "antigravity",
  "opencode-go": "opencode-go",
  opencode: "opencode-go",
  go: "opencode-go",
  zen: "opencode-go",
  copilot: "copilot",
  "github-copilot": "copilot",
  openrouter: "openrouter",
  or: "openrouter",
  "github-actions": "github-actions",
  gh: "github-actions",
  actions: "github-actions",
};

/**
 * @param {string[]} positionals
 * @returns {{ families: string[], unknown: string[], explicit: boolean }}
 */
export function resolveFamilies(positionals) {
  /** @type {string[]} */
  const families = [];
  /** @type {string[]} */
  const unknown = [];
  for (const positional of positionals) {
    if (positional === "all") continue;
    const family = FAMILY_ALIASES[positional.toLowerCase()];
    if (!family) {
      unknown.push(positional);
      continue;
    }
    if (!families.includes(family)) families.push(family);
  }
  return { families, unknown, explicit: families.length > 0 };
}

/**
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
 * }} [options]
 * @returns {string[]}
 */
export function explainLines(families, options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const storeOptions = {
    env,
    home: options.home,
    platform: options.platform,
    usersRoot: options.usersRoot,
  };
  const paths = options.paths ?? resolveAuthPaths(storeOptions);
  const lines = ["", "Credential resolution:"];
  if (paths.length === 0) {
    lines.push("  no Pi auth store found (looked for $PI_AUTH_PATH, ~/.pi/agent/auth.json, /mnt/c/Users/*/.pi/agent/auth.json)");
  }
  for (const path of paths) {
    const store = describeStore(path);
    lines.push(`  store  ${path}  exists=${store.exists} file=${store.isFile} bytes=${store.sizeBytes ?? "?"}`);
  }

  const loaded = loadPiCredentials({ ...storeOptions, paths });
  const counts = new Map();
  for (const credential of loaded.credentials) counts.set(credential.family, (counts.get(credential.family) ?? 0) + 1);
  // Claude has two sources, and which one is in use is the single most useful
  // diagnostic for a provider that answers 400 or "not configured".
  const claudeCode = describeClaudeCodeSource({
    ...storeOptions,
    paths: options.claudeCodePaths ?? undefined,
    now,
  });
  const claudeAllowsCli = !/^(pi|anthropic|oauth)$/i.test(String(env.PI_QUOTA_CLAUDE_SOURCE ?? "").trim());
  if (claudeAllowsCli && claudeCode.hasAccessToken && (counts.get("claude") ?? 0) === 0) {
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
  const allFamilies = [...FAMILIES, "copilot", "openrouter"];
  lines.push("  credentials: " + allFamilies.map((family) => `${family}=${counts.get(family) ?? 0}`).join(" "));
  lines.push(`  Codex source preference: ${codexSource} (PI_QUOTA_CODEX_SOURCE=${env.PI_QUOTA_CODEX_SOURCE ?? "auto"})`);
  if (codexCli) {
    const freshness = checkFreshness(codexCli, now);
    const expiryLabel =
      freshness.expiresInMin === null
        ? "expiry unknown"
        : freshness.fresh
          ? `expires in ${freshness.expiresInMin}m`
          : `expired ${Math.abs(freshness.expiresInMin)}m ago`;
    lines.push(`  Codex CLI store (${codexSource}): ${codexCli.source} (${expiryLabel}, read-only, refresh_token never read)`);
  }
  lines.push(
    `  Antigravity source preference: ${agySource} (PI_QUOTA_ANTIGRAVITY_SOURCE=${env.PI_QUOTA_ANTIGRAVITY_SOURCE ?? "auto"})`,
  );
  if (agyCli) {
    lines.push(`  Antigravity CLI (${agySource}): ${agyCli.source} (zero-token /usage fallback)`);
  }
  lines.push("  fields read from auth.json: type, access, refresh, expires, accountId, projectId, email, key");
  lines.push("  derived from the Codex JWT (payload only): chatgpt_account_id, chatgpt_plan_type, email");

  const hasOpenCodeKey =
    loaded.credentials.some((c) => c.family === "opencode-go" && Boolean(c.key || c.access)) || hasOpenCodeEnvKey;
  const cookie = resolveCookie({
    env,
    home: options.home,
    stores: options.stores,
    allowBrowser: options.allowBrowser ?? (families.includes("opencode-go") && !hasOpenCodeKey),
  });
  lines.push("  opencode-go primary: GET https://opencode.ai/zen/go/v1/usage (Bearer API key)");
  lines.push(`  opencode.ai cookie (fallback): ${cookie.found ? `found via ${cookie.origin} (${cookie.detail})` : `not found (${cookie.detail})`}`);
  lines.push("");
  lines.push("Claude source resolution:");
  lines.push(`  preference: ${env.PI_QUOTA_CLAUDE_SOURCE ?? "auto"} (auto prefers the Claude Code CLI)`);
  lines.push(`  Claude Code store: ${claudeCode.path ?? "none found"}`);
  if (claudeCode.path) {
    lines.push(
      `    access token: ${claudeCode.hasAccessToken ? "yes" : "no"}` +
        ` · refresh token present: ${claudeCode.hasRefreshToken ? "yes (never read, never used)" : "no"}` +
        ` · expires in: ${claudeCode.expiresInMin === null ? "unknown" : `${claudeCode.expiresInMin}m`}` +
        ` · plan: ${claudeCode.plan ?? "unknown"}`,
    );
  }
  if (claudeCode.hasStaleLock) {
    lines.push(
      `    stale OAuth refresh lock detected (${claudeCode.lockAgeSec ?? "?"}s old); set PI_QUOTA_RECOVER_STALE_LOCK=1 or remove .oauth_refresh.lock manually`,
    );
  }
  if (claudeCode.error) {
    lines.push(`    ${redact(claudeCode.error)}`);
  }
  lines.push("  fields read from that store: claudeAiOauth.accessToken, expiresAt, subscriptionType, rateLimitTier");
  lines.push("  never read from that store: the refresh token value, and nothing is ever written back");
  const cacheOpts = { env, home: options.home, path: options.cachePath };
  lines.push(`  cache: ${resolveCachePath(cacheOpts)} (${describeCache(cacheOpts).exists ? "present" : "absent"})`);
  const backoffOpts = { env, home: options.home, path: options.backoffPath };
  const backoff = readBackoff(backoffOpts);
  const activeBackoffs = Object.entries(backoff)
    .filter(([, untilMs]) => typeof untilMs === "number" && untilMs > now)
    .map(([family, untilMs]) => `${family} (${Math.round((untilMs - now) / 1000)}s left)`);
  lines.push(
    `  backoff: ${resolveBackoffPath(backoffOpts)} (${activeBackoffs.length > 0 ? `active: ${activeBackoffs.join(", ")}` : "none active"})`,
  );
  lines.push(`  families requested: ${families.join(", ")}`);
  for (const warning of loaded.warnings) lines.push(`  warn: ${redact(warning)}`);
  lines.push("");
  return lines;
}

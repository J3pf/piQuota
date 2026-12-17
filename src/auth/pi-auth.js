/**
 * Read-only reader for Pi's provider credential store (`auth.json`).
 *
 * Hard rules enforced by this module:
 *   - open the file with read-only flags and never write, move or chmod it;
 *   - never import, refresh or "sync" tokens back into it;
 *   - never emit token material through logs, errors or JSON output.
 *
 * On WSL the same Pi installation may also exist on the Windows drive. We read
 * both when present and de-duplicate by provider identity so a shared account is
 * never shown twice.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  decodeJwtPayload,
  extractChatGptAccountId,
  extractChatGptPlanType,
  extractEmail,
  extractExpiresAtMs,
} from "./jwt.js";
import { redact } from "../http.js";
import { SECONDS_EPOCH_CEILING } from "../model.js";

/** Pi provider key -> normalized quota family. */
export const FAMILY_BY_PROVIDER = {
  "openai-codex": "codex",
  anthropic: "claude",
  antigravity: "antigravity",
  "opencode-go": "opencode-go",
  "github-copilot": "copilot",
  copilot: "copilot",
  openrouter: "openrouter",
};

/** Display label used by every surface (terminal, Pi TUI, JSON feed). */
export const LABEL_BY_FAMILY = {
  codex: "Codex (Pi)",
  claude: "Claude (Pi)",
  antigravity: "Antigravity (Pi)",
  "opencode-go": "OpenCode Go (Pi)",
  copilot: "GitHub Copilot (Pi)",
  openrouter: "OpenRouter (Pi)",
  "github-actions": "GitHub Actions",
};

const WINDOWS_USERS_ROOT = "/mnt/c/Users";
const MAX_WINDOWS_PROFILES = 40;

/**
 * @typedef {Object} PiCredential
 * @property {string} provider            Raw Pi provider key, e.g. "openai-codex".
 * @property {string} family              Normalized family, e.g. "codex".
 * @property {string} label               Display label, e.g. "Codex (Pi)".
 * @property {string} source              Absolute path the credential came from.
 * @property {"pi" | "claude-code" | "codex-cli" | "agy-cli"} [sourceKind]  Which kind of store produced it.
 * @property {string} identity            Stable per-provider identity (never a token).
 * @property {string} [access]            OAuth access token (memory only).
 * @property {string} [refresh]           OAuth refresh token (memory only).
 * @property {string} [key]               API key (memory only).
 * @property {number | null} expiresAtMs  Epoch milliseconds when known.
 * @property {string | null} accountId
 * @property {string | null} projectId
 * @property {string | null} email
 * @property {string | null} planType
 * @property {"oauth" | "api_key"} kind
 */

/**
 * @typedef {Object} PiAuthLoadResult
 * @property {PiCredential[]} credentials
 * @property {string[]} paths               Store paths that were read.
 * @property {string[]} warnings            Non-fatal issues (already redacted).
 * @property {string[]} rawProviders        Raw top-level provider keys observed across stores.
 * @property {boolean} hasOpenAiChatGptOAuth  True when an `openai` entry uses ChatGPT direct OAuth.
 */

/**
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
function explicitAuthPaths(env) {
  const paths = [];
  for (const key of ["PI_QUOTA_AUTH_PATH", "PI_AUTH_PATH"]) {
    const value = env[key];
    if (value) paths.push(value);
  }
  return paths;
}

/**
 * Windows-side Pi stores reachable from WSL, discovered without spawning cmd.exe.
 *
 * @param {{ platform?: string, usersRoot?: string }} [options]
 * @returns {string[]}
 */
export function discoverWindowsAuthPaths(options = {}) {
  const platform = options.platform ?? process.platform;
  const usersRoot = options.usersRoot ?? WINDOWS_USERS_ROOT;
  if (platform === "win32") return [];

  /** @type {string[]} */
  const found = [];
  let entries = [];
  try {
    entries = readdirSync(usersRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  let scanned = 0;
  for (const entry of entries) {
    if (scanned >= MAX_WINDOWS_PROFILES) break;
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (name === "Default" || name === "Default User" || name === "All Users" || name === "Public") continue;
    scanned += 1;
    const candidate = join(usersRoot, name, ".pi", "agent", "auth.json");
    if (existsSync(candidate)) found.push(candidate);
  }
  return found;
}

/**
 * Candidate store paths, in priority order, without duplicates.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 * }} [options]
 * @returns {string[]}
 */
export function resolveAuthPaths(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const explicit = explicitAuthPaths(env);
  if (explicit.length > 0) return dedupePaths(explicit, { keepMissing: true });

  const candidates = [
    join(home, ".pi", "agent", "auth.json"),
    ...discoverWindowsAuthPaths({ platform: options.platform, usersRoot: options.usersRoot }),
  ];
  return dedupePaths(candidates);
}

/**
 * @param {string[]} paths
 * @param {{ keepMissing?: boolean }} [options]
 * @returns {string[]}
 */
function dedupePaths(paths, options = {}) {
  const keepMissing = options.keepMissing === true;
  const seen = new Set();
  const out = [];
  for (const path of paths) {
    let key = path;
    try {
      key = realpathSync(path);
    } catch (error) {
      const code = /** @type {{ code?: string }} */ (error)?.code;
      if (!keepMissing && (code === "ENOENT" || code === "ENOTDIR")) {
        continue;
      }
      // Keep the unresolved path for explicit overrides or non-ENOENT errors (e.g. EACCES).
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function text(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * @param {unknown} value
 * @returns {number | null} Epoch milliseconds.
 */
function epochMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > SECONDS_EPOCH_CEILING ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return epochMs(asNumber);
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

/**
 * Non-reversible identity fingerprint. Used only for de-duplication.
 *
 * @param {string[]} parts
 * @returns {string}
 */
function fingerprint(parts) {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/**
 * Normalize one raw auth.json entry into a credential.
 *
 * @param {string} provider
 * @param {Record<string, unknown>} raw
 * @param {string} source
 * @returns {PiCredential | null}
 */
export function normalizeCredential(provider, raw, source) {
  const family = FAMILY_BY_PROVIDER[provider];
  if (!family || !raw || typeof raw !== "object") return null;

  const kind = raw.type === "api_key" ? "api_key" : "oauth";
  const access = text(raw.access);
  const rawRefresh = text(raw.refresh);
  const key = text(raw.key);
  if (!access && !rawRefresh && !key) return null;

  const accessPayload = access ? decodeJwtPayload(access) : null;
  const accountId = text(raw.accountId) ?? (accessPayload ? extractChatGptAccountId(accessPayload) : null);
  const email = text(raw.email) ?? (accessPayload ? extractEmail(accessPayload) : null);
  const projectId = text(raw.projectId) ?? text(raw.project_id);
  const planType = text(raw.planType) ?? (accessPayload ? extractChatGptPlanType(accessPayload) : null);
  const expiresAtMs = epochMs(raw.expires) ?? (accessPayload ? extractExpiresAtMs(accessPayload) : null);

  // For Copilot and Antigravity, prefer the stable refresh token over the
  // ephemeral access token so multi-store (Linux + WSL) and alias
  // (`github-copilot` vs `copilot`) entries deduplicate reliably.
  const secretMaterial =
    family === "copilot" || family === "antigravity"
      ? rawRefresh ?? key ?? access ?? ""
      : access ?? key ?? rawRefresh ?? "";
  const identity = accountId ?? email ?? projectId ?? fingerprint([family, secretMaterial]);
  // Anthropic and OpenAI rotate refresh tokens, so piQuota never retains them in memory.
  const refresh = family === "claude" || family === "codex" ? null : rawRefresh;

  return {
    provider,
    family,
    label: LABEL_BY_FAMILY[family],
    source,
    sourceKind: "pi",
    identity,
    access: access ?? undefined,
    refresh: refresh ?? undefined,
    key: key ?? undefined,
    expiresAtMs,
    accountId,
    projectId,
    email,
    planType,
    kind,
  };
}

/**
 * Parse one store file. Never throws.
 *
 * @param {string} path
 * @returns {{
 *   credentials: PiCredential[],
 *   warnings: string[],
 *   rawProviders?: string[],
 *   hasOpenAiChatGptOAuth?: boolean,
 * }}
 */
export function readAuthStore(path) {
  /** @type {PiCredential[]} */
  const credentials = [];
  /** @type {string[]} */
  const warnings = [];

  let raw;
  try {
    raw = readFileSync(path, { encoding: "utf-8", flag: "r" });
  } catch (error) {
    warnings.push(`cannot read ${path}: ${redact(/** @type {{ message?: string }} */ (error)?.message)}`);
    return { credentials, warnings };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnings.push(`cannot parse ${path}: invalid JSON`);
    return { credentials, warnings };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    warnings.push(`cannot use ${path}: expected a JSON object`);
    return { credentials, warnings };
  }

  for (const [provider, entry] of Object.entries(parsed)) {
    if (!FAMILY_BY_PROVIDER[provider]) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      warnings.push(`${path}: ${provider} entry is not an object`);
      continue;
    }
    const credential = normalizeCredential(provider, /** @type {Record<string, unknown>} */ (entry), path);
    if (credential) credentials.push(credential);
  }
  const hasOpenAiChatGptOAuth = Boolean(
    parsed.openai &&
      typeof parsed.openai === "object" &&
      !Array.isArray(parsed.openai) &&
      (parsed.openai.clientId ||
        (Array.isArray(parsed.openai.scopes) && parsed.openai.scopes.includes("chatgpt.tokens.use.direct"))),
  );
  return { credentials, warnings, rawProviders: Object.keys(parsed), hasOpenAiChatGptOAuth };
}

/**
 * Decide whether a duplicate credential for the same `${family}:${identity}`
 * should supersede the previously seen one (preferring fresher expiry).
 *
 * @param {PiCredential} candidate
 * @param {PiCredential} existing
 * @param {number} now
 * @returns {boolean}
 */
function isFresherDuplicate(candidate, existing, now) {
  const candExp = candidate.expiresAtMs ?? null;
  const existExp = existing.expiresAtMs ?? null;
  if (candExp !== null && existExp !== null) {
    return candExp > existExp;
  }
  if (candExp !== null && existExp === null) {
    return candExp > now;
  }
  if (candExp === null && existExp !== null) {
    return existExp <= now;
  }
  return false;
}

/**
 * Load every Pi credential from every resolvable store, de-duplicated.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 *   paths?: string[],
 *   now?: number,
 * }} [options]
 * @returns {PiAuthLoadResult}
 */
export function loadPiCredentials(options = {}) {
  const paths = options.paths ?? resolveAuthPaths(options);
  const now = options.now ?? Date.now();
  /** @type {PiCredential[]} */
  const credentials = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const usedPaths = [];
  /** @type {Map<string, number>} */
  const seenIndex = new Map();
  /** @type {Set<string>} */
  const rawProviders = new Set();
  let hasOpenAiChatGptOAuth = false;

  for (const path of paths) {
    const result = readAuthStore(path);
    warnings.push(...result.warnings);
    if (result.credentials.length > 0) usedPaths.push(path);
    for (const p of result.rawProviders ?? []) rawProviders.add(p);
    if (result.hasOpenAiChatGptOAuth) hasOpenAiChatGptOAuth = true;
    for (const credential of result.credentials) {
      const key = `${credential.family}:${credential.identity}`;
      const existingIdx = seenIndex.get(key);
      if (existingIdx !== undefined) {
        if (isFresherDuplicate(credential, credentials[existingIdx], now)) {
          credentials[existingIdx] = credential;
        }
        continue;
      }
      seenIndex.set(key, credentials.length);
      credentials.push(credential);
    }
  }

  credentials.sort((a, b) => a.family.localeCompare(b.family));
  return { credentials, paths: usedPaths, warnings, rawProviders: Array.from(rawProviders), hasOpenAiChatGptOAuth };
}

/**
 * Codex source selection mode (`PI_QUOTA_CODEX_SOURCE`).
 *
 * `auto` uses Pi's `openai-codex` entry when active, prefers `~/.codex/auth.json`
 * when Pi's entry is missing or expired and the CLI store is fresh, and falls
 * back to the CLI store on auth failure. `pi` and `codex-cli` pin one source.
 */
export const CODEX_SOURCE_MODES = ["auto", "codex-cli", "pi"];

/**
 * @param {unknown} value
 * @returns {"auto" | "codex-cli" | "pi"}
 */
export function normalizeCodexSourceMode(value) {
  const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (mode === "pi") return "pi";
  if (mode === "codex-cli" || mode === "codex" || mode === "cli") return "codex-cli";
  return "auto";
}

/**
 * Resolve the Codex CLI auth file path, honoring `codexAuthPath`,
 * `PI_QUOTA_CODEX_AUTH_PATH`, and `CODEX_HOME`.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   codexAuthPath?: string | null,
 * }} [options]
 * @returns {string}
 */
export function resolveCodexCliAuthPath(options = {}) {
  const env = options.env ?? process.env;
  const explicitPath = options.codexAuthPath ?? text(env.PI_QUOTA_CODEX_AUTH_PATH);
  if (explicitPath) return explicitPath;
  const codexHome = text(env.CODEX_HOME);
  if (codexHome) return join(codexHome, "auth.json");
  return join(options.home ?? homedir(), ".codex", "auth.json");
}

/**
 * Read-only reader for the Codex CLI store (`$CODEX_HOME/auth.json` or `~/.codex/auth.json`).
 *
 * Used in `auto` mode when Pi's own `auth.json` has no `openai-codex` entry, when
 * Pi's token is expired/rejected, or when `PI_QUOTA_CODEX_SOURCE=codex-cli`.
 * Opens with `flag: "r"` and never reads or carries `refresh_token`.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   paths?: string[],
 *   codexAuthPath?: string | null,
 * }} [options]
 * @returns {PiCredential | null}
 */
export function loadCodexCliCredential(options = {}) {
  const env = options.env ?? process.env;
  if (options.codexAuthPath === null || normalizeCodexSourceMode(env.PI_QUOTA_CODEX_SOURCE) === "pi") {
    return null;
  }
  const explicitPath = options.codexAuthPath ?? text(env.PI_QUOTA_CODEX_AUTH_PATH);
  // Keep hermetic unit tests isolated when `options.paths` overrides Pi's store
  // paths without an explicit Codex CLI path.
  if (!explicitPath && Array.isArray(options.paths)) {
    return null;
  }
  const candidatePath = resolveCodexCliAuthPath(options);
  if (!existsSync(candidatePath)) return null;

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(candidatePath, { encoding: "utf-8", flag: "r" }));
  } catch {
    return null;
  }
  const tokens = parsed?.tokens;
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return null;

  const access = text(tokens.access_token);
  if (!access) return null;
  const idToken = text(tokens.id_token);

  const accessPayload = decodeJwtPayload(access);
  let accountId = text(tokens.account_id) ?? extractChatGptAccountId(accessPayload);
  let email = extractEmail(accessPayload);
  let planType = extractChatGptPlanType(accessPayload);
  if (idToken && (!accountId || !email || !planType)) {
    const idPayload = decodeJwtPayload(idToken);
    if (!accountId) accountId = extractChatGptAccountId(idPayload);
    if (!email) email = extractEmail(idPayload);
    if (!planType) planType = extractChatGptPlanType(idPayload);
  }
  const expiresAtMs = extractExpiresAtMs(accessPayload);
  const identity = accountId ?? email ?? fingerprint(["codex", access]);

  return {
    provider: "openai-codex",
    family: "codex",
    label: LABEL_BY_FAMILY.codex,
    source: candidatePath,
    sourceKind: "codex-cli",
    identity,
    access,
    expiresAtMs,
    accountId,
    projectId: null,
    email,
    planType,
    kind: "oauth",
  };
}

/**
 * Signed minutes until token expiration, guaranteed never to return `0`:
 * strictly positive (`>= 1`) when `expiresAtMs > now`, and strictly negative
 * (`<= -1`) when `expiresAtMs <= now`.
 *
 * @param {number | null | undefined} expiresAtMs
 * @param {number} [now]
 * @returns {number | null}
 */
export function expiresInMinutes(expiresAtMs, now = Date.now()) {
  if (typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs)) return null;
  const diffMs = expiresAtMs - now;
  return diffMs > 0
    ? Math.max(1, Math.round(diffMs / 60_000))
    : Math.min(-1, Math.round(diffMs / 60_000));
}

/**
 * Freshness check driven by the stored expiry. Read-only: this module never
 * refreshes, because a rotated refresh token would invalidate Pi's stored copy.
 *
 * @param {PiCredential} credential
 * @param {number} [now]
 * @returns {{ fresh: boolean, expiresAtMs: number | null, expiresInMin: number | null }}
 */
export function checkFreshness(credential, now = Date.now()) {
  const expiresAtMs = credential.expiresAtMs ?? null;
  if (expiresAtMs === null) return { fresh: true, expiresAtMs: null, expiresInMin: null };
  const expiresInMin = expiresInMinutes(expiresAtMs, now);
  return { fresh: expiresAtMs > now, expiresAtMs, expiresInMin };
}

/**
 * Sanity check used by diagnostics: confirm the store exists and is a plain file.
 *
 * @param {string} path
 * @returns {{ exists: boolean, isFile: boolean, sizeBytes: number | null }}
 */
export function describeStore(path) {
  if (!existsSync(path)) return { exists: false, isFile: false, sizeBytes: null };
  try {
    const stats = statSync(path);
    return { exists: true, isFile: stats.isFile(), sizeBytes: stats.size };
  } catch {
    return { exists: true, isFile: false, sizeBytes: null };
  }
}

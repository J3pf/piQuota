/**
 * Claude Code CLI credentials — the second Claude source.
 *
 * `pi-claude-code-provider` creates a Pi provider that drives the installed
 * `claude` executable. It deliberately stores nothing in Pi's auth store: the
 * subscription token lives in Claude Code's own file, which Claude Code owns and
 * refreshes itself.
 *
 * This module therefore has a stricter contract than `pi-auth.js`:
 *
 *   - the file is opened read-only and is never written, moved or truncated;
 *   - the refresh token is deliberately *not* carried into the credential, so no
 *     later code path can even attempt to rotate it behind Claude Code's back
 *     (Anthropic rotates refresh tokens, and a stolen rotation would sign the
 *     installed CLI out);
 *   - reading never throws: an absent or corrupt store degrades with a message
 *     that names the file it looked for.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { runCommand } from "../exec.js";
import { redact } from "../http.js";

/** Windows-side profiles reachable from WSL, discovered without spawning cmd.exe. */
const WINDOWS_USERS_ROOT = "/mnt/c/Users";
const MAX_WINDOWS_PROFILES = 40;

const CREDENTIALS_NAME = ".credentials.json";
const PROFILE_NAME = ".claude.json";

/** macOS: Claude Code keeps the same JSON blob in the login Keychain instead of a file. */
export const KEYCHAIN_SERVICE = "Claude Code-credentials";

export const DEFAULT_LABEL = "Claude (Pi)";
export const OAUTH_REFRESH_LOCK_NAME = ".oauth_refresh.lock";
export const DEFAULT_STALE_LOCK_MS = 120_000;

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function text(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Any timestamp below this is in seconds (year ~5138 in s, ~1973 in ms). */
const SECONDS_EPOCH_CEILING = 1e11;

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function epochMs(value) {
  let raw = null;
  if (typeof value === "number" && Number.isFinite(value)) {
    raw = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (!Number.isNaN(parsed) && Number.isFinite(parsed)) {
      raw = parsed;
    } else {
      const fromDate = Date.parse(value);
      if (!Number.isNaN(fromDate)) return fromDate;
    }
  }
  if (raw === null || raw <= 0) return null;
  return raw > SECONDS_EPOCH_CEILING ? raw : raw * 1000;
}

/**
 * Non-reversible identity fingerprint. Never a token, never reversible.
 *
 * @param {string[]} parts
 * @returns {string}
 */
function fingerprint(parts) {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/**
 * Config directory Claude Code itself would use.
 *
 * `CLAUDE_CONFIG_DIR` is Claude Code's own documented relocation variable, so a
 * user who moved the CLI's state must be followed rather than second-guessed.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {string}
 */
export function resolveClaudeConfigDir(options = {}) {
  const env = options.env ?? process.env;
  return text(env.CLAUDE_CONFIG_DIR) ?? join(options.home ?? homedir(), ".claude");
}

/**
 * Every candidate credential path, in priority order, whether or not it exists.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string, platform?: string, usersRoot?: string }} [options]
 * @returns {string[]}
 */
export function claudeCodeCandidatePaths(options = {}) {
  const env = options.env ?? process.env;
  const explicit = text(env.PI_QUOTA_CLAUDE_CODE_CREDENTIALS);
  if (explicit) return [explicit];

  const candidates = [join(resolveClaudeConfigDir(options), CREDENTIALS_NAME)];
  // A relocated config directory is authoritative: do not also probe the default one.
  if (text(env.CLAUDE_CONFIG_DIR)) return candidates;

  candidates.push(...discoverWindowsClaudeCodePaths({ platform: options.platform, usersRoot: options.usersRoot }));
  return candidates;
}

/**
 * Windows-side Claude Code stores reachable from WSL.
 *
 * @param {{ platform?: string, usersRoot?: string }} [options]
 * @returns {string[]}
 */
export function discoverWindowsClaudeCodePaths(options = {}) {
  const platform = options.platform ?? process.platform;
  const usersRoot = options.usersRoot ?? WINDOWS_USERS_ROOT;
  if (platform === "win32") return [];
  if (!existsSync(usersRoot)) return [];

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
    const candidate = join(usersRoot, name, ".claude", CREDENTIALS_NAME);
    if (existsSync(candidate)) found.push(candidate);
  }
  return found;
}

/**
 * Candidate paths that actually exist, de-duplicated by real path.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string, platform?: string, usersRoot?: string }} [options]
 * @returns {string[]}
 */
export function resolveClaudeCodeCredentialPaths(options = {}) {
  const seen = new Set();
  const out = [];
  for (const path of claudeCodeCandidatePaths(options)) {
    if (!existsSync(path)) continue;
    let key = path;
    try {
      key = realpathSync(path);
    } catch {
      // Keep the unresolved path; existsSync already ran.
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

/**
 * Claude Code's own profile file, which carries the account e-mail and the
 * display name. It is a large file (project history lives in it), so only the
 * account fields are ever returned from it.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string, profilePath?: string }} [options]
 * @returns {string[]}
 */
export function claudeCodeProfilePaths(options = {}) {
  if (options.profilePath) return [options.profilePath];
  const first = join(resolveClaudeConfigDir(options), PROFILE_NAME);
  const fallback = join(options.home ?? homedir(), PROFILE_NAME);
  return fallback === first ? [first] : [first, fallback];
}

/** @type {Map<string, { mtimeMs: number, size: number, profile: { email?: string, displayName?: string, organizationType?: string } }>} */
const profileCache = new Map();

/**
 * Extract the `oauthAccount` JSON object from `~/.claude.json`, slicing out just
 * the `oauthAccount` block on large files (> 64 KB) so megabytes of Claude Code
 * project history do not have to be parsed into a full V8 object tree.
 *
 * @param {string} raw
 * @returns {Record<string, unknown> | null}
 */
function extractOauthAccountObject(raw) {
  if (raw.length > 65_536) {
    const keyIdx = raw.indexOf('"oauthAccount"');
    if (keyIdx === -1) return null;
    const braceStart = raw.indexOf("{", keyIdx + 14);
    if (braceStart !== -1) {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = braceStart; i < raw.length; i += 1) {
        const ch = raw[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          continue;
        }
        if (inString) continue;
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            try {
              const sliced = JSON.parse(raw.slice(braceStart, i + 1));
              if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) return sliced;
            } catch {}
            break;
          }
        }
      }
    }
  }
  const parsed = JSON.parse(raw);
  const account = parsed?.oauthAccount;
  return account && typeof account === "object" && !Array.isArray(account) ? account : null;
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, profilePath?: string }} [options]
 * @returns {{ email?: string, displayName?: string, organizationType?: string }}
 */
export function readClaudeCodeProfile(options = {}) {
  for (const path of claudeCodeProfilePaths(options)) {
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    const cached = profileCache.get(path);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      if (Object.keys(cached.profile).length > 0) return { ...cached.profile };
      continue;
    }

    let account;
    try {
      const raw = readFileSync(path, { encoding: "utf-8", flag: "r" });
      account = extractOauthAccountObject(raw);
    } catch {
      continue;
    }
    if (!account || typeof account !== "object") {
      profileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, profile: {} });
      continue;
    }

    /** @type {{ email?: string, displayName?: string, organizationType?: string }} */
    const profile = {};
    const email = text(account.emailAddress);
    const displayName = text(account.displayName);
    const organizationType = text(account.organizationType);
    if (email) profile.email = email;
    if (displayName) profile.displayName = displayName;
    if (organizationType) profile.organizationType = organizationType;
    profileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, profile });
    if (Object.keys(profile).length > 0) return { ...profile };
  }
  return {};
}

/**
 * Read one Claude Code credential file. Never writes, never throws.
 *
 * @param {string} path
 * @returns {{ ok: true, oauth: Record<string, unknown> } | { ok: false, error: string }}
 */
export function readClaudeCodeCredentialFile(path) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, { encoding: "utf-8", flag: "r" }));
  } catch (error) {
    const code = /** @type {{ code?: string }} */ (error)?.code;
    if (code === "ENOENT") return { ok: false, error: missingMessage(path) };
    const message = /** @type {{ message?: string }} */ (error)?.message ?? String(error);
    return { ok: false, error: `cannot parse ${path}: ${redact(message)}` };
  }

  const oauth = parsed?.claudeAiOauth;
  if (!oauth || typeof oauth !== "object") {
    return { ok: false, error: `${path} has no claudeAiOauth block; run \`claude\` once to sign in` };
  }
  return { ok: true, oauth: /** @type {Record<string, unknown>} */ (oauth) };
}

/**
 * Whether the macOS Keychain is a legitimate Claude Code source for these options.
 *
 * An explicit credentials path or a relocated config directory means the user
 * chose a file; Claude Code also derives a different Keychain service name for a
 * relocated directory, so the default entry would be the wrong account.
 *
 * The login Keychain belongs to the real user: with a substituted `home` (tests,
 * sandboxes) it is skipped unless a reader is injected.
 *
 * @param {{ env?: Record<string, string | undefined>, platform?: string, paths?: string[] | null, home?: string, keychainReader?: () => string | null }} options
 * @returns {boolean}
 */
function keychainApplies(options) {
  const env = options.env ?? process.env;
  if ((options.platform ?? process.platform) !== "darwin") return false;
  if (options.paths) return false;
  if (options.home && options.home !== homedir() && typeof options.keychainReader !== "function") return false;
  return !text(env.PI_QUOTA_CLAUDE_CODE_CREDENTIALS) && !text(env.CLAUDE_CONFIG_DIR);
}

/**
 * Read Claude Code's login Keychain entry. Read-only (`find-generic-password`),
 * never throws; the first read may raise macOS's own access prompt.
 *
 * @param {{ keychainReader?: () => string | null }} [options]
 * @returns {{ ok: true, oauth: Record<string, unknown> } | { ok: false, error: string }}
 */
export function readClaudeCodeKeychain(options = {}) {
  let raw = null;
  if (typeof options.keychainReader === "function") {
    raw = options.keychainReader();
  } else {
    const result = runCommand("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], { timeoutMs: 10_000 });
    if (result.status === 0) raw = result.stdout.trim();
  }
  if (!raw) return { ok: false, error: `no "${KEYCHAIN_SERVICE}" item in the macOS Keychain (or access was denied)` };

  // macOS `security find-generic-password -w` prints hex when the secret contains
  // newlines or non-ASCII bytes.
  let decoded = raw;
  if (!raw.startsWith("{") && /^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0) {
    try {
      decoded = Buffer.from(raw, "hex").toString("utf-8").trim();
    } catch {
      decoded = raw;
    }
  }

  let oauth;
  try {
    oauth = JSON.parse(decoded)?.claudeAiOauth;
  } catch {
    return { ok: false, error: `the "${KEYCHAIN_SERVICE}" Keychain item is not valid JSON` };
  }
  if (!oauth || typeof oauth !== "object") {
    return { ok: false, error: `the "${KEYCHAIN_SERVICE}" Keychain item has no claudeAiOauth block; run \`claude\` once to sign in` };
  }
  return { ok: true, oauth };
}

/**
 * @param {string | undefined} path
 * @returns {string}
 */
function missingMessage(path) {
  return `Claude Code CLI has no readable credentials; looked for ${path ?? "~/.claude/.credentials.json"}`;
}

/**
 * Detect and recover from an abandoned Claude Code OAuth refresh lock.
 *
 * Claude Code creates `.oauth_refresh.lock` only for the few seconds it takes to
 * rotate its tokens with Anthropic. If the CLI is interrupted or killed mid-refresh,
 * that directory remains and causes all future refreshes to fail with:
 * "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh."
 *
 * Any lock older than `staleMs` (default 2 minutes) is safely treated as abandoned,
 * as Claude Code's own internal lock expiration threshold is 60 seconds.
 *
 * @param {string} configDir
 * @param {{ now?: number, staleMs?: number }} [options]
 * @returns {{ recovered: boolean, lockPath: string, ageMs?: number, error?: string }}
 */
export function recoverStaleClaudeLock(configDir, options = {}) {
  const lockPath = join(configDir, OAUTH_REFRESH_LOCK_NAME);
  if (!existsSync(lockPath)) return { recovered: false, lockPath };

  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;

  try {
    const stat = lstatSync(lockPath);
    if (!stat.isDirectory()) {
      return { recovered: false, lockPath, error: "lock path is not a directory" };
    }
    const ageMs = Math.max(0, now - stat.mtimeMs);
    if (ageMs < staleMs) {
      return { recovered: false, lockPath, ageMs };
    }
    rmdirSync(lockPath);
    return { recovered: true, lockPath, ageMs };
  } catch (error) {
    return {
      recovered: false,
      lockPath,
      error: /** @type {{ message?: string }} */ (error)?.message ?? String(error),
    };
  }
}

/**
 * Read-only inspection for an abandoned Claude Code OAuth refresh lock.
 *
 * @param {string} configDir
 * @param {{ now?: number, staleMs?: number }} [options]
 * @returns {{ lockPath: string, ageMs: number } | null}
 */
function inspectStaleClaudeLock(configDir, options = {}) {
  const lockPath = join(configDir, OAUTH_REFRESH_LOCK_NAME);
  if (!existsSync(lockPath)) return null;

  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;

  try {
    const stat = lstatSync(lockPath);
    if (!stat.isDirectory()) return null;
    const ageMs = Math.max(0, now - stat.mtimeMs);
    if (ageMs < staleMs) return null;
    return { lockPath, ageMs };
  } catch {
    return null;
  }
}

/**
 * Normalize the Claude Code store into the same credential shape `pi-auth.js`
 * produces, so every downstream surface treats both Claude sources identically.
 *
 * Read-only by default: abandoned `.oauth_refresh.lock` directories are
 * reported in `staleLock` without touching `~/.claude/` unless the caller
 * explicitly opts in via `recoverStaleLock: true`.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 *   paths?: string[] | null,
 *   profilePath?: string,
 *   keychainReader?: () => string | null,
 *   now?: number,
 *   staleMs?: number,
 *   recoverStaleLock?: boolean,
 * }} [options]
 * @returns {{
 *   ok: true,
 *   credential: import("./pi-auth.js").PiCredential & { sourceKind: string, rateLimitTier: string | null },
 *   paths: string[],
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 * } | {
 *   ok: false,
 *   credential: null,
 *   error: string,
 *   paths: string[],
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 * }}
 */
export function loadClaudeCodeCredential(options = {}) {
  const paths = options.paths ?? resolveClaudeCodeCredentialPaths(options);
  const useKeychain = keychainApplies(options);
  if (paths.length === 0 && !useKeychain) {
    return {
      ok: false,
      credential: null,
      error: missingMessage(claudeCodeCandidatePaths(options)[0]),
      paths: [],
      recoveredLock: null,
      staleLock: null,
    };
  }

  /**
   * @param {Record<string, unknown>} oauth
   * @param {string} source
   */
  const toCredential = (oauth, source) => {
    const access = text(oauth.accessToken);
    if (!access) return null;
    const email = readClaudeCodeProfile(options).email ?? null;
    return {
      provider: "claude-code",
      family: "claude",
      label: DEFAULT_LABEL,
      sourceKind: "claude-code",
      source,
      identity: email ?? fingerprint(["claude-code", access]),
      access,
      // Only the access token's own expiry is exposed. The refresh token and its
      // expiry are never read or carried, because nothing here may act on them.
      expiresAtMs: epochMs(oauth.expiresAt),
      accountId: null,
      projectId: null,
      email,
      planType: text(oauth.subscriptionType),
      rateLimitTier: text(oauth.rateLimitTier),
      kind: "oauth",
    };
  };

  let lastError = null;
  let recoveredLock = null;
  let staleLock = null;
  for (const path of paths) {
    if (options.recoverStaleLock === true) {
      const recovery = recoverStaleClaudeLock(dirname(path), { now: options.now, staleMs: options.staleMs });
      if (recovery.recovered) recoveredLock = recovery;
    } else if (!staleLock) {
      staleLock = inspectStaleClaudeLock(dirname(path), { now: options.now, staleMs: options.staleMs });
    }
    const read = readClaudeCodeCredentialFile(path);
    if (!read.ok) {
      lastError = read.error;
      continue;
    }

    const credential = toCredential(read.oauth, path);
    if (!credential) {
      lastError = `no Claude Code access token in ${path}; run \`claude\` once to sign in`;
      continue;
    }
    return { ok: true, paths, recoveredLock, staleLock, credential };
  }

  if (useKeychain) {
    const read = readClaudeCodeKeychain(options);
    if (read.ok) {
      const credential = toCredential(read.oauth, `macOS Keychain (${KEYCHAIN_SERVICE})`);
      if (credential) return { ok: true, paths, recoveredLock, staleLock, credential };
      lastError = `no Claude Code access token in the macOS Keychain item "${KEYCHAIN_SERVICE}"; run \`claude\` once to sign in`;
    } else {
      lastError = lastError ?? read.error;
    }
  }

  return {
    ok: false,
    credential: null,
    error: lastError ?? missingMessage(claudeCodeCandidatePaths(options)[0]),
    paths,
    recoveredLock,
    staleLock,
  };
}

/**
 * Diagnostics for `piquota --explain`: names only, never token material.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 *   paths?: string[] | null,
 *   profilePath?: string,
 *   keychainReader?: () => string | null,
 *   now?: number,
 *   staleMs?: number,
 * }} [options]
 * @returns {{
 *   ok: boolean,
 *   paths: string[],
 *   path: string | null,
 *   hasAccessToken: boolean,
 *   hasRefreshToken: boolean,
 *   hasStaleLock: boolean,
 *   lockAgeSec: number | null,
 *   expiresInMin: number | null,
 *   plan: string | null,
 *   error: string | null,
 * }}
 */
export function describeClaudeCodeSource(options = {}) {
  const now = options.now ?? Date.now();
  const paths = options.paths ?? resolveClaudeCodeCredentialPaths(options);
  const path = paths[0] ?? null;
  const configDir = path ? dirname(path) : resolveClaudeConfigDir(options);
  const lockPath = join(configDir, OAUTH_REFRESH_LOCK_NAME);
  let hasStaleLock = false;
  let lockAgeSec = null;
  if (existsSync(lockPath)) {
    try {
      const stat = lstatSync(lockPath);
      if (stat.isDirectory()) {
        const ageMs = now - stat.mtimeMs;
        lockAgeSec = Math.max(0, Math.round(ageMs / 1000));
        hasStaleLock = ageMs >= (options.staleMs ?? DEFAULT_STALE_LOCK_MS);
      }
    } catch {
      // Degrade gracefully if stat fails
    }
  }

  /** @type {{ ok: boolean, paths: string[], path: string | null, hasAccessToken: boolean, hasRefreshToken: boolean, hasStaleLock: boolean, lockAgeSec: number | null, expiresInMin: number | null, plan: string | null, error: string | null }} */
  const described = {
    ok: path !== null,
    paths,
    path,
    hasAccessToken: false,
    hasRefreshToken: false,
    hasStaleLock,
    lockAgeSec,
    expiresInMin: null,
    plan: null,
    error: path === null ? missingMessage(claudeCodeCandidatePaths(options)[0]) : null,
  };
  /**
   * @param {Record<string, unknown>} oauth
   * @param {string} sourcePath
   * @param {string} missingTokenError
   */
  const inspectOauth = (oauth, sourcePath, missingTokenError) => {
    const hasAccessToken = text(oauth.accessToken) !== null;
    const hasRefreshToken = text(oauth.refreshToken) !== null;
    const plan = text(oauth.subscriptionType);
    const expiresAtMs = epochMs(oauth.expiresAt);
    const expiresInMin = expiresAtMs === null ? null : Math.round((expiresAtMs - now) / 60000);
    return {
      ok: hasAccessToken,
      paths,
      path: sourcePath,
      hasAccessToken,
      hasRefreshToken,
      hasStaleLock,
      lockAgeSec,
      expiresInMin,
      plan,
      error: hasAccessToken ? null : missingTokenError,
    };
  };

  let firstFileResult = null;
  for (const candidatePath of paths) {
    const read = readClaudeCodeCredentialFile(candidatePath);
    if (!read.ok) {
      if (!firstFileResult) {
        firstFileResult = { ...described, ok: false, path: candidatePath, error: read.error };
      }
      continue;
    }
    const candidate = inspectOauth(
      read.oauth,
      candidatePath,
      `no Claude Code access token in ${candidatePath}; run \`claude\` once to sign in`,
    );
    if (candidate.ok) return candidate;
    if (!firstFileResult) firstFileResult = candidate;
  }

  if (keychainApplies(options)) {
    const keychain = readClaudeCodeKeychain(options);
    if (keychain.ok) {
      const candidate = inspectOauth(
        keychain.oauth,
        `macOS Keychain (${KEYCHAIN_SERVICE})`,
        `no Claude Code access token in the macOS Keychain item "${KEYCHAIN_SERVICE}"`,
      );
      if (candidate.ok || !firstFileResult) return candidate;
    } else if (!firstFileResult) {
      return { ...described, ok: false, error: keychain.error };
    }
  }

  return firstFileResult ?? described;
}

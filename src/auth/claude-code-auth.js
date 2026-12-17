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

import { runCommand, runCommandAsync } from "../exec.js";
import { redact } from "../http.js";
import { SECONDS_EPOCH_CEILING } from "../model.js";
import { expiresInMinutes } from "./pi-auth.js";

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
  const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (mode === "claude-code" || mode === "claude" || mode === "cli") return "claude-code";
  if (mode === "pi" || mode === "anthropic" || mode === "oauth") return "pi";
  return "auto";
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
 * Primary (highest-priority) candidate credential path without scanning WSL
 * `/mnt/c/Users` directories.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {string}
 */
function primaryClaudeCodePath(options = {}) {
  const env = options.env ?? process.env;
  const explicit = text(env.PI_QUOTA_CLAUDE_CODE_CREDENTIALS);
  if (explicit) return explicit;
  return join(resolveClaudeConfigDir(options), CREDENTIALS_NAME);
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
    let key = path;
    try {
      key = realpathSync(path);
    } catch (error) {
      const code = /** @type {{ code?: string }} */ (error)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      // Keep the unresolved path on non-ENOENT errors (e.g. EACCES) so the read failure surfaces.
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
 * @param {{ env?: Record<string, string | undefined>, home?: string, profilePath?: string, credentialPath?: string }} [options]
 * @returns {string[]}
 */
export function claudeCodeProfilePaths(options = {}) {
  if (options.profilePath) return [options.profilePath];
  /** @type {string[]} */
  const candidates = [];
  if (typeof options.credentialPath === "string" && options.credentialPath.trim() !== "") {
    const credDir = dirname(options.credentialPath);
    candidates.push(join(credDir, PROFILE_NAME));
    candidates.push(join(dirname(credDir), PROFILE_NAME));
  }
  candidates.push(join(resolveClaudeConfigDir(options), PROFILE_NAME));
  candidates.push(join(options.home ?? homedir(), PROFILE_NAME));
  return Array.from(new Set(candidates));
}

/** @type {Map<string, { mtimeMs: number, size: number, profile: { email?: string, displayName?: string, organizationType?: string } }>} */
const profileCache = new Map();

/**
 * @param {string} raw
 * @param {number} index
 * @returns {number}
 */
function skipJsonWhitespace(raw, index) {
  let i = index;
  const len = raw.length;
  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13) break;
    i += 1;
  }
  return i;
}

/**
 * Scan from the opening `"` of a JSON string to its matching unescaped `"`.
 *
 * @param {string} raw
 * @param {number} start
 * @returns {number}
 */
function scanJsonStringEnd(raw, start) {
  let i = start + 1;
  const len = raw.length;
  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (ch === 92) {
      i += 2;
      continue;
    }
    if (ch === 34) return i;
    i += 1;
  }
  return -1;
}

/**
 * Advance past one JSON value starting at `start`, returning the index
 * immediately after the value, or `-1` on malformed input.
 *
 * @param {string} raw
 * @param {number} start
 * @returns {number}
 */
function skipJsonValue(raw, start) {
  const len = raw.length;
  if (start >= len) return -1;
  const first = raw.charCodeAt(start);
  if (first === 34) {
    const end = scanJsonStringEnd(raw, start);
    return end === -1 ? -1 : end + 1;
  }
  if (first === 123 || first === 91) {
    let depth = 0;
    let i = start;
    while (i < len) {
      const ch = raw.charCodeAt(i);
      if (ch === 34) {
        const end = scanJsonStringEnd(raw, i);
        if (end === -1) return -1;
        i = end + 1;
        continue;
      }
      if (ch === 123 || ch === 91) {
        depth += 1;
      } else if (ch === 125 || ch === 93) {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
      i += 1;
    }
    return -1;
  }
  let i = start;
  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (ch === 44 || ch === 125 || ch === 93 || ch === 32 || ch === 9 || ch === 10 || ch === 13) break;
    i += 1;
  }
  return i > start ? i : -1;
}

/**
 * Fast top-level scanner for `"oauthAccount"` in large `~/.claude.json` files.
 * Only inspects depth-1 keys of the root object so occurrences inside nested
 * prompt history strings or `"oauthAccount": null` never confuse the parser.
 *
 * @param {string} raw
 * @returns {{ ok: true, account: Record<string, unknown> | null } | { ok: false }}
 */
function extractTopLevelOauthAccount(raw) {
  let i = skipJsonWhitespace(raw, 0);
  if (i >= raw.length || raw.charCodeAt(i) !== 123) return { ok: false };
  i += 1;
  while (i < raw.length) {
    i = skipJsonWhitespace(raw, i);
    if (i >= raw.length) return { ok: false };
    const ch = raw.charCodeAt(i);
    if (ch === 125) return { ok: true, account: null };
    if (ch === 44) {
      i += 1;
      continue;
    }
    if (ch !== 34) return { ok: false };
    const keyEnd = scanJsonStringEnd(raw, i);
    if (keyEnd === -1) return { ok: false };
    const isOauthAccount = keyEnd - i === 13 && raw.slice(i, keyEnd + 1) === '"oauthAccount"';
    i = skipJsonWhitespace(raw, keyEnd + 1);
    if (i >= raw.length || raw.charCodeAt(i) !== 58) return { ok: false };
    i = skipJsonWhitespace(raw, i + 1);
    if (i >= raw.length) return { ok: false };
    if (isOauthAccount) {
      if (raw.charCodeAt(i) !== 123) return { ok: true, account: null };
      const valEnd = skipJsonValue(raw, i);
      if (valEnd === -1) return { ok: false };
      try {
        const sliced = JSON.parse(raw.slice(i, valEnd));
        if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) {
          return { ok: true, account: /** @type {Record<string, unknown>} */ (sliced) };
        }
        return { ok: true, account: null };
      } catch {
        return { ok: false };
      }
    }
    const next = skipJsonValue(raw, i);
    if (next === -1) return { ok: false };
    i = next;
  }
  return { ok: false };
}

/**
 * Extract the `oauthAccount` JSON object from `~/.claude.json`, slicing out just
 * the top-level `oauthAccount` block on large files (> 64 KB) so megabytes of
 * Claude Code project history do not have to be parsed into a full V8 object tree.
 *
 * @param {string} raw
 * @returns {Record<string, unknown> | null}
 */
function extractOauthAccountObject(raw) {
  if (raw.length > 65_536) {
    const fast = extractTopLevelOauthAccount(raw);
    if (fast.ok) return fast.account;
  }
  const parsed = JSON.parse(raw);
  const account = parsed?.oauthAccount;
  return account && typeof account === "object" && !Array.isArray(account) ? account : null;
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, profilePath?: string, credentialPath?: string }} [options]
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

const DEFAULT_KEYCHAIN_TIMEOUT_MS = 10_000;

/**
 * @param {unknown} value
 * @returns {number}
 */
function normalizeKeychainTimeoutMs(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_KEYCHAIN_TIMEOUT_MS;
}

/**
 * Parse raw stdout (JSON or hex-encoded JSON) from `security find-generic-password -w`.
 *
 * @param {string | null | undefined} raw
 * @returns {{ ok: true, storeFound: true, oauth: Record<string, unknown> } | { ok: false, storeFound: boolean, error: string }}
 */
function parseKeychainOutput(raw) {
  if (!raw) {
    return {
      ok: false,
      storeFound: false,
      error: `no "${KEYCHAIN_SERVICE}" item in the macOS Keychain (or access was denied)`,
    };
  }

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
    return { ok: false, storeFound: true, error: `the "${KEYCHAIN_SERVICE}" Keychain item is not valid JSON` };
  }
  if (!oauth || typeof oauth !== "object") {
    return {
      ok: false,
      storeFound: true,
      error: `the "${KEYCHAIN_SERVICE}" Keychain item has no claudeAiOauth block; run \`claude\` once to sign in`,
    };
  }
  return { ok: true, storeFound: true, oauth };
}

/**
 * Read Claude Code's login Keychain entry synchronously. Read-only
 * (`find-generic-password`), never throws; the first read may raise macOS's own
 * access prompt.
 *
 * @param {{ keychainReader?: () => string | null, timeoutMs?: number, runCommand?: typeof runCommand }} [options]
 * @returns {{ ok: true, storeFound: true, oauth: Record<string, unknown> } | { ok: false, storeFound: boolean, error: string }}
 */
export function readClaudeCodeKeychain(options = {}) {
  const timeoutMs = normalizeKeychainTimeoutMs(options.timeoutMs);
  let raw = null;
  if (typeof options.keychainReader === "function") {
    raw = options.keychainReader();
  } else {
    const runner = options.runCommand ?? runCommand;
    const result = runner("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], { timeoutMs });
    if (result.timedOut) {
      return {
        ok: false,
        storeFound: true,
        error: `macOS Keychain lookup timed out after ${timeoutMs}ms`,
      };
    }
    if (result.status === 0) raw = result.stdout.trim();
  }
  return parseKeychainOutput(raw);
}

/**
 * Non-blocking macOS Keychain reader using `runCommandAsync` so Keychain I/O
 * never stalls sibling providers on the event loop.
 *
 * @param {{ keychainReader?: () => string | null | Promise<string | null>, timeoutMs?: number, runCommandAsync?: typeof runCommandAsync }} [options]
 * @returns {Promise<{ ok: true, storeFound: true, oauth: Record<string, unknown> } | { ok: false, storeFound: boolean, error: string }>}
 */
export async function readClaudeCodeKeychainAsync(options = {}) {
  const timeoutMs = normalizeKeychainTimeoutMs(options.timeoutMs);
  let raw = null;
  if (typeof options.keychainReader === "function") {
    raw = await options.keychainReader();
  } else {
    const runner = options.runCommandAsync ?? runCommandAsync;
    const result = await runner("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], {
      timeoutMs,
    });
    if (result.timedOut) {
      return {
        ok: false,
        storeFound: true,
        error: `macOS Keychain lookup timed out after ${timeoutMs}ms`,
      };
    }
    if (result.status === 0) raw = result.stdout.trim();
  }
  return parseKeychainOutput(raw);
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

  /** @type {number | undefined} */
  let ageMs;
  try {
    const stat = lstatSync(lockPath);
    if (!stat.isDirectory()) {
      return { recovered: false, lockPath, error: "lock path is not a directory" };
    }
    ageMs = Math.max(0, now - stat.mtimeMs);
    if (ageMs < staleMs) {
      return { recovered: false, lockPath, ageMs };
    }
    rmdirSync(lockPath);
    return { recovered: true, lockPath, ageMs };
  } catch (error) {
    return {
      recovered: false,
      lockPath,
      ...(ageMs !== undefined ? { ageMs } : {}),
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
 * @param {number | null} expiresAtMs
 * @param {number} now
 * @returns {boolean}
 */
function isExpiryFresh(expiresAtMs, now) {
  return expiresAtMs === null || expiresAtMs > now;
}

/**
 * Inspect or recover stale `.oauth_refresh.lock` directories across the
 * candidate config directories (including `~/.claude` on macOS when credentials
 * live only in Keychain and `paths` is empty).
 *
 * @param {string[]} paths
 * @param {boolean} useKeychain
 * @param {{ env?: Record<string, string | undefined>, home?: string, now?: number, staleMs?: number, recoverStaleLock?: boolean }} options
 * @returns {{
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 * }}
 */
function inspectOrRecoverLocks(paths, useKeychain, options) {
  /** @type {Set<string>} */
  const dirs = new Set(paths.map((p) => dirname(p)));
  if (dirs.size === 0 && useKeychain) {
    dirs.add(resolveClaudeConfigDir(options));
  }
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
  let recoveredLock = null;
  let staleLock = null;
  for (const dir of dirs) {
    if (options.recoverStaleLock === true) {
      const recovery = recoverStaleClaudeLock(dir, { now: options.now, staleMs });
      if (recovery.recovered) {
        recoveredLock = recovery;
      } else if (!staleLock && recovery.error && typeof recovery.ageMs === "number" && recovery.ageMs >= staleMs) {
        staleLock = { lockPath: recovery.lockPath, ageMs: recovery.ageMs };
      }
    } else if (!staleLock) {
      staleLock = inspectStaleClaudeLock(dir, { now: options.now, staleMs });
    }
  }
  return { recoveredLock, staleLock };
}

/**
 * Build a normalized Claude Code credential from a parsed `claudeAiOauth` block.
 *
 * @param {Record<string, unknown>} oauth
 * @param {string} source
 * @param {{ env?: Record<string, string | undefined>, home?: string, profilePath?: string }} options
 * @param {string | undefined} [credentialPath]
 */
function buildClaudeCodeCredential(oauth, source, options, credentialPath) {
  const access = text(oauth.accessToken);
  if (!access) return null;
  const email = readClaudeCodeProfile({ ...options, credentialPath }).email ?? null;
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
}

/**
 * Scan file candidates in priority order without reading `~/.claude.json` yet,
 * returning immediately on the first fresh token and retaining the freshest
 * expired candidate until Keychain and remaining stores are checked.
 *
 * @param {string[]} paths
 * @param {number} now
 */
function scanClaudeCodeFiles(paths, now) {
  /** @type {{ oauth: Record<string, unknown>, source: string, credentialPath: string, expiresAtMs: number | null } | null} */
  let fresh = null;
  /** @type {{ oauth: Record<string, unknown>, source: string, credentialPath: string, expiresAtMs: number | null } | null} */
  let expiredFallback = null;
  /** @type {string | null} */
  let lastError = null;

  for (const path of paths) {
    const read = readClaudeCodeCredentialFile(path);
    if (!read.ok) {
      lastError = read.error;
      continue;
    }
    if (!text(read.oauth.accessToken)) {
      lastError = `no Claude Code access token in ${path}; run \`claude\` once to sign in`;
      continue;
    }
    const expiresAtMs = epochMs(read.oauth.expiresAt);
    const candidate = { oauth: read.oauth, source: path, credentialPath: path, expiresAtMs };
    if (isExpiryFresh(expiresAtMs, now)) {
      fresh = candidate;
      break;
    }
    if (!expiredFallback || (expiresAtMs ?? 0) > (expiredFallback.expiresAtMs ?? 0)) {
      expiredFallback = candidate;
    }
  }
  return { fresh, expiredFallback, lastError };
}

/**
 * Shared prefix for sync/async Claude Code credential resolution: discovers
 * paths, inspects/recovers stale locks, and scans file stores before Keychain.
 *
 * @param {Record<string, any>} options
 * @param {number} now
 */
function prepareClaudeCodeLoad(options, now) {
  const paths = options.paths ?? resolveClaudeCodeCredentialPaths(options);
  const useKeychain = keychainApplies(options);
  if (paths.length === 0 && !useKeychain) {
    return {
      done: true,
      result: {
        ok: false,
        storeFound: false,
        credential: null,
        error: missingMessage(primaryClaudeCodePath(options)),
        paths: [],
        recoveredLock: null,
        staleLock: null,
      },
    };
  }

  const { recoveredLock, staleLock } = inspectOrRecoverLocks(paths, useKeychain, options);
  const scanned = scanClaudeCodeFiles(paths, now);
  if (scanned.fresh) {
    const credential = buildClaudeCodeCredential(
      scanned.fresh.oauth,
      scanned.fresh.source,
      options,
      scanned.fresh.credentialPath,
    );
    if (credential) {
      return {
        done: true,
        result: { ok: true, storeFound: true, paths, recoveredLock, staleLock, credential },
      };
    }
  }

  return {
    done: false,
    paths,
    useKeychain,
    recoveredLock,
    staleLock,
    expiredFallback: scanned.expiredFallback,
    lastError: scanned.lastError,
  };
}

/**
 * Shared suffix for sync/async Claude Code credential resolution: merges an
 * optional macOS Keychain result with file-store fallback state, reading the
 * multi-MB `~/.claude.json` profile only once for the winning credential.
 *
 * @param {{
 *   paths: string[],
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 *   expiredFallback: { oauth: Record<string, unknown>, source: string, credentialPath?: string, expiresAtMs: number | null } | null,
 *   lastError: string | null,
 * }} state
 * @param {{ ok: true, storeFound: true, oauth: Record<string, unknown> } | { ok: false, storeFound: boolean, error: string } | null} keychainRead
 * @param {number} now
 * @param {Record<string, any>} options
 */
function finalizeClaudeCodeLoad(state, keychainRead, now, options) {
  let { expiredFallback, lastError } = state;
  const { paths, recoveredLock, staleLock } = state;
  const storeFound = paths.length > 0 || Boolean(keychainRead?.storeFound);

  if (keychainRead) {
    if (keychainRead.ok) {
      if (text(keychainRead.oauth.accessToken)) {
        const expiresAtMs = epochMs(keychainRead.oauth.expiresAt);
        const source = `macOS Keychain (${KEYCHAIN_SERVICE})`;
        if (isExpiryFresh(expiresAtMs, now)) {
          const credential = buildClaudeCodeCredential(keychainRead.oauth, source, options);
          if (credential) {
            return { ok: true, storeFound: true, paths, recoveredLock, staleLock, credential };
          }
        }
        if (!expiredFallback || (expiresAtMs ?? 0) > (expiredFallback.expiresAtMs ?? 0)) {
          expiredFallback = { oauth: keychainRead.oauth, source, credentialPath: undefined, expiresAtMs };
        }
      } else {
        lastError = lastError ?? `no Claude Code access token in the macOS Keychain item "${KEYCHAIN_SERVICE}"; run \`claude\` once to sign in`;
      }
    } else {
      lastError = lastError ?? keychainRead.error;
    }
  }

  if (expiredFallback) {
    const credential = buildClaudeCodeCredential(
      expiredFallback.oauth,
      expiredFallback.source,
      options,
      expiredFallback.credentialPath,
    );
    if (credential) {
      return { ok: true, storeFound: true, paths, recoveredLock, staleLock, credential };
    }
  }

  return {
    ok: false,
    storeFound,
    credential: null,
    error: lastError ?? missingMessage(primaryClaudeCodePath(options)),
    paths,
    recoveredLock,
    staleLock,
  };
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
 *   storeFound: true,
 *   credential: import("./pi-auth.js").PiCredential & { sourceKind: string, rateLimitTier: string | null },
 *   paths: string[],
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 * } | {
 *   ok: false,
 *   storeFound: boolean,
 *   credential: null,
 *   error: string,
 *   paths: string[],
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 * }}
 */
export function loadClaudeCodeCredential(options = {}) {
  const now = options.now ?? Date.now();
  const prep = prepareClaudeCodeLoad(options, now);
  if (prep.done) return /** @type {any} */ (prep.result);
  const keychainRead = prep.useKeychain ? readClaudeCodeKeychain(options) : null;
  return /** @type {any} */ (finalizeClaudeCodeLoad(prep, keychainRead, now, options));
}

/**
 * Async variant of `loadClaudeCodeCredential` that uses `runCommandAsync` for
 * macOS Keychain lookups so sibling providers are never stalled on the event loop.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   usersRoot?: string,
 *   paths?: string[] | null,
 *   profilePath?: string,
 *   keychainReader?: () => string | null | Promise<string | null>,
 *   now?: number,
 *   staleMs?: number,
 *   recoverStaleLock?: boolean,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<{
 *   ok: true,
 *   storeFound: true,
 *   credential: import("./pi-auth.js").PiCredential & { sourceKind: string, rateLimitTier: string | null },
 *   paths: string[],
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 * } | {
 *   ok: false,
 *   storeFound: boolean,
 *   credential: null,
 *   error: string,
 *   paths: string[],
 *   recoveredLock: { recovered: boolean, lockPath: string, ageMs?: number, error?: string } | null,
 *   staleLock: { lockPath: string, ageMs: number } | null,
 * }>}
 */
export async function loadClaudeCodeCredentialAsync(options = {}) {
  const now = options.now ?? Date.now();
  const prep = prepareClaudeCodeLoad(options, now);
  if (prep.done) return /** @type {any} */ (prep.result);
  const keychainRead = prep.useKeychain ? await readClaudeCodeKeychainAsync(options) : null;
  return /** @type {any} */ (finalizeClaudeCodeLoad(prep, keychainRead, now, options));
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
  /** @type {Set<string>} */
  const dirs = new Set(paths.map((p) => dirname(p)));
  if (dirs.size === 0) {
    dirs.add(resolveClaudeConfigDir(options));
  }
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
  let hasStaleLock = false;
  let lockAgeSec = null;
  for (const dir of dirs) {
    const lockPath = join(dir, OAUTH_REFRESH_LOCK_NAME);
    try {
      const stat = lstatSync(lockPath);
      if (!stat.isDirectory()) continue;
      const ageMs = Math.max(0, now - stat.mtimeMs);
      const ageSec = Math.round(ageMs / 1000);
      const isStale = ageMs >= staleMs;
      if (isStale) {
        if (!hasStaleLock || (lockAgeSec !== null && ageSec > lockAgeSec)) {
          hasStaleLock = true;
          lockAgeSec = ageSec;
        }
      } else if (!hasStaleLock && (lockAgeSec === null || ageSec > lockAgeSec)) {
        lockAgeSec = ageSec;
      }
    } catch {
      // Absent or unreadable lock directory; continue checking remaining dirs.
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
    error: path === null ? missingMessage(primaryClaudeCodePath(options)) : null,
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
    const expiresInMin = expiresInMinutes(expiresAtMs, now);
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
  let expiredOkResult = null;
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
    if (candidate.ok) {
      if (candidate.expiresInMin === null || candidate.expiresInMin > 0) return candidate;
      if (!expiredOkResult || (candidate.expiresInMin ?? -Infinity) > (expiredOkResult.expiresInMin ?? -Infinity)) {
        expiredOkResult = candidate;
      }
      continue;
    }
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
      if (candidate.ok) {
        if (candidate.expiresInMin === null || candidate.expiresInMin > 0) return candidate;
        if (!expiredOkResult || (candidate.expiresInMin ?? -Infinity) > (expiredOkResult.expiresInMin ?? -Infinity)) {
          expiredOkResult = candidate;
        }
      } else if (!firstFileResult && !expiredOkResult) {
        return candidate;
      }
    } else if (!firstFileResult && !expiredOkResult) {
      return { ...described, ok: false, error: keychain.error };
    }
  }

  return expiredOkResult ?? firstFileResult ?? described;
}

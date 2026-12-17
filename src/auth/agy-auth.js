/**
 * Antigravity quota through Google's own `agy` CLI.
 *
 * `@estebanforge/pi-antigravity-bridge` (and any other provider that drives
 * Antigravity over ACP) never stores a Google token: the bridge spawns `agy`
 * and `agy` owns the OAuth identity. Those installs therefore have no
 * `antigravity` entry in `~/.pi/agent/auth.json`, and quota has to come from
 * the CLI that already holds the account.
 *
 * This module only locates the binary. Nothing is read from agy's credential
 * store and nothing is written anywhere: the quota provider runs
 * `agy --print /usage`, which reports the same account buckets for free.
 */

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** Absolute path to an `agy` binary; skips PATH discovery when set. */
export const AGY_BIN_ENV = "PI_QUOTA_AGY_BIN";
/** `auto` (default: `agy` CLI first, Pi fallback), `agy`, `pi`, or `both`. */
export const AGY_SOURCE_ENV = "PI_QUOTA_ANTIGRAVITY_SOURCE";

const HOME_BIN_DIRS = [".local/bin", "bin", ".gemini/bin"];
const SYSTEM_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
const AGY_BINARY_CACHE_TTL_MS = 30_000;
const AGY_BINARY_CACHE_MAX_ENTRIES = 64;

/** @type {Map<string, { value: string | null, expiresAt: number }>} */
const agyBinaryCache = new Map();

/**
 * Clear the in-process `resolveAgyBinary()` memoization cache.
 */
export function clearAgyBinaryCache() {
  agyBinaryCache.clear();
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function text(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * @param {string} path
 * @param {string | undefined} platform
 * @returns {boolean}
 */
function isExecutableFile(path, platform) {
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return false;
    return platform === "win32" || (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Which source Antigravity quota may use.
 *
 * @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {"auto" | "pi" | "agy" | "both"}
 */
export function resolveAgySource(options = {}) {
  const env = options.env ?? process.env;
  const value = text(env[AGY_SOURCE_ENV])?.toLowerCase();
  return value === "pi" || value === "agy" || value === "both" ? value : "auto";
}

/**
 * Locate the `agy` binary: explicit override first, then PATH, then the usual
 * install directories (Pi runs from GUI shells that do not always inherit a
 * login PATH).
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string, platform?: string, systemDirs?: string[] }} [options]
 * @returns {string | null}
 */
export function resolveAgyBinary(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const explicit = text(env[AGY_BIN_ENV]);
  // An explicit path is trusted as written: a typo has to surface as its own
  // spawn failure instead of silently falling back to another install.
  if (explicit) return explicit;

  const home = options.home ?? homedir();
  // With a substituted `home` (tests, sandboxes), skip host system directories
  // unless `systemDirs` is passed explicitly so a developer's `/usr/bin/agy`
  // never leaks into hermetic tests.
  const systemDirs =
    options.systemDirs ??
    (options.home && options.home !== homedir() ? [] : SYSTEM_BIN_DIRS);
  const pathEnv = String(env.PATH ?? "");
  const cacheKey = `${platform}\u0000${home}\u0000${pathEnv}\u0000${systemDirs.join("\u0001")}`;
  const now = Date.now();
  const cached = agyBinaryCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  /** @type {Set<string>} */
  const dirs = new Set();
  for (const dir of pathEnv.split(delimiter)) {
    if (dir) dirs.add(dir);
  }
  for (const relative of HOME_BIN_DIRS) dirs.add(join(home, relative));
  for (const dir of systemDirs) dirs.add(dir);

  let found = null;
  const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) {
        found = candidate;
        break;
      }
    }
    if (found) break;
  }

  if (agyBinaryCache.size >= AGY_BINARY_CACHE_MAX_ENTRIES) {
    agyBinaryCache.clear();
  }
  agyBinaryCache.set(cacheKey, { value: found, expiresAt: now + AGY_BINARY_CACHE_TTL_MS });
  return found;
}

/**
 * Build the synthetic credential that routes Antigravity quota through `agy`.
 *
 * The shape matches a Pi credential minus every secret: there is no token to
 * leak, and `expiresAtMs: null` keeps the freshness check quiet because the
 * CLI owns the session lifetime.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   platform?: string,
 *   paths?: string[] | null,
 *   binary?: string | null,
 * }} [options]
 * @returns {import("./pi-auth.js").PiCredential | null}
 */
export function loadAgyCredential(options = {}) {
  const env = options.env ?? process.env;
  if (resolveAgySource({ env }) === "pi") return null;
  const explicit = text(options.binary) ?? text(env[AGY_BIN_ENV]);
  // Keep unit tests hermetic: overriding Pi's store paths is an explicit
  // "no ambient hosts" signal unless a binary was named as well.
  if (!explicit && Array.isArray(options.paths)) return null;
  const binary = explicit ?? resolveAgyBinary({ env, home: options.home, platform: options.platform });
  if (!binary) return null;

  return {
    provider: "antigravity",
    family: "antigravity",
    label: "Antigravity (agy CLI)",
    source: binary,
    sourceKind: "agy-cli",
    identity: "agy",
    expiresAtMs: null,
    accountId: null,
    projectId: null,
    email: null,
    planType: null,
    kind: "oauth",
  };
}

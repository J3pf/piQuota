/**
 * Shared atomic filesystem write helper.
 *
 * Writes to a unique temporary file in the same directory using exclusive
 * creation (`flag: "wx"`), applies permissions best-effort, and atomically
 * renames into place. Any failed temporary file is cleaned up before rethrowing.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Resolve piQuota's state directory (`${XDG_STATE_HOME:-~/.local/state}/pi-quota`).
 *
 * Precedence:
 *   1. `env[options.stateDirEnvVar]` when `options.stateDirEnvVar` is specified
 *   2. Explicit `options.env.XDG_STATE_HOME` (when `options.env` is supplied and differs from `process.env`)
 *   3. `options.home` (`<home>/.local/state/pi-quota`)
 *   4. Ambient `env.XDG_STATE_HOME`
 *   5. `env.HOME || homedir()` (`<home>/.local/state/pi-quota`)
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   stateDirEnvVar?: string,
 * }} [options]
 * @returns {string}
 */
export function resolveStateDir(options = {}) {
  const env = options.env ?? process.env;
  const directVar = nonEmptyString(options.stateDirEnvVar);
  if (directVar) {
    const direct = nonEmptyString(env[directVar]);
    if (direct) return direct;
  }
  const explicitXdg = options.env && options.env !== process.env ? nonEmptyString(options.env.XDG_STATE_HOME) : null;
  const explicitHome = nonEmptyString(options.home);
  const home = explicitHome ?? nonEmptyString(env.HOME) ?? homedir();
  const stateBase =
    explicitXdg ??
    (explicitHome
      ? join(explicitHome, ".local", "state")
      : (nonEmptyString(env.XDG_STATE_HOME) ?? join(home, ".local", "state")));
  return join(stateBase, "pi-quota");
}

/**
 * Resolve piQuota's cache directory (`${XDG_CACHE_HOME:-~/.cache}/pi-quota`).
 *
 * Precedence:
 *   1. Explicit `options.env.XDG_CACHE_HOME` (when `options.env` is supplied and differs from `process.env`)
 *   2. `options.home` (`<home>/.cache/pi-quota`)
 *   3. Ambient `env.XDG_CACHE_HOME`
 *   4. `env.HOME || homedir()` (`<home>/.cache/pi-quota`)
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 * }} [options]
 * @returns {string}
 */
export function resolveCacheDir(options = {}) {
  const env = options.env ?? process.env;
  const explicitXdg = options.env && options.env !== process.env ? nonEmptyString(options.env.XDG_CACHE_HOME) : null;
  const explicitHome = nonEmptyString(options.home);
  const home = explicitHome ?? nonEmptyString(env.HOME) ?? homedir();
  const cacheBase =
    explicitXdg ??
    (explicitHome
      ? join(explicitHome, ".cache")
      : (nonEmptyString(env.XDG_CACHE_HOME) ?? join(home, ".cache")));
  return join(cacheBase, "pi-quota");
}

/**
 * Atomically write text or binary content to `filePath`.
 *
 * @param {string} filePath
 * @param {string | Uint8Array} content
 * @param {{
 *   mode?: number,
 *   dirMode?: number,
 *   encoding?: BufferEncoding,
 *   dotfile?: boolean,
 * }} [options]
 */
export function writeFileAtomically(filePath, content, options = {}) {
  const mode = options.mode ?? 0o600;
  const dirMode = options.dirMode ?? 0o700;
  const dir = dirname(filePath);
  const nonce = randomBytes(6).toString("hex");
  const tmp = options.dotfile
    ? join(dir, `.${basename(filePath)}.${process.pid}.${Date.now()}.${nonce}.tmp`)
    : `${filePath}.${process.pid}.${Date.now()}.${nonce}.tmp`;

  try {
    mkdirSync(dir, { recursive: true, mode: dirMode });
    if (typeof content === "string") {
      writeFileSync(tmp, content, { flag: "wx", mode, encoding: options.encoding ?? "utf-8" });
    } else {
      writeFileSync(tmp, content, { flag: "wx", mode });
    }
    try {
      chmodSync(tmp, mode);
    } catch {
      // Best-effort in environments where chmod is not supported.
    }
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of failed temporary write.
    }
    throw error;
  }
}

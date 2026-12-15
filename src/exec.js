/**
 * The one place that spawns foreign binaries.
 *
 * piQuota delegates GitHub API requests to the user's authenticated `gh` CLI
 * and Antigravity bridge quota reads to Google's `agy` CLI. Callers must
 * degrade on missing binaries, non-zero exits and timeouts; external commands
 * must never make quota collection throw.
 */

import { execFile, spawnSync } from "node:child_process";

export const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * @typedef {Object} CommandResult
 * @property {number | null} status
 * @property {string} stdout
 * @property {string} stderr
 * @property {string | null} error
 * @property {boolean} timedOut
 */

/**
 * Synchronous command runner retained for sync callers (such as the macOS
 * Keychain lookup).
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {{ timeoutMs?: number, env?: Record<string, string | undefined> }} [options]
 * @returns {CommandResult}
 */
export function runCommand(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    maxBuffer: MAX_BUFFER_BYTES,
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env: options.env ?? process.env,
    windowsHide: true,
  });
  const timedOut = Boolean(
    result.error && /ETIMEDOUT/i.test(String(result.error.code ?? result.error.message ?? "")),
  );
  return {
    status: typeof result.status === "number" ? result.status : null,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    error: result.error ? result.error.message : null,
    timedOut,
  };
}

/**
 * Non-blocking command runner using `execFile` (`shell: false`). Never rejects;
 * spawn failures, non-zero exits and timeouts resolve into a `CommandResult`.
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {{ timeoutMs?: number, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<CommandResult>}
 */
export function runCommandAsync(command, args = [], options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        args,
        {
          encoding: "utf-8",
          shell: false,
          maxBuffer: MAX_BUFFER_BYTES,
          timeout: timeoutMs,
          env: options.env ?? process.env,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const out = typeof stdout === "string" ? stdout : "";
          const errOut = typeof stderr === "string" ? stderr : "";
          if (!err) {
            resolve({ status: 0, stdout: out, stderr: errOut, error: null, timedOut: false });
            return;
          }
          const code = /** @type {{ code?: unknown }} */ (err).code;
          const killed = Boolean(/** @type {{ killed?: unknown }} */ (err).killed);
          const signal = /** @type {{ signal?: unknown }} */ (err).signal;
          const timedOut =
            (killed && code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && timeoutMs > 0) ||
            /ETIMEDOUT/i.test(String(code ?? err.message ?? ""));
          if (typeof code === "number" && !killed && !signal && !timedOut) {
            resolve({ status: code, stdout: out, stderr: errOut, error: null, timedOut: false });
            return;
          }
          resolve({
            status: typeof code === "number" ? code : null,
            stdout: out,
            stderr: errOut,
            error: timedOut
              ? `Command timed out after ${timeoutMs}ms (ETIMEDOUT)`
              : (err.message ?? String(err)),
            timedOut,
          });
        },
      );
    } catch (error) {
      resolve({
        status: null,
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error.message : String(error),
        timedOut: false,
      });
    }
  });
}

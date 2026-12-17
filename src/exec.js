/**
 * The one place that spawns foreign binaries.
 *
 * piQuota delegates GitHub API requests to the user's authenticated `gh` CLI
 * and Antigravity bridge quota reads to Google's `agy` CLI. Callers must
 * degrade on missing binaries, non-zero exits and timeouts; external commands
 * must never make quota collection throw.
 */

import { spawn, spawnSync } from "node:child_process";

export const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 500;
const POST_SIGKILL_SETTLE_MS = 200;
const MAX_TIMER_MS = 2_147_483_647;

/** @type {Set<number>} */
const activeChildPids = new Set();

function cleanupActiveChildren() {
  for (const pid of activeChildPids) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Process group already exited (ESRCH) or inaccessible.
    }
  }
  activeChildPids.clear();
}

/** @param {number} pid */
function trackActiveChild(pid) {
  if (activeChildPids.size === 0) {
    process.once("exit", cleanupActiveChildren);
  }
  activeChildPids.add(pid);
}

/** @param {number | undefined} pid */
function untrackActiveChild(pid) {
  if (typeof pid !== "number") return;
  activeChildPids.delete(pid);
  if (activeChildPids.size === 0) {
    process.off("exit", cleanupActiveChildren);
  }
}

/**
 * @typedef {Object} CommandResult
 * @property {number | null} status
 * @property {string} stdout
 * @property {string} stderr
 * @property {string | null} error
 * @property {boolean} timedOut
 */

/**
 * Normalize `timeoutMs` so `undefined`, `NaN`, or non-positive values fall back
 * to `DEFAULT_TIMEOUT_MS` instead of silently disabling the watchdog.
 *
 * @param {unknown} value
 * @returns {number}
 */
function normalizeTimeoutMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.max(1, Math.floor(value)), MAX_TIMER_MS);
}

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
    timeout: normalizeTimeoutMs(options.timeoutMs),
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
 * Non-blocking command runner using `spawn` (`shell: false`, `stdin: "ignore"`).
 * Never rejects; spawn failures, non-zero exits, maxBuffer overflows, and timeouts
 * resolve into a `CommandResult`. On POSIX, spawns detached in its own process
 * group so timeouts and buffer overflows terminate the entire process tree
 * (`SIGTERM` followed by `SIGKILL` after a short grace window).
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {{
 *   timeoutMs?: number,
 *   env?: Record<string, string | undefined>,
 *   maxBuffer?: number,
 *   killGraceMs?: number,
 * }} [options]
 * @returns {Promise<CommandResult>}
 */
export function runCommandAsync(command, args = [], options = {}) {
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
  const maxBuffer = options.maxBuffer ?? MAX_BUFFER_BYTES;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const isPosix = process.platform !== "win32";

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    /** @type {"stdout" | "stderr" | null} */
    let maxBufferStream = null;
    let terminating = false;

    /** @type {Buffer[]} */
    const stdoutChunks = [];
    let stdoutBytes = 0;
    /** @type {Buffer[]} */
    const stderrChunks = [];
    let stderrBytes = 0;

    /** @type {ReturnType<typeof setTimeout> | null} */
    let timeoutTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let killTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let safetyTimer = null;

    const clearTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
    };

    /** @type {number | undefined} */
    let trackedPid;

    /** @param {CommandResult} result */
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      untrackActiveChild(trackedPid);
      trackedPid = undefined;
      resolve(result);
    };

    const decodedStdout = () => (stdoutChunks.length > 0 ? Buffer.concat(stdoutChunks).toString("utf-8") : "");
    const decodedStderr = () => (stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString("utf-8") : "");

    let child;
    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: isPosix,
        env: options.env ?? process.env,
        windowsHide: true,
      });
      if (isPosix && typeof child.pid === "number") {
        trackedPid = child.pid;
        trackActiveChild(trackedPid);
      }
    } catch (error) {
      settle({
        status: null,
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error.message : String(error),
        timedOut: false,
      });
      return;
    }

    /** @param {"SIGTERM" | "SIGKILL"} signal */
    const killTree = (signal) => {
      const pid = child.pid;
      if (!pid) return;
      if (isPosix) {
        try {
          process.kill(-pid, signal);
          return;
        } catch {
          // Fall back to signaling the direct child if process-group kill fails.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    };

    const terminateChild = () => {
      if (terminating) return;
      terminating = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      killTree("SIGTERM");
      killTimer = setTimeout(() => {
        killTimer = null;
        killTree("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        safetyTimer = setTimeout(() => {
          safetyTimer = null;
          settle({
            status: null,
            stdout: decodedStdout(),
            stderr: decodedStderr(),
            error: timedOut
              ? `Command timed out after ${timeoutMs}ms (ETIMEDOUT)`
              : maxBufferStream
                ? `Command ${maxBufferStream} maxBuffer length exceeded (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)`
                : "Command terminated with signal SIGKILL",
            timedOut,
          });
        }, POST_SIGKILL_SETTLE_MS);
        safetyTimer.unref?.();
      }, killGraceMs);
      killTimer.unref?.();
    };

    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      if (settled || terminating) return;
      timedOut = true;
      terminateChild();
    }, timeoutMs);

    /**
     * @param {"stdout" | "stderr"} streamName
     * @param {Buffer[]} chunks
     * @param {Buffer | string} rawChunk
     * @param {number} currentBytes
     * @returns {number}
     */
    const appendChunk = (streamName, chunks, rawChunk, currentBytes) => {
      if (maxBufferStream || settled) return currentBytes;
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (currentBytes + buf.length > maxBuffer) {
        const remaining = maxBuffer - currentBytes;
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          currentBytes += remaining;
        }
        maxBufferStream = streamName;
        terminateChild();
        return currentBytes;
      }
      chunks.push(buf);
      return currentBytes + buf.length;
    };

    child.stdout?.on("data", (chunk) => {
      stdoutBytes = appendChunk("stdout", stdoutChunks, chunk, stdoutBytes);
    });
    child.stderr?.on("data", (chunk) => {
      stderrBytes = appendChunk("stderr", stderrChunks, chunk, stderrBytes);
    });

    child.on("error", (err) => {
      settle({
        status: null,
        stdout: decodedStdout(),
        stderr: decodedStderr(),
        error: err.message ?? String(err),
        timedOut: false,
      });
    });

    child.on("close", (code, signal) => {
      const stdout = decodedStdout();
      const stderr = decodedStderr();
      if (timedOut) {
        settle({
          status: null,
          stdout,
          stderr,
          error: `Command timed out after ${timeoutMs}ms (ETIMEDOUT)`,
          timedOut: true,
        });
        return;
      }
      if (maxBufferStream) {
        settle({
          status: null,
          stdout,
          stderr,
          error: `Command ${maxBufferStream} maxBuffer length exceeded (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)`,
          timedOut: false,
        });
        return;
      }
      if (typeof code === "number" && !signal) {
        settle({ status: code, stdout, stderr, error: null, timedOut: false });
        return;
      }
      settle({
        status: typeof code === "number" ? code : null,
        stdout,
        stderr,
        error: signal ? `Command terminated with signal ${signal}` : "Command terminated unexpectedly",
        timedOut: false,
      });
    });
  });
}

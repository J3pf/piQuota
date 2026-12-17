/**
 * Subprocess execution tests for `src/exec.js` (`runCommandAsync`).
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runCommandAsync } from "../src/exec.js";

test("runCommandAsync closes stdin so children reading stdin exit immediately instead of hanging", async () => {
  const start = Date.now();
  const result = await runCommandAsync(
    process.execPath,
    ["-e", 'process.stdin.resume(); process.stdin.on("end", () => { process.stdout.write("eof"); });'],
    { timeoutMs: 5_000 },
  );
  const elapsed = Date.now() - start;
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "eof");
  assert.equal(result.timedOut, false);
  assert.equal(result.error, null);
  assert.ok(elapsed < 2_000, `expected immediate EOF on stdin, took ${elapsed}ms`);
});

test("runCommandAsync escalates SIGTERM to SIGKILL when a timed-out child ignores SIGTERM", async () => {
  const start = Date.now();
  const result = await runCommandAsync(
    process.execPath,
    ["-e", 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000);'],
    { timeoutMs: 80, killGraceMs: 120 },
  );
  const elapsed = Date.now() - start;
  assert.equal(result.status, null);
  assert.equal(result.timedOut, true);
  assert.match(result.error ?? "", /ETIMEDOUT|timed out/i);
  assert.ok(elapsed < 2_500, `expected SIGKILL escalation to finish promptly, took ${elapsed}ms`);
});

test("runCommandAsync kills grandchild processes in the detached process group on POSIX timeout", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group kill test");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-exec-pgid-"));
  const pidFile = join(dir, "grandchild.pid");
  const pidTmp = `${pidFile}.tmp`;
  try {
    const script = [
      'const { spawn } = require("node:child_process");',
      'const { renameSync, writeFileSync } = require("node:fs");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      `writeFileSync(${JSON.stringify(pidTmp)}, String(child.pid));`,
      `renameSync(${JSON.stringify(pidTmp)}, ${JSON.stringify(pidFile)});`,
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const runPromise = runCommandAsync(process.execPath, ["-e", script], { timeoutMs: 1_200, killGraceMs: 150 });

    // Poll for grandchild PID file (up to 2s) instead of relying on a fixed sleep.
    let grandchildPid = 0;
    const pollDeadline = Date.now() + 2_000;
    while (Date.now() < pollDeadline) {
      if (existsSync(pidFile)) {
        const parsed = Number(readFileSync(pidFile, "utf-8").trim());
        if (Number.isInteger(parsed) && parsed > 0) {
          grandchildPid = parsed;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, "grandchild PID file was not written within 2s");

    const result = await runPromise;
    assert.equal(result.timedOut, true);

    // Poll briefly for kernel reap instead of a fixed 80ms sleep.
    let alive = true;
    const reapDeadline = Date.now() + 1_000;
    while (Date.now() < reapDeadline) {
      try {
        process.kill(grandchildPid, 0);
      } catch (err) {
        if (/** @type {{ code?: string }} */ (err)?.code === "ESRCH") {
          alive = false;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    if (alive) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {}
    }
    assert.equal(alive, false, `grandchild PID ${grandchildPid} should have been terminated with process group`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runCommandAsync enforces maxBuffer and resolves cleanly without rejecting", async () => {
  const result = await runCommandAsync(
    process.execPath,
    ["-e", 'process.stdout.write("A".repeat(64 * 1024))'],
    { timeoutMs: 5_000, maxBuffer: 1024, killGraceMs: 100 },
  );
  assert.equal(result.status, null);
  assert.equal(result.timedOut, false);
  assert.match(result.error ?? "", /maxBuffer/i);
  assert.ok(Buffer.byteLength(result.stdout, "utf-8") <= 1024);
});

test("L2-4: maxBuffer termination clears timeoutTimer so slow-dying child is never misreported as ETIMEDOUT", async () => {
  // Child ignores SIGTERM and immediately overflows maxBuffer. Even though
  // timeoutMs (120ms) is shorter than killGraceMs (300ms), timeoutTimer must be
  // cancelled on maxBuffer so the error stays ERR_CHILD_PROCESS_STDIO_MAXBUFFER.
  const result = await runCommandAsync(
    process.execPath,
    ["-e", 'process.on("SIGTERM", () => {}); process.stdout.write("B".repeat(16 * 1024)); setInterval(() => {}, 1000);'],
    { timeoutMs: 120, maxBuffer: 512, killGraceMs: 300 },
  );
  assert.equal(result.status, null);
  assert.equal(result.timedOut, false);
  assert.match(result.error ?? "", /maxBuffer/i);
  assert.doesNotMatch(result.error ?? "", /ETIMEDOUT/i);

  // Invalid/non-positive timeoutMs falls back cleanly to default watchdog without failing.
  const okWithZero = await runCommandAsync(
    process.execPath,
    ["-e", 'process.stdout.write("ok")'],
    { timeoutMs: 0 },
  );
  assert.equal(okWithZero.status, 0);
  assert.equal(okWithZero.stdout, "ok");
  assert.equal(okWithZero.timedOut, false);
});

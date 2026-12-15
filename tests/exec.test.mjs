/**
 * Subprocess execution tests for `src/exec.js` (`runCommandAsync`).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  try {
    const script = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const result = await runCommandAsync(process.execPath, ["-e", script], { timeoutMs: 250, killGraceMs: 150 });
    assert.equal(result.timedOut, true);

    const grandchildPid = Number(readFileSync(pidFile, "utf-8").trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    // Allow brief kernel reap time then confirm grandchild is gone.
    await new Promise((r) => setTimeout(r, 80));
    let alive = true;
    try {
      process.kill(grandchildPid, 0);
    } catch (err) {
      alive = /** @type {{ code?: string }} */ (err)?.code !== "ESRCH";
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

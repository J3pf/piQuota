import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_NOTIFY_THRESHOLDS,
  dispatchDesktopNotification,
  notifyReport,
  parseThresholds,
  resolveNotifyStatePath,
} from "../src/notify.js";

const NOW = Date.parse("2026-10-04T05:00:00.000Z");

function makeReport(usedPercent, overrides = {}) {
  const resetsAt = overrides.resetsAt ?? "2026-10-04T10:00:00.000Z";
  return {
    providers: [
      {
        family: overrides.family ?? "claude",
        label: overrides.label ?? "Claude (Pi)",
        account: "alice@example.com",
        plan: "pro",
        sourceKind: overrides.sourceKind ?? "pi",
        primaryWindowId: "5h",
        ok: overrides.ok ?? true,
        notConfigured: overrides.notConfigured ?? false,
        error: overrides.error ?? null,
        windows: [
          {
            id: "5h",
            label: "5h window",
            usedPercent,
            remainingPercent: 100 - usedPercent,
            resetsAt,
            resetsInSec: overrides.resetsInSec ?? 3600,
            windowSeconds: 18000,
            note: null,
          },
        ],
      },
    ],
  };
}

test("resolveNotifyStatePath honors statePath, XDG_STATE_HOME, home, and env.HOME", () => {
  assert.equal(resolveNotifyStatePath({ statePath: "/custom/notify.json" }), "/custom/notify.json");
  assert.equal(
    resolveNotifyStatePath({ env: { XDG_STATE_HOME: "/xdg/state" }, home: "/ignored" }),
    "/xdg/state/pi-quota/notify-state.json",
  );
  assert.equal(
    resolveNotifyStatePath({ env: {}, home: "/h/user" }),
    "/h/user/.local/state/pi-quota/notify-state.json",
  );
  assert.equal(
    resolveNotifyStatePath({ env: { HOME: "/env/user" } }),
    "/env/user/.local/state/pi-quota/notify-state.json",
  );
});

test("parseThresholds parses, deduplicates, sorts ascending, and falls back to defaults", () => {
  assert.deepEqual(parseThresholds({ env: {} }), [...DEFAULT_NOTIFY_THRESHOLDS]);
  assert.deepEqual(parseThresholds({ env: { PI_QUOTA_NOTIFY_THRESHOLDS: "95, 50, 95, 75" } }), [50, 75, 95]);
  assert.deepEqual(parseThresholds({ thresholds: [100, 60, 0, -5, 101, NaN, Infinity] }), [60, 100]);
  assert.deepEqual(parseThresholds({ env: { PI_QUOTA_NOTIFY_THRESHOLDS: "abc,0,-1" } }), [...DEFAULT_NOTIFY_THRESHOLDS]);
});

test("notifyReport enforces per-window threshold hysteresis, critical urgency, and reset recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-notify-"));
  const statePath = join(dir, "notify-state.json");
  const dispatched = [];
  const dispatch = async (event) => {
    dispatched.push(event);
  };

  try {
    // Below first threshold: no alert, no state file written.
    const r0 = await notifyReport(makeReport(55), { statePath, now: NOW, dispatch });
    assert.equal(r0.events.length, 0);
    assert.equal(r0.stateChanged, false);
    assert.equal(existsSync(statePath), false);

    // Cross 80% -> normal urgency alert, state persisted atomically.
    const r1 = await notifyReport(makeReport(82), { statePath, now: NOW + 1_000, dispatch });
    assert.equal(r1.events.length, 1);
    assert.equal(r1.events[0].type, "threshold");
    assert.equal(r1.events[0].threshold, 80);
    assert.equal(r1.events[0].urgency, "normal");
    assert.equal(r1.stateChanged, true);
    assert.equal(existsSync(statePath), true);

    // Stay in [80, 95): suppressed by hysteresis, no rewrite.
    const r2 = await notifyReport(makeReport(89), { statePath, now: NOW + 2_000, dispatch });
    assert.equal(r2.events.length, 0);
    assert.equal(r2.stateChanged, false);

    // Cross 95% -> critical urgency alert.
    const r3 = await notifyReport(makeReport(96), { statePath, now: NOW + 3_000, dispatch });
    assert.equal(r3.events.length, 1);
    assert.equal(r3.events[0].threshold, 95);
    assert.equal(r3.events[0].urgency, "critical");

    // Reset recovery via usedPercent <= 10 -> normal urgency reset alert.
    const r4 = await notifyReport(makeReport(4), { statePath, now: NOW + 4_000, dispatch });
    assert.equal(r4.events.length, 1);
    assert.equal(r4.events[0].type, "reset");
    assert.equal(r4.events[0].urgency, "normal");
    assert.equal(r4.events[0].title, "Claude quota reset");

    // Repeated low usage after reset does not re-fire.
    const r5 = await notifyReport(makeReport(6), { statePath, now: NOW + 5_000, dispatch });
    assert.equal(r5.events.length, 0);
    assert.equal(r5.stateChanged, false);

    // Cross 80% again, then resetsAt advances > 60s with usedPercent = 35 (< prev.lastThreshold 80) -> reset recovery.
    await notifyReport(makeReport(85, { resetsAt: "2026-10-04T10:00:00.000Z" }), { statePath, now: NOW + 6_000, dispatch });
    const r6 = await notifyReport(makeReport(35, { resetsAt: "2026-10-04T15:00:00.000Z" }), {
      statePath,
      now: NOW + 7_000,
      dispatch,
    });
    assert.equal(r6.events.length, 1);
    assert.equal(r6.events[0].type, "reset");
    assert.equal(r6.events[0].title, "Claude quota reset");

    // Verify state file persists clean JSON without emails or secrets.
    const savedRaw = readFileSync(statePath, "utf-8");
    assert.equal(savedRaw.includes("alice@example.com"), false);
    const saved = JSON.parse(savedRaw);
    assert.equal(saved.windows["claude:pi:5h"].lastThreshold, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatchDesktopNotification uses safe argv passing on Linux and macOS and degrades on missing binary", async () => {
  const calls = [];
  const fakeRun = async (cmd, args) => {
    calls.push({ cmd, args });
    return { status: 0, stdout: "", stderr: "", error: null, timedOut: false };
  };

  const trickyEvent = {
    type: "threshold",
    key: "claude:pi:5h",
    family: "claude",
    windowId: "5h",
    threshold: 95,
    usedPercent: 97,
    urgency: "critical",
    title: '-flag "Claude" $(whoami)',
    body: "5h window `rm -rf` 'crossed' 95%",
  };

  const linuxOk = await dispatchDesktopNotification(trickyEvent, { platform: "linux", runCommand: fakeRun });
  assert.equal(linuxOk, true);
  assert.equal(calls[0].cmd, "notify-send");
  assert.deepEqual(calls[0].args, [
    "-a",
    "piQuota",
    "-u",
    "critical",
    "--",
    trickyEvent.title,
    trickyEvent.body,
  ]);

  const macOk = await dispatchDesktopNotification(trickyEvent, { platform: "darwin", runCommand: fakeRun });
  assert.equal(macOk, true);
  assert.equal(calls[1].cmd, "osascript");
  assert.deepEqual(calls[1].args, [
    "-e",
    "on run argv",
    "-e",
    "display notification (item 1 of argv) with title (item 2 of argv)",
    "-e",
    "end run",
    "--",
    trickyEvent.body,
    trickyEvent.title,
  ]);

  // Missing binary / spawn error never throws.
  const failingRun = async () => {
    throw new Error("ENOENT");
  };
  const failed = await dispatchDesktopNotification(trickyEvent, { platform: "linux", runCommand: failingRun });
  assert.equal(failed, false);
});

test("notifyReport disambiguates multi-account providers sharing family+sourceKind without colliding or leaking emails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-notify-multi-"));
  try {
    const statePath = join(dir, "notify-state.json");
    const dispatched = [];
    const runCommand = async (cmd, args) => {
      dispatched.push({ cmd, args });
      return { status: 0, stdout: "", stderr: "", error: null, timedOut: false };
    };
    const report = {
      providers: [
        {
          family: "codex",
          label: "Codex (Pi)",
          account: "alice@example.com",
          sourceKind: "pi",
          ok: true,
          windows: [{ id: "5h", label: "5h window", usedPercent: 85, remainingPercent: 15, resetsAt: "2030-01-01T05:00:00.000Z" }],
        },
        {
          family: "codex",
          label: "Codex (Pi)",
          account: "bob@example.com",
          sourceKind: "pi",
          ok: true,
          windows: [{ id: "5h", label: "5h window", usedPercent: 5, remainingPercent: 95, resetsAt: "2030-01-01T05:00:00.000Z" }],
        },
      ],
    };

    const first = await notifyReport(report, { statePath, platform: "linux", runCommand, now: 1_900_000_000_000 });
    assert.equal(first.events.length, 1, "account 2 at 5% must not emit a false reset for account 1 at 85%");
    assert.equal(first.events[0].type, "threshold");
    assert.equal(first.events[0].threshold, 80);

    // Repeat run with identical state emits zero duplicate alerts.
    const second = await notifyReport(report, { statePath, platform: "linux", runCommand, now: 1_900_000_060_000 });
    assert.equal(second.events.length, 0);

    // Persisted state must not leak raw email addresses.
    const rawState = readFileSync(statePath, "utf8");
    assert.equal(rawState.includes("alice@example.com"), false);
    assert.equal(rawState.includes("bob@example.com"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

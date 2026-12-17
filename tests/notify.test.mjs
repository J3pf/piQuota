import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { sanitizeReportForExport } from "../src/model.js";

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

test("JD3-002: multi-account hysteresis keys stay invariant across live vs cached sanitized reports and sibling failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-notify-jd3-002-"));
  try {
    const statePath = join(dir, "notify-state.json");
    const dispatched = [];
    const dispatch = async (event) => {
      dispatched.push(event);
    };

    // Case A: Two email accounts in the same (family, sourceKind) group.
    const liveEmailReport = {
      providers: [
        {
          family: "codex",
          label: "Codex (Pi)",
          account: "alice@example.com",
          source: "/home/u/.pi/agent/auth.json",
          sourceKind: "pi",
          ok: true,
          windows: [{ id: "5h", label: "5h window", usedPercent: 85, remainingPercent: 15, resetsAt: "2030-01-01T05:00:00.000Z" }],
        },
        {
          family: "codex",
          label: "Codex (Pi)",
          account: "bob@example.com",
          source: "/home/u/.pi/agent/auth.json",
          sourceKind: "pi",
          ok: true,
          windows: [{ id: "5h", label: "5h window", usedPercent: 10, remainingPercent: 90, resetsAt: "2030-01-01T05:00:00.000Z" }],
        },
      ],
      byFamily: {},
      warnings: [],
    };

    // 1. Live unsanitized report fires threshold once for account 0 with deterministic `idx0` key.
    const liveRun = await notifyReport(liveEmailReport, { statePath, now: NOW, dispatch });
    assert.equal(liveRun.events.length, 1);
    assert.equal(liveRun.events[0].key, "codex:pi:5h:idx0");

    // 2. Subsequent warm cache hit (`sanitizeReportForExport()`) produces ZERO duplicate alerts!
    const cachedEmailReport = sanitizeReportForExport(liveEmailReport);
    assert.equal(cachedEmailReport.providers[0].account, "<email>");
    assert.equal(cachedEmailReport.providers[1].account, "<email>");
    const cachedRun = await notifyReport(cachedEmailReport, { statePath, now: NOW + 10_000, dispatch });
    assert.equal(cachedRun.events.length, 0, "sanitized cached report must not emit duplicate alert");
    assert.equal(cachedRun.stateChanged, false);

    // 3. Sibling account 1 fails transiently (`ok: false`): account 0 keeps `:idx0` and emits ZERO duplicate alerts!
    const sibling1Failed = {
      providers: [
        liveEmailReport.providers[0],
        { ...liveEmailReport.providers[1], ok: false, windows: [], error: "HTTP 503" },
      ],
    };
    const partialRun1 = await notifyReport(sibling1Failed, { statePath, now: NOW + 20_000, dispatch });
    assert.equal(partialRun1.events.length, 0, "failing sibling 1 must not drop multi-account suffix on account 0");

    // 4. Sibling account 0 fails transiently (`ok: false`) while account 1 crosses 80%: account 1 gets `:idx1`, not `:idx0` or bare!
    const sibling0Failed = {
      providers: [
        { ...liveEmailReport.providers[0], ok: false, windows: [], error: "HTTP 503" },
        {
          ...liveEmailReport.providers[1],
          windows: [{ id: "5h", label: "5h window", usedPercent: 86, remainingPercent: 14, resetsAt: "2030-01-01T05:00:00.000Z" }],
        },
      ],
    };
    const partialRun2 = await notifyReport(sibling0Failed, { statePath, now: NOW + 30_000, dispatch });
    assert.equal(partialRun2.events.length, 1);
    assert.equal(partialRun2.events[0].key, "codex:pi:5h:idx1", "failing sibling 0 must not shift surviving sibling 1 index");

    // 5. Case B: Two distinct non-email accounts (`acct_1111…`, `acct_2222…`) get stable hashed keys across live, cached, and partial failure.
    const distinctStatePath = join(dir, "notify-distinct.json");
    const liveDistinct = {
      providers: [
        {
          family: "codex",
          label: "Codex (Pi)",
          account: "acct_1111…",
          source: "/store/a/auth.json",
          sourceKind: "pi",
          ok: true,
          windows: [{ id: "5h", label: "5h window", usedPercent: 84, remainingPercent: 16, resetsAt: "2030-01-01T05:00:00.000Z" }],
        },
        {
          family: "codex",
          label: "Codex (Pi)",
          account: "acct_2222…",
          source: "/store/b/auth.json",
          sourceKind: "pi",
          ok: true,
          windows: [{ id: "5h", label: "5h window", usedPercent: 15, remainingPercent: 85, resetsAt: "2030-01-01T05:00:00.000Z" }],
        },
      ],
      byFamily: {},
      warnings: [],
    };
    const d1 = await notifyReport(liveDistinct, { statePath: distinctStatePath, now: NOW, dispatch });
    assert.equal(d1.events.length, 1);
    assert.match(d1.events[0].key, /^codex:pi:5h:[0-9a-f]{8}$/);
    const d2 = await notifyReport(sanitizeReportForExport(liveDistinct), {
      statePath: distinctStatePath,
      now: NOW + 10_000,
      dispatch,
    });
    assert.equal(d2.events.length, 0);
    const d3 = await notifyReport(
      {
        providers: [
          liveDistinct.providers[0],
          { ...liveDistinct.providers[1], ok: false, windows: [], error: "HTTP 503" },
        ],
      },
      { statePath: distinctStatePath, now: NOW + 20_000, dispatch },
    );
    assert.equal(d3.events.length, 0, "distinct non-email sibling failure must not cause duplicate alert");

    // Persisted state contains zero raw emails.
    const rawState = readFileSync(statePath, "utf-8");
    assert.equal(rawState.includes("alice@example.com"), false);
    assert.equal(rawState.includes("bob@example.com"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD3-I06: backward resetsAt shift never re-fires a duplicate threshold alert while forward shift still fires", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-notify-jd3-i06-"));
  const statePath = join(dir, "notify-state.json");
  const dispatched = [];
  const dispatch = async (event) => {
    dispatched.push(event);
  };
  try {
    // Cross 80% on window ending at 10:00Z.
    const first = await notifyReport(makeReport(84, { resetsAt: "2026-10-04T10:00:00.000Z" }), {
      statePath,
      now: NOW,
      dispatch,
    });
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0].type, "threshold");

    // Backward resetsAt shift (-5 minutes, e.g. sticky-cache restore or clock jitter): must NOT re-fire!
    const backward = await notifyReport(makeReport(84, { resetsAt: "2026-10-04T09:55:00.000Z" }), {
      statePath,
      now: NOW + 30_000,
      dispatch,
    });
    assert.equal(backward.events.length, 0, "backward resetsAt shift must not emit duplicate threshold alert");
    assert.equal(backward.stateChanged, false);

    // Forward resetsAt shift (+5 hours, new window cycle already above 80%): DOES fire once for the new cycle.
    const forward = await notifyReport(makeReport(84, { resetsAt: "2026-10-04T15:00:00.000Z" }), {
      statePath,
      now: NOW + 60_000,
      dispatch,
    });
    assert.equal(forward.events.length, 1, "forward resetsAt shift into new window cycle must fire threshold alert");
    assert.equal(forward.events[0].type, "threshold");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notifyReport persists notify-state.json before async dispatch and formats resetsInSec <= 0 as resetting now", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-notify-order-"));
  const statePath = join(dir, "notify-state.json");
  let persistedBeforeDispatch = false;
  let concurrentEvents = -1;
  try {
    const report = makeReport(85, { resetsInSec: 0 });
    const result = await notifyReport(report, {
      statePath,
      now: NOW,
      dispatch: async () => {
        persistedBeforeDispatch = existsSync(statePath);
        const concurrent = await notifyReport(report, {
          statePath,
          now: NOW + 1_000,
          dispatch: () => {},
        });
        concurrentEvents = concurrent.events.length;
      },
    });
    assert.equal(result.events.length, 1);
    assert.equal(persistedBeforeDispatch, true, "notify-state.json must be written before awaiting async dispatch");
    assert.equal(concurrentEvents, 0, "concurrent caller during dispatch must not emit duplicate alert");
    assert.match(result.events[0].body, /resetting now/);
    assert.doesNotMatch(result.events[0].body, /resets in now/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L1-1: thresholds <= 10 never oscillate between alert and reset on repeated polls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-notify-l1-1-"));
  const statePath = join(dir, "notify-state.json");
  try {
    const first = await notifyReport(makeReport(8), {
      statePath,
      now: NOW,
      thresholds: [5, 50],
      dispatch: () => {},
    });
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0].type, "threshold");
    assert.equal(first.events[0].threshold, 5);

    // Repeating at 8% (<= RECOVERY_USED_MAX=10, still >= threshold 5) must emit ZERO events.
    const second = await notifyReport(makeReport(8), {
      statePath,
      now: NOW + 60_000,
      thresholds: [5, 50],
      dispatch: () => {},
    });
    assert.equal(second.events.length, 0, "must not falsely emit reset while threshold 5 is still crossed");
    assert.equal(second.stateChanged, false);

    // Dropping below the lowest threshold (used=2, crossed=0) DOES emit reset cleanly.
    const reset = await notifyReport(makeReport(2), {
      statePath,
      now: NOW + 120_000,
      thresholds: [5, 50],
      dispatch: () => {},
    });
    assert.equal(reset.events.length, 1);
    assert.equal(reset.events[0].type, "reset");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L1-5 & P1-6: notifyReport skips sticky-cache, redacts keys, prunes 30d stale entries, and dispatches concurrently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-notify-l1-5-"));
  const statePath = join(dir, "notify-state.json");
  try {
    // 1. Seed a stale entry older than 30 days and verify it gets pruned.
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        windows: {
          "ancient:pi:5h": { lastThreshold: 80, resetsAt: null, updatedAt: NOW - 35 * 86_400_000 },
        },
      }),
    );

    // 2. Sticky-cache snapshot above 80% must NEVER emit a notification.
    const stickyReport = makeReport(96);
    stickyReport.providers[0].provenance = "sticky-cache";
    const stickyRes = await notifyReport(stickyReport, { statePath, now: NOW, dispatch: () => {} });
    assert.equal(stickyRes.events.length, 0, "sticky-cache providers must never trigger alerts");
    assert.equal(stickyRes.stateChanged, true, "pruning ancient entry persists cleaned state");
    const prunedState = JSON.parse(readFileSync(statePath, "utf-8"));
    assert.equal("ancient:pi:5h" in prunedState.windows, false, "entries older than 30 days must be pruned");

    // 3. Key fields containing emails/tokens are redacted, and multiple events dispatch concurrently.
    const multiReport = {
      providers: [
        {
          family: "claude",
          label: "Claude (Pi)",
          account: "alice@example.com",
          sourceKind: "pi",
          primaryWindowId: "user@secret.io",
          ok: true,
          windows: [{ id: "user@secret.io", label: "5h", usedPercent: 90, remainingPercent: 10, resetsAt: null }],
        },
        {
          family: "codex",
          label: "Codex (Pi)",
          account: "bob@example.com",
          sourceKind: "pi",
          primaryWindowId: "5h",
          ok: true,
          windows: [{ id: "5h", label: "5h", usedPercent: 95, remainingPercent: 5, resetsAt: null }],
        },
      ],
    };
    let activeDispatches = 0;
    let maxConcurrent = 0;
    const multiRes = await notifyReport(multiReport, {
      statePath,
      now: NOW + 1_000,
      dispatch: async () => {
        activeDispatches += 1;
        maxConcurrent = Math.max(maxConcurrent, activeDispatches);
        await new Promise((resolve) => setTimeout(resolve, 25));
        activeDispatches -= 1;
      },
    });
    assert.equal(multiRes.events.length, 2);
    assert.equal(maxConcurrent, 2, "multiple desktop notifications must dispatch concurrently via Promise.all");
    const savedRaw = readFileSync(statePath, "utf-8");
    assert.equal(savedRaw.includes("user@secret.io"), false, "window.id emails must be redacted in notify-state.json");
    assert.equal(multiRes.events[0].key, "claude:pi:<email>");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

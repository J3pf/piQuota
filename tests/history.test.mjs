import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  attachHistoryToReport,
  computeRecentBurnPctPerHour,
  MAX_SAMPLES_PER_KEY,
  readHistory,
  recordHistory,
  renderSparkline,
  resolveHistoryPath,
} from "../src/history.js";

const BASE_NOW = 1_800_000_000_000;

function tempDir() {
  return mkdtempSync(join(tmpdir(), "pi-quota-history-"));
}

/**
 * @param {number} usedPercent
 * @param {Record<string, any>} [overrides]
 */
function makeReport(usedPercent, overrides = {}) {
  const provider = {
    family: "claude",
    label: "Claude (Pi)",
    account: "alice@example.com",
    plan: "pro",
    source: "/home/alice/.pi/agent/auth.json",
    sourceKind: "pi",
    provenance: "live-api",
    ok: true,
    error: null,
    updatedAt: new Date(BASE_NOW).toISOString(),
    expiresInMin: 60,
    windows: [
      {
        id: "5h",
        label: "5h window",
        usedPercent,
        remainingPercent: 100 - usedPercent,
        resetsAt: new Date(BASE_NOW + 3 * 3600_000).toISOString(),
        resetsInSec: 3 * 3600,
        windowSeconds: 5 * 3600,
        note: null,
      },
    ],
    ...overrides,
  };
  return {
    engine: "pi-quota",
    schemaVersion: 1,
    readOnly: true,
    generatedAt: new Date(BASE_NOW).toISOString(),
    sources: [],
    warnings: [],
    providers: [provider],
    byFamily: { [provider.family]: [provider] },
  };
}

test("resolveHistoryPath honors historyPath, explicit XDG_STATE_HOME, home, and ambient env", () => {
  assert.equal(resolveHistoryPath({ historyPath: "/tmp/custom-history.json" }), "/tmp/custom-history.json");
  assert.equal(
    resolveHistoryPath({ home: "/home/u", env: { XDG_STATE_HOME: "/xdg/state" } }),
    "/xdg/state/pi-quota/history.json",
  );
  assert.equal(
    resolveHistoryPath({ home: "/home/u", env: {} }),
    "/home/u/.local/state/pi-quota/history.json",
  );
  assert.equal(
    resolveHistoryPath({ env: { HOME: "/env/home" } }),
    "/env/home/.local/state/pi-quota/history.json",
  );

  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = "/ambient/state";
  try {
    assert.equal(
      resolveHistoryPath({ home: "/explicit/home" }),
      "/explicit/home/.local/state/pi-quota/history.json",
      "options.home must take precedence over ambient XDG_STATE_HOME",
    );
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  }
});

test("renderSparkline maps 0..100 onto Unicode blocks, enforces min 2 samples, and caps to maxBars", () => {
  assert.equal(renderSparkline(null), null);
  assert.equal(renderSparkline([]), null);
  assert.equal(renderSparkline([{ ts: BASE_NOW, used: 25 }]), null);
  assert.equal(renderSparkline([{ ts: BASE_NOW, used: 0 }, { ts: BASE_NOW + 60_000, used: 50 }, { ts: BASE_NOW + 120_000, used: 100 }]), "▁▅█");
  assert.equal(renderSparkline([0, 14, 29, 43, 57, 71, 86, 100]), "▁▂▃▄▅▆▇█");

  // Caps to last maxBars samples
  const many = [0, 0, 0, 0, 50, 75, 100, 100, 100, 100];
  assert.equal(renderSparkline(many, 4), "████");
  assert.equal(renderSparkline(many)?.length, 8);
});

test("computeRecentBurnPctPerHour measures 5m-120m slope and isolates post-reset burn after >= 15pp drop", () => {
  // Too few samples or span < 5m -> null
  assert.equal(computeRecentBurnPctPerHour([], BASE_NOW), null);
  assert.equal(computeRecentBurnPctPerHour([{ ts: BASE_NOW - 60_000, used: 10 }, { ts: BASE_NOW, used: 20 }], BASE_NOW), null);

  // 15pp over 30m -> 30.0 %/hour
  assert.equal(
    computeRecentBurnPctPerHour(
      [
        { ts: BASE_NOW - 30 * 60_000, used: 10 },
        { ts: BASE_NOW, used: 25 },
      ],
      BASE_NOW,
    ),
    30,
  );

  // Flat usage -> 0 %/hour
  assert.equal(
    computeRecentBurnPctPerHour(
      [
        { ts: BASE_NOW - 20 * 60_000, used: 40 },
        { ts: BASE_NOW, used: 40 },
      ],
      BASE_NOW,
    ),
    0,
  );

  // Small negative jitter (< 15pp) -> null
  assert.equal(
    computeRecentBurnPctPerHour(
      [
        { ts: BASE_NOW - 20 * 60_000, used: 40 },
        { ts: BASE_NOW, used: 38 },
      ],
      BASE_NOW,
    ),
    null,
  );

  // Reset drop (>= 15pp) followed by 2 post-reset samples -> measures ONLY post-reset slope (15pp in 30m = 30%/h)
  const postReset = [
    { ts: BASE_NOW - 90 * 60_000, used: 70 },
    { ts: BASE_NOW - 60 * 60_000, used: 95 },
    { ts: BASE_NOW - 30 * 60_000, used: 5 },
    { ts: BASE_NOW, used: 20 },
  ];
  assert.equal(computeRecentBurnPctPerHour(postReset, BASE_NOW), 30);

  // Reset drop with only 1 sample after reset -> null
  const singleAfterReset = [
    { ts: BASE_NOW - 60 * 60_000, used: 95 },
    { ts: BASE_NOW, used: 5 },
  ];
  assert.equal(computeRecentBurnPctPerHour(singleAfterReset, BASE_NOW), null);

  // Samples older than 120 minutes are ignored
  const stale = [
    { ts: BASE_NOW - 180 * 60_000, used: 10 },
    { ts: BASE_NOW - 130 * 60_000, used: 50 },
  ];
  assert.equal(computeRecentBurnPctPerHour(stale, BASE_NOW), null);
});

test("recordHistory enforces 60s/0.5pp spacing, 48-sample ring cap, 14-day pruning, sticky-cache skip, and atomic writes", () => {
  const dir = tempDir();
  const historyPath = join(dir, "state", "history.json");
  try {
    // 1. Initial write
    const first = recordHistory(makeReport(10), { historyPath, now: BASE_NOW });
    assert.equal(first.stateChanged, true);
    assert.equal(existsSync(historyPath), true);
    assert.deepEqual(readdirSync(join(dir, "state")), ["history.json"]);
    const mode = statSync(historyPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // 2. Warm tick (< 60s and < 0.5pp change) skips write
    const skipped = recordHistory(makeReport(10.3), { historyPath, now: BASE_NOW + 30_000 });
    assert.equal(skipped.stateChanged, false);
    assert.equal(skipped.series["claude:pi:5h"].length, 1);

    // 3. Large jump (>= 0.5pp) within < 60s DOES record
    const jumped = recordHistory(makeReport(11.0), { historyPath, now: BASE_NOW + 30_000 });
    assert.equal(jumped.stateChanged, true);
    assert.equal(jumped.series["claude:pi:5h"].length, 2);

    // 4. sticky-cache and failed providers are never appended
    const sticky = recordHistory(makeReport(99, { provenance: "sticky-cache" }), { historyPath, now: BASE_NOW + 120_000 });
    assert.equal(sticky.stateChanged, false);
    assert.equal(sticky.series["claude:pi:5h"].length, 2);

    const failed = recordHistory(makeReport(99, { ok: false }), { historyPath, now: BASE_NOW + 180_000 });
    assert.equal(failed.stateChanged, false);
    assert.equal(failed.series["claude:pi:5h"].length, 2);

    // 5. Ring buffer caps at MAX_SAMPLES_PER_KEY (48)
    for (let i = 1; i <= 60; i += 1) {
      recordHistory(makeReport(i % 100), { historyPath, now: BASE_NOW + i * 120_000 });
    }
    const afterCap = readHistory({ historyPath });
    assert.equal(afterCap.series["claude:pi:5h"].length, MAX_SAMPLES_PER_KEY);
    assert.equal(afterCap.series["claude:pi:5h"][0].used, 13);
    assert.equal(afterCap.series["claude:pi:5h"].at(-1)?.used, 60);

    // 6. Stale keys older than 14 days are pruned
    const futureNow = BASE_NOW + 60 * 120_000 + 15 * 86_400_000;
    const pruned = recordHistory({ providers: [] }, { historyPath, now: futureNow });
    assert.equal(pruned.stateChanged, true);
    assert.deepEqual(Object.keys(pruned.series), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recordHistory writes redaction-safe multi-account keys with zero raw emails or tokens", () => {
  const dir = tempDir();
  const historyPath = join(dir, "history.json");
  try {
    const p1 = makeReport(20, {
      family: "codex",
      account: "alice.secret@example.com",
      source: "/home/alice/.pi/agent/auth.json",
    }).providers[0];
    const p2 = makeReport(65, {
      family: "codex",
      account: "bob.secret@example.com",
      source: "/home/bob/.pi/agent/auth.json",
    }).providers[0];
    const report = { providers: [p1, p2], byFamily: { codex: [p1, p2] } };

    const res = recordHistory(report, { historyPath, now: BASE_NOW });
    assert.equal(res.stateChanged, true);
    assert.equal(Object.keys(res.series).length, 2);
    const raw = readFileSync(historyPath, "utf-8");
    assert.equal(raw.includes("alice.secret@example.com"), false);
    assert.equal(raw.includes("bob.secret@example.com"), false);
    assert.deepEqual(Object.keys(res.series).sort(), ["codex:pi:5h:idx0", "codex:pi:5h:idx1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachHistoryToReport enriches healthy windows with sparkline and recentBurnPctPerHour without mutating input", () => {
  const dir = tempDir();
  const historyPath = join(dir, "history.json");
  try {
    const r1 = makeReport(10);
    const e1 = attachHistoryToReport(r1, { historyPath, now: BASE_NOW });
    assert.equal(e1.providers[0].windows[0].sparkline, undefined, "single sample omits sparkline");
    assert.equal(e1.providers[0].windows[0].recentBurnPctPerHour, undefined);

    const r2 = makeReport(25);
    const e2 = attachHistoryToReport(r2, { historyPath, now: BASE_NOW + 30 * 60_000 });
    assert.equal(e2.providers[0].windows[0].sparkline, "▂▃");
    assert.equal(e2.providers[0].windows[0].recentBurnPctPerHour, 30);
    assert.equal(e2.byFamily.claude[0], e2.providers[0], "byFamily shares enriched provider reference");
    assert.equal(r2.providers[0].windows[0].sparkline, undefined, "caller report must not be mutated");

    // Sticky-cache replay does not append a 3rd sample
    const stickyReport = makeReport(90, { provenance: "sticky-cache" });
    const eSticky = attachHistoryToReport(stickyReport, { historyPath, now: BASE_NOW + 45 * 60_000 });
    assert.equal(readHistory({ historyPath }).series["claude:pi:5h"].length, 2);
    assert.equal(eSticky.providers[0].windows[0].sparkline, "▂▃");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readHistory and recordHistory degrade gracefully on corrupt JSON or unwritable target", () => {
  const dir = tempDir();
  try {
    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{not valid json");
    assert.deepEqual(readHistory(corruptPath), { version: 1, series: {} });

    // Point historyPath at an existing directory so renameSync fails -> must never throw
    const dirAsFile = join(dir, "blocked");
    mkdirSync(dirAsFile);
    const res = recordHistory(makeReport(30), { historyPath: dirAsFile, now: BASE_NOW });
    assert.equal(res.stateChanged, true);
    assert.equal(res.series["claude:pi:5h"].length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachHistoryToReport with record: false reads history strictly read-only without writing samples", () => {
  const dir = tempDir();
  const historyPath = join(dir, "history.json");
  try {
    // Missing history.json stays missing on record: false.
    const cold = attachHistoryToReport(makeReport(15), { historyPath, now: BASE_NOW, record: false });
    assert.equal(cold.providers[0].windows[0].sparkline, undefined);
    assert.deepEqual(readHistory({ historyPath }).series, {});

    // Seed 2 real samples, then replay with record: false at a later timestamp -> enriches without appending.
    recordHistory(makeReport(10), { historyPath, now: BASE_NOW });
    recordHistory(makeReport(25), { historyPath, now: BASE_NOW + 30 * 60_000 });
    const replayed = attachHistoryToReport(makeReport(25), {
      historyPath,
      now: BASE_NOW + 35 * 60_000,
      record: false,
    });
    assert.equal(replayed.providers[0].windows[0].sparkline, "▂▃");
    assert.equal(replayed.providers[0].windows[0].recentBurnPctPerHour, 30);
    assert.equal(readHistory({ historyPath }).series["claude:pi:5h"].length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-5 & L1-6: readHistory stat-cache clones safely, trims backward clock skew, and deduplicates statusline updatedAt", () => {
  const dir = tempDir();
  const historyPath = join(dir, "history.json");
  try {
    // 1. Stat-validated cache returns defensive clones so caller mutation never leaks.
    const r0 = recordHistory(makeReport(20), { historyPath, now: BASE_NOW });
    assert.ok(r0.groupSuffixes instanceof Map, "recordHistory returns groupSuffixes for reuse");
    const firstRead = readHistory({ historyPath });
    firstRead.series["claude:pi:5h"].push({ ts: BASE_NOW + 999_000, used: 99 });
    const secondRead = readHistory({ historyPath });
    assert.equal(secondRead.series["claude:pi:5h"].length, 1, "cached history must not be mutated by callers");

    // 2. Backward clock skew: future-dated samples (> now + 60s) are trimmed so recording recovers.
    writeFileSync(
      historyPath,
      JSON.stringify({
        version: 1,
        series: {
          "claude:pi:5h": [
            { ts: BASE_NOW - 60_000, used: 15 },
            { ts: BASE_NOW + 600_000, used: 90 },
          ],
        },
      }),
    );
    const recovered = recordHistory(makeReport(25), { historyPath, now: BASE_NOW });
    assert.equal(recovered.stateChanged, true);
    assert.deepEqual(recovered.series["claude:pi:5h"], [
      { ts: BASE_NOW - 60_000, used: 15 },
      { ts: BASE_NOW, used: 25 },
    ]);

    // 3. Statusline provenance uses provider.updatedAt so unchanged 180s snapshots don't append duplicate flat points.
    const statuslinePath = join(dir, "statusline-history.json");
    const snapTime = BASE_NOW;
    const statuslineReport = makeReport(30, {
      provenance: "statusline",
      updatedAt: new Date(snapTime).toISOString(),
    });
    const s1 = recordHistory(statuslineReport, { historyPath: statuslinePath, now: snapTime + 10_000 });
    assert.equal(s1.stateChanged, true);
    assert.deepEqual(s1.series["claude:pi:5h"], [{ ts: snapTime, used: 30 }]);

    // 70s later (past 60s cache TTL), exact same statusline snapshot must NOT append a duplicate sample.
    const s2 = recordHistory(statuslineReport, { historyPath: statuslinePath, now: snapTime + 70_000 });
    assert.equal(s2.stateChanged, false);
    assert.equal(s2.series["claude:pi:5h"].length, 1);

    // When a newer statusline snapshot arrives with a newer updatedAt, it DOES record.
    const newerSnap = makeReport(35, {
      provenance: "statusline",
      updatedAt: new Date(snapTime + 90_000).toISOString(),
    });
    const s3 = recordHistory(newerSnap, { historyPath: statuslinePath, now: snapTime + 95_000 });
    assert.equal(s3.stateChanged, true);
    assert.deepEqual(s3.series["claude:pi:5h"], [
      { ts: snapTime, used: 30 },
      { ts: snapTime + 90_000, used: 35 },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

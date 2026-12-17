/**
 * Sticky snapshots and last-good cache tests: transient failure resilience.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  isTransientError,
  mergeLastGood,
} from "../src/sticky.js";

const NOW = "2026-09-12T16:50:46.123Z";

/** @param {Partial<import("../src/model.js").QuotaResult>} overrides */
function provider(overrides = {}) {
  return {
    family: "codex",
    label: "Codex (Pi)",
    account: "user@example.com",
    plan: "plus",
    windows: [
      {
        id: "5h",
        label: "5h window",
        usedPercent: 19.456,
        remainingPercent: 80.544,
        resetsAt: "2026-09-12T13:10:17.000Z",
        resetsInSec: 3600,
        windowSeconds: 18000,
        note: null,
      },
      {
        id: "weekly",
        label: "Weekly window",
        usedPercent: 3,
        remainingPercent: 97,
        resetsAt: null,
        resetsInSec: null,
        windowSeconds: 604800,
        note: null,
      },
    ],
    error: null,
    ok: true,
    updatedAt: NOW,
    source: "/tmp/auth.json",
    expiresInMin: 600,
    ...overrides,
  };
}

/** @param {import("../src/model.js").QuotaResult[]} providers */
function report(providers) {
  return {
    engine: "pi-quota",
    schemaVersion: 1,
    readOnly: true,
    generatedAt: NOW,
    sources: ["/tmp/auth.json"],
    warnings: [],
    providers,
    byFamily: Object.fromEntries(providers.map((p) => [p.family, [p]])),
  };
}

test("isTransientError distinguishes transient network/throttle failures from permanent ones", () => {
  assert.equal(isTransientError("Claude usage request failed: rate limited (HTTP 429); retry in 30s"), true);
  assert.equal(isTransientError("Claude usage request failed: rate limited (HTTP 429); retry in 401s"), true);
  assert.equal(isTransientError("Claude usage request failed: HTTP 503"), true);
  assert.equal(isTransientError("request timed out"), true);
  assert.equal(isTransientError("timed out after 15401ms"), true);
  // The backoff layer's own message must be treated as transient, otherwise the
  // last-good restore refuses to act precisely while a provider is throttled.
  assert.equal(isTransientError("backing off after a throttle: next attempt in 231s"), true);
  assert.equal(isTransientError("backing off after a throttle: next attempt in 401s"), true);
  assert.equal(isTransientError("throttled upstream; pausing that family for 300s"), true);
  assert.equal(isTransientError("Claude usage request failed: HTTP 400: bad request"), false);
  assert.equal(isTransientError("Claude usage request failed: response was not valid JSON"), false);
  assert.equal(isTransientError("Claude token rejected; run /login"), false);
  assert.equal(isTransientError("no claude credential in the Pi store"), false);
  assert.equal(isTransientError(null), false);
});

test("a throttled family keeps showing its last known real values", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-lastgood-"));
  const path = join(dir, "last-good.json");
  const NOW = 1_800_000_000_000;

  const healthy = provider({ family: "claude", label: "Claude (Pi)" });
  const first = mergeLastGood({ ...report([healthy]), byFamily: { claude: [healthy] } }, { path, now: NOW });
  assert.deepEqual(first.saved, ["claude"]);
  assert.deepEqual(first.restored, []);

  const throttled = provider({ family: "claude", label: "Claude (Pi)", ok: false, windows: [], error: "rate limited (HTTP 429)" });
  const second = mergeLastGood(
    { ...report([throttled]), byFamily: { claude: [throttled] } },
    { path, now: NOW + 12 * 60_000 },
  );
  assert.deepEqual(second.restored, ["claude"]);
  assert.equal(second.report.providers[0].ok, true, "the card must not go blank");
  assert.equal(second.report.providers[0].provenance, "sticky-cache");
  assert.equal(second.report.providers[0].staleAgeSec, 12 * 60);
  assert.equal(second.report.providers[0].windows.length, 2);
  assert.match(second.report.providers[0].note ?? "", /last known values, 12 min old/);
  assert.match(second.report.warnings.join(" "), /showing the last known values \(12 min old\)/);

  // A permanent failure is never replaced by stale data.
  const expired = provider({ family: "claude", label: "Claude (Pi)", ok: false, windows: [], error: "Claude token rejected; run /login" });
  const third = mergeLastGood({ ...report([expired]), byFamily: { claude: [expired] } }, { path, now: NOW + 13 * 60_000 });
  assert.deepEqual(third.restored, []);
  assert.equal(third.report.providers[0].ok, false);

  // A snapshot older than the max sticky age (default 30m) is discarded.
  const fourth = mergeLastGood(
    { ...report([throttled]), byFamily: { claude: [throttled] } },
    { path, now: NOW + 35 * 60_000, maxAgeMs: 30 * 60_000 },
  );
  assert.deepEqual(fourth.restored, [], "must not restore data older than max sticky age");
  assert.equal(fourth.report.providers[0].ok, false);
  assert.match(fourth.report.warnings.join(" "), /discarded last known values because they are stale/);
});

test("an expired credential (expiresInMin <= 0) is never masked by mergeLastGood", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-expired-"));
  const path = join(dir, "last-good.json");
  const NOW = 1_800_000_000_000;

  const healthy = provider({ family: "claude", label: "Claude (Pi)" });
  const previous = { ...report([healthy]), byFamily: { claude: [healthy] } };
  mergeLastGood(previous, { path, now: NOW });

  // A result where the token expired, but the error message is transient (e.g. backing off)
  const expiredBackingOff = provider({
    family: "claude",
    label: "Claude (Pi)",
    ok: false,
    windows: [],
    expiresInMin: -10,
    error: "backing off after a throttle: next attempt in 120s",
  });
  const current = { ...report([expiredBackingOff]), byFamily: { claude: [expiredBackingOff] } };

  const lastGoodResult = mergeLastGood(current, { path, now: NOW + 60_000 });
  assert.deepEqual(lastGoodResult.restored, []);
  assert.equal(lastGoodResult.report.providers[0].ok, false);
});

test("a backoff message still restores the last known values", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-backoff-carry-"));
  const path = join(dir, "last-good.json");
  const NOW = 1_800_000_000_000;

  const healthy = provider({ family: "claude", label: "Claude (Pi)" });
  mergeLastGood({ ...report([healthy]), byFamily: { claude: [healthy] } }, { path, now: NOW });

  const backingOff = provider({
    family: "claude", label: "Claude (Pi)", ok: false, windows: [],
    error: "backing off after a throttle: next attempt in 231s",
  });
  const result = mergeLastGood({ ...report([backingOff]), byFamily: { claude: [backingOff] } }, { path, now: NOW + 3000 });
  assert.deepEqual(result.restored, ["claude"]);
  assert.equal(result.report.providers[0].ok, true);
  assert.equal(result.report.providers[0].windows.length, 2);
});

test("carrying a snapshot never reorders the providers", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-order-"));
  const NOW = 1_800_000_000_000;

  const claude = provider({ family: "claude", label: "Claude (Pi)" });
  const codex = provider({ family: "codex", label: "Codex (Pi)" });
  const opencode = provider({ family: "opencode-go", label: "OpenCode Go (Pi)" });
  // The report's canonical order is claude, codex, opencode-go.
  const ordered = { ...report([claude, codex, opencode]), byFamily: { claude: [claude], codex: [codex], "opencode-go": [opencode] } };

  mergeLastGood(ordered, { path: join(dir, "last-good.json"), now: NOW });

  // A throttled Claude, and the byFamily map deliberately inserted in a different order.
  const throttled = provider({ family: "claude", label: "Claude (Pi)", ok: false, windows: [], error: "rate limited (HTTP 429)" });
  const next = {
    ...report([throttled, codex, opencode]),
    byFamily: { "opencode-go": [opencode], claude: [throttled], codex: [codex] },
  };

  const viaLastGood = mergeLastGood(next, { path: join(dir, "last-good.json"), now: NOW + 60_000 });
  assert.deepEqual(viaLastGood.report.providers.map((p) => p.family), ["claude", "codex", "opencode-go"]);
  assert.deepEqual(viaLastGood.restored, ["claude"]);
});

test("multi-account family restores transiently failing account 1 while preserving healthy account 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-multi-acct-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    const acc1Healthy = provider({
      family: "codex",
      account: "acct_1111…",
      source: "/store/a/auth.json",
      windows: [{ id: "5h", label: "5h window", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, windowSeconds: 18000, note: null }],
    });
    const acc2Healthy = provider({
      family: "codex",
      account: "acct_2222…",
      source: "/store/b/auth.json",
      windows: [{ id: "5h", label: "5h window", usedPercent: 40, remainingPercent: 60, resetsAt: null, resetsInSec: 3600, windowSeconds: 18000, note: null }],
    });

    const first = mergeLastGood(
      { ...report([acc1Healthy, acc2Healthy]), byFamily: { codex: [acc1Healthy, acc2Healthy] } },
      { path, now: baseNow },
    );
    assert.deepEqual(first.saved, ["codex"]);

    // On the next poll, account 1 fails transiently while account 2 returns fresh live data (25% used).
    const acc1Throttled = provider({
      family: "codex",
      account: "acct_1111…",
      source: "/store/a/auth.json",
      ok: false,
      windows: [],
      error: "rate limited (HTTP 429)",
    });
    const acc2Fresh = provider({
      family: "codex",
      account: "acct_2222…",
      source: "/store/b/auth.json",
      updatedAt: new Date(baseNow + 120_000).toISOString(),
      windows: [{ id: "5h", label: "5h window", usedPercent: 25, remainingPercent: 75, resetsAt: null, resetsInSec: 3000, windowSeconds: 18000, note: null }],
    });

    const second = mergeLastGood(
      { ...report([acc1Throttled, acc2Fresh]), byFamily: { codex: [acc1Throttled, acc2Fresh] } },
      { path, now: baseNow + 120_000 },
    );

    assert.deepEqual(second.restored, ["codex"]);
    assert.equal(second.report.providers.length, 2);
    assert.equal(second.report.byFamily.codex.length, 2);
    assert.equal(second.report.providers[0].account, "acct_1111…");
    assert.equal(second.report.providers[0].windows[0].remainingPercent, 90, "account 1 restores its cached snapshot");
    assert.match(second.report.providers[0].note ?? "", /last known values, 2 min old/);
    assert.equal(second.report.providers[1].account, "acct_2222…");
    assert.equal(second.report.providers[1].windows[0].remainingPercent, 75, "healthy account 2 keeps its live data");
    assert.equal(second.report.providers[1].note, undefined, "healthy account 2 is not stamped with stale note");
    assert.deepEqual(second.report.providers, second.report.byFamily.codex, "providers stays 100% consistent with byFamily");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persisted last-good.json redacts raw emails while preserving non-email identifiers", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sticky-redact-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    const withEmail = provider({ family: "claude", label: "Claude (Pi)", account: "secret.user@example.com" });
    const withId = provider({ family: "codex", label: "Codex (Pi)", account: "acct_9999…" });
    mergeLastGood(
      { ...report([withEmail, withId]), byFamily: { claude: [withEmail], codex: [withId] } },
      { path, now: baseNow },
    );

    const raw = readFileSync(path, "utf-8");
    assert.equal(raw.includes("secret.user@example.com"), false, "last-good.json must never persist raw email addresses");
    assert.equal(raw.includes("<email>"), true);
    assert.equal(raw.includes("acct_9999…"), true, "non-email identifiers remain intact");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeLastGood never restores a snapshot from a conflicting distinct non-email account", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sticky-distinct-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    const acctA = provider({
      family: "codex",
      account: "acct_AAAA…",
      source: "/store/auth.json",
      sourceKind: "pi",
      windows: [{ id: "5h", label: "5h window", usedPercent: 15, remainingPercent: 85, resetsAt: null, resetsInSec: 3600, windowSeconds: 18000, note: null }],
    });
    mergeLastGood({ ...report([acctA]), byFamily: { codex: [acctA] } }, { path, now: baseNow });

    // A different distinct account at the same index and source must NOT inherit acct_AAAA…'s snapshot.
    const acctBFailing = provider({
      family: "codex",
      account: "acct_BBBB…",
      source: "/store/auth.json",
      sourceKind: "pi",
      ok: false,
      windows: [],
      error: "rate limited (HTTP 429)",
    });
    const single = mergeLastGood(
      { ...report([acctBFailing]), byFamily: { codex: [acctBFailing] } },
      { path, now: baseNow + 60_000 },
    );
    assert.deepEqual(single.restored, []);
    assert.equal(single.report.providers[0].ok, false);
    assert.equal(single.report.providers[0].account, "acct_BBBB…");

    // In a multi-account list [acct_BBBB (failing), acct_AAAA (failing)], acct_BBBB must not steal acct_AAAA's slot.
    const acctAFailing = provider({
      family: "codex",
      account: "acct_AAAA…",
      source: "/store/auth.json",
      sourceKind: "pi",
      ok: false,
      windows: [],
      error: "rate limited (HTTP 429)",
    });
    const multi = mergeLastGood(
      { ...report([acctBFailing, acctAFailing]), byFamily: { codex: [acctBFailing, acctAFailing] } },
      { path, now: baseNow + 120_000 },
    );
    assert.equal(multi.report.providers[0].account, "acct_BBBB…");
    assert.equal(multi.report.providers[0].ok, false, "unseen distinct account stays failed");
    assert.equal(multi.report.providers[1].account, "acct_AAAA…");
    assert.equal(multi.report.providers[1].ok, true, "matching distinct account still restores its snapshot");
    assert.equal(multi.report.providers[1].windows[0].remainingPercent, 85);

    // Fallback still works when the stored entry has no distinct non-email account (e.g. "<email>" or "unknown").
    const emailPath = join(dir, "last-good-email.json");
    const emailStored = provider({
      family: "codex",
      account: "user@example.com",
      source: "/store/auth.json",
      sourceKind: "pi",
    });
    mergeLastGood({ ...report([emailStored]), byFamily: { codex: [emailStored] } }, { path: emailPath, now: baseNow });
    const fallback = mergeLastGood(
      { ...report([acctBFailing]), byFamily: { codex: [acctBFailing] } },
      { path: emailPath, now: baseNow + 60_000 },
    );
    assert.deepEqual(fallback.restored, ["codex"]);
    assert.equal(fallback.report.providers[0].ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeLastGood does not reset savedAt on cached snapshots older than 60s when updatedAt is unchanged (L-H5)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sticky-unchanged-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    const healthy = provider({
      family: "claude",
      label: "Claude (Pi)",
      updatedAt: new Date(baseNow).toISOString(),
    });
    mergeLastGood({ ...report([healthy]), byFamily: { claude: [healthy] } }, { path, now: baseNow });
    const rawFirst = readFileSync(path, "utf-8");
    assert.equal(rawFirst.includes("\n"), false, "last-good.json is written as compact JSON (P-L2)");

    // Replay the exact same cached snapshot 5 minutes later (e.g. --ttl 600).
    // savedAt must NOT be bumped to baseNow + 5m.
    mergeLastGood(
      { ...report([healthy]), byFamily: { claude: [healthy] } },
      { path, now: baseNow + 5 * 60_000 },
    );
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    assert.equal(parsed.claude.savedAt, baseNow, "savedAt must remain anchored to original capture time");
    assert.equal(parsed.claude.entries[0].savedAt, baseNow);

    // At +35 min with maxAgeMs = 30 min, the original snapshot is genuinely stale and discarded.
    const throttled = provider({
      family: "claude",
      label: "Claude (Pi)",
      ok: false,
      windows: [],
      error: "rate limited (HTTP 429)",
    });
    const stale = mergeLastGood(
      { ...report([throttled]), byFamily: { claude: [throttled] } },
      { path, now: baseNow + 35 * 60_000, maxAgeMs: 30 * 60_000 },
    );
    assert.deepEqual(stale.restored, []);
    assert.equal(stale.report.providers[0].ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeLastGood refuses cross-store snapshot restore and preserves fresh unmatched entries (L-M9)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sticky-store-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    const claudeCodeHealthy = provider({
      family: "claude",
      label: "Claude (Pi)",
      account: "user@example.com",
      source: "/home/u/.claude/.credentials.json",
      sourceKind: "claude-code",
      updatedAt: new Date(baseNow).toISOString(),
      windows: [{ id: "5h", label: "5h window", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: 3600, windowSeconds: 18000, note: null }],
    });
    mergeLastGood(
      { ...report([claudeCodeHealthy]), byFamily: { claude: [claudeCodeHealthy] } },
      { path, now: baseNow },
    );

    // A failing Pi-store Claude entry (different sourceKind & source) must NOT inherit the Claude Code snapshot.
    const piFailing = provider({
      family: "claude",
      label: "Claude (Pi)",
      account: "other@example.com",
      source: "/home/u/.pi/agent/auth.json",
      sourceKind: "pi",
      ok: false,
      windows: [],
      error: "rate limited (HTTP 429)",
    });
    const crossStore = mergeLastGood(
      { ...report([piFailing]), byFamily: { claude: [piFailing] } },
      { path, now: baseNow + 60_000 },
    );
    assert.deepEqual(crossStore.restored, []);
    assert.equal(crossStore.report.providers[0].ok, false);

    // Now Pi store succeeds with healthy data; the unmatched fresh Claude Code snapshot must still be preserved!
    const piHealthy = provider({
      family: "claude",
      label: "Claude (Pi)",
      account: "other@example.com",
      source: "/home/u/.pi/agent/auth.json",
      sourceKind: "pi",
      updatedAt: new Date(baseNow + 120_000).toISOString(),
      windows: [{ id: "5h", label: "5h window", usedPercent: 50, remainingPercent: 50, resetsAt: null, resetsInSec: 3600, windowSeconds: 18000, note: null }],
    });
    mergeLastGood(
      { ...report([piHealthy]), byFamily: { claude: [piHealthy] } },
      { path, now: baseNow + 120_000 },
    );
    const savedState = JSON.parse(readFileSync(path, "utf-8"));
    assert.equal(savedState.claude.entries.length, 2, "fresh unmatched Claude Code entry must be preserved alongside Pi");

    // When Claude Code returns and fails transiently, its own 90%-remaining snapshot is restored!
    const claudeCodeFailing = provider({
      family: "claude",
      label: "Claude (Pi)",
      account: "user@example.com",
      source: "/home/u/.claude/.credentials.json",
      sourceKind: "claude-code",
      ok: false,
      windows: [],
      error: "rate limited (HTTP 429)",
    });
    const restoredCc = mergeLastGood(
      { ...report([claudeCodeFailing]), byFamily: { claude: [claudeCodeFailing] } },
      { path, now: baseNow + 180_000 },
    );
    assert.deepEqual(restoredCc.restored, ["claude"]);
    assert.equal(restoredCc.report.providers[0].ok, true);
    assert.equal(restoredCc.report.providers[0].sourceKind, "claude-code");
    assert.equal(restoredCc.report.providers[0].windows[0].remainingPercent, 90);
    assert.equal(restoredCc.report.providers[0].provenance, "sticky-cache");
    assert.equal(restoredCc.report.providers[0].staleAgeSec, 180);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeLastGood preserves live provenance on healthy snapshots and updates pace on sticky restore", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sticky-prov-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    const resetsAt = new Date(baseNow + 4 * 3600 * 1000).toISOString();
    const healthy = provider({
      family: "claude",
      label: "Claude (Pi)",
      provenance: "live-api",
      updatedAt: new Date(baseNow).toISOString(),
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 55,
          remainingPercent: 45,
          resetsAt,
          resetsInSec: 4 * 3600,
          windowSeconds: 5 * 3600,
          note: null,
          pace: { elapsedPercent: 20, deltaPercent: 35, status: "deficit", runsOutInSec: 2945, lastsUntilReset: false },
        },
      ],
    });
    const first = mergeLastGood({ ...report([healthy]), byFamily: { claude: [healthy] } }, { path, now: baseNow });
    assert.equal(first.report.providers[0].provenance, "live-api");
    assert.equal(first.report.providers[0].staleAgeSec, undefined);

    // 30 minutes later, upstream returns 503 -> restored snapshot gets sticky-cache, staleAgeSec=1800, updated pace
    const failing = provider({
      family: "claude",
      label: "Claude (Pi)",
      ok: false,
      windows: [],
      error: "Claude usage request failed: HTTP 503",
    });
    const restored = mergeLastGood(
      { ...report([failing]), byFamily: { claude: [failing] } },
      { path, now: baseNow + 1800 * 1000 },
    );
    assert.deepEqual(restored.restored, ["claude"]);
    const p = restored.report.providers[0];
    assert.equal(p.provenance, "sticky-cache");
    assert.equal(p.staleAgeSec, 1800);
    assert.equal(p.windows[0].resetsInSec, 3.5 * 3600);
    assert.equal(p.windows[0].pace?.elapsedPercent, 30);
    assert.equal(p.windows[0].pace?.deltaPercent, 25);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD3-001: mergeLastGood preserves fresh providerIncident on sticky restore and clears stale historical incidents", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sticky-incident-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    // Seed a stored snapshot that happens to carry an old resolved incident.
    const healthyWithOldIncident = provider({
      family: "claude",
      label: "Claude (Pi)",
      updatedAt: new Date(baseNow).toISOString(),
      providerIncident: { indicator: "minor", description: "Old resolved incident" },
    });
    mergeLastGood(
      { ...report([healthyWithOldIncident]), byFamily: { claude: [healthyWithOldIncident] } },
      { path, now: baseNow },
    );

    // 1. Transient failure WITH a fresh Statuspage incident -> carried sticky snapshot preserves fresh.providerIncident.
    const failingWithIncident = provider({
      family: "claude",
      label: "Claude (Pi)",
      ok: false,
      windows: [],
      error: "Claude usage request failed: HTTP 503",
      providerIncident: { indicator: "major", description: "Active Anthropic API outage" },
    });
    const restoredWithIncident = mergeLastGood(
      { ...report([failingWithIncident]), byFamily: { claude: [failingWithIncident] } },
      { path, now: baseNow + 120_000 },
    );
    assert.deepEqual(restoredWithIncident.restored, ["claude"]);
    assert.equal(restoredWithIncident.report.providers[0].ok, true);
    assert.equal(restoredWithIncident.report.providers[0].provenance, "sticky-cache");
    assert.deepEqual(restoredWithIncident.report.providers[0].providerIncident, {
      indicator: "major",
      description: "Active Anthropic API outage",
    });

    // 2. Transient failure WITHOUT a fresh incident -> old stored providerIncident is cleared and never lingers.
    const failingNoIncident = provider({
      family: "claude",
      label: "Claude (Pi)",
      ok: false,
      windows: [],
      error: "Claude usage request failed: HTTP 503",
    });
    const restoredNoIncident = mergeLastGood(
      { ...report([failingNoIncident]), byFamily: { claude: [failingNoIncident] } },
      { path, now: baseNow + 240_000 },
    );
    assert.deepEqual(restoredNoIncident.restored, ["claude"]);
    assert.equal(restoredNoIncident.report.providers[0].ok, true);
    assert.equal(restoredNoIncident.report.providers[0].providerIncident, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeLastGood survives corrupt null items in last-good.json and distinguishes expiresInMin === 0 from < 0", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sticky-corrupt-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    const healthy = provider({
      family: "claude",
      label: "Claude (Pi)",
      updatedAt: new Date(baseNow).toISOString(),
    });
    writeFileSync(
      path,
      JSON.stringify({
        claude: {
          results: [null, healthy],
          entries: [null, { result: null, savedAt: baseNow }, { result: healthy, savedAt: baseNow }],
          result: healthy,
          savedAt: baseNow,
        },
        broken: null,
      }),
    );

    // expiresInMin === 0 (sub-minute positive expiry) is NOT expired (< 0 is expired), so sticky restore succeeds.
    const almostZero = provider({
      family: "claude",
      label: "Claude (Pi)",
      ok: false,
      windows: [],
      error: "Claude usage request failed: HTTP 503",
      expiresInMin: 0,
    });
    const restored = mergeLastGood(
      { ...report([almostZero]), byFamily: { claude: [almostZero] } },
      { path, now: baseNow + 60_000 },
    );
    assert.deepEqual(restored.restored, ["claude"]);
    assert.equal(restored.report.providers[0].ok, true);
    assert.equal(restored.report.providers[0].provenance, "sticky-cache");

    // expiresInMin === -1 IS expired and must NOT be masked.
    const expired = provider({
      family: "claude",
      label: "Claude (Pi)",
      ok: false,
      windows: [],
      error: "Claude usage request failed: HTTP 503",
      expiresInMin: -1,
    });
    const blocked = mergeLastGood(
      { ...report([expired]), byFamily: { claude: [expired] } },
      { path, now: baseNow + 120_000 },
    );
    assert.deepEqual(blocked.restored, []);
    assert.equal(blocked.report.providers[0].ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transient Antigravity OAuth refresh allows sticky recovery and buildGroupAccountSuffixes stays redaction-invariant on email paths", async () => {
  const { fetchQuota: fetchAntigravity } = await import("../src/providers/antigravity.js");
  const { buildGroupAccountSuffixes, sanitizeReportForExport } = await import("../src/model.js");
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sticky-agy-refresh-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    const healthyAgy = provider({
      family: "antigravity",
      label: "Antigravity (Pi)",
      account: "user-1…",
      source: "/Users/alice@corp.com/.pi/agent/auth.json",
      updatedAt: new Date(baseNow).toISOString(),
    });
    mergeLastGood(
      { ...report([healthyAgy]), byFamily: { antigravity: [healthyAgy] } },
      { path, now: baseNow },
    );

    const degraded = await fetchAntigravity(
      {
        family: "antigravity",
        provider: "google-antigravity",
        access: "expired-access",
        refresh: "valid-google-refresh",
        expiresAtMs: baseNow - 60_000,
        accountId: "user-1",
        identity: "user-1",
        source: "/Users/alice@corp.com/.pi/agent/auth.json",
        sourceKind: "pi",
      },
      {
        now: baseNow + 60_000,
        home: dir,
        fetchFn: async () => {
          throw new Error("timed out after 15000ms");
        },
      },
    );
    assert.equal(degraded.ok, false);
    assert.match(degraded.error ?? "", /Antigravity access token refresh failed:/);
    assert.equal(degraded.expiresInMin, null, "transient OAuth refresh failure must clear negative expiresInMin");

    const restored = mergeLastGood(
      { ...report([degraded]), byFamily: { antigravity: [degraded] } },
      { path, now: baseNow + 60_000 },
    );
    assert.deepEqual(restored.restored, ["antigravity"]);
    assert.equal(restored.report.providers[0].ok, true);
    assert.equal(restored.report.providers[0].provenance, "sticky-cache");

    // Multi-account suffixes remain identical before and after sanitizeReportForExport even on email-bearing source paths.
    const rawProviders = [
      provider({ family: "claude", account: "acct-a", source: "/Users/alice@corp.com/.pi/agent/auth.json" }),
      provider({ family: "claude", account: "acct-b", source: "/Users/alice@corp.com/.pi/agent/auth.json" }),
    ];
    const sanitized = sanitizeReportForExport({
      engine: "pi-quota",
      schemaVersion: 1,
      readOnly: true,
      generatedAt: new Date(baseNow).toISOString(),
      sources: ["/Users/alice@corp.com/.pi/agent/auth.json"],
      warnings: [],
      providers: rawProviders,
      byFamily: { claude: rawProviders },
    });
    assert.deepEqual(
      [...buildGroupAccountSuffixes(rawProviders).entries()],
      [...buildGroupAccountSuffixes(sanitized.providers).entries()],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-4: sanitizeLastGoodState normalizes untouched families once with redacted schema across result, results, and entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sticky-p1-4-"));
  const path = join(dir, "last-good.json");
  const baseNow = 1_800_000_000_000;
  try {
    const legacyUntouched = provider({
      family: "claude",
      label: "Claude (Pi)",
      account: "untouched.secret@example.com",
      updatedAt: new Date(baseNow).toISOString(),
    });
    writeFileSync(
      path,
      JSON.stringify({
        claude: {
          result: legacyUntouched,
          savedAt: baseNow,
        },
      }),
    );

    const freshCodex = provider({
      family: "codex",
      label: "Codex (Pi)",
      account: "acct_codex",
      updatedAt: new Date(baseNow + 60_000).toISOString(),
    });
    mergeLastGood(
      { ...report([freshCodex]), byFamily: { codex: [freshCodex] } },
      { path, now: baseNow + 60_000 },
    );

    const raw = readFileSync(path, "utf-8");
    assert.equal(raw.includes("untouched.secret@example.com"), false, "untouched family must be redacted on rewrite");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.claude.result.account, "<email>");
    assert.equal(parsed.claude.results.length, 1);
    assert.equal(parsed.claude.entries.length, 1);
    assert.deepEqual(parsed.claude.results[0], parsed.claude.result);
    assert.deepEqual(parsed.claude.entries[0].result, parsed.claude.result);
    assert.equal(parsed.claude.entries[0].savedAt, baseNow);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

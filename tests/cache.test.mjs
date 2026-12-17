/**
 * Local cache tests: partial/omarchy cache hits, warning scoping, compact JSON.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { clearCache, mergeReportIntoCache, readCache, resolveFetchLockPath, TRANSIENT_ONLY_TTL_MS, withCache, writeCache } from "../src/cache.js";
import { enrichCachedTransientIncidents, isWarmHealthyReport, loadQuotaReport } from "../src/report.js";

const NOW = 1_800_000_000_000;

/** @param {string} family @param {Partial<import("../src/model.js").QuotaResult>} [overrides] */
function makeProvider(family, overrides = {}) {
  return {
    family,
    label: `${family} (Pi)`,
    account: `${family}@example.com`,
    plan: "pro",
    windows: [
      {
        id: "5h",
        label: "5h window",
        usedPercent: 25,
        remainingPercent: 75,
        resetsAt: new Date(NOW + 3600_000).toISOString(),
        resetsInSec: 3600,
        windowSeconds: 18000,
        note: null,
      },
    ],
    error: null,
    ok: true,
    updatedAt: new Date(NOW).toISOString(),
    source: "/tmp/auth.json",
    expiresInMin: 60,
    ...overrides,
  };
}

/** @param {string[]} families @param {string[]} [warnings] @param {number} [now] */
function makeReport(families, warnings = [], now = NOW) {
  const providers = families.map((family) => makeProvider(family, { updatedAt: new Date(now).toISOString() }));
  const byFamily = Object.fromEntries(providers.map((provider) => [provider.family, [provider]]));
  return {
    engine: "pi-quota",
    schemaVersion: 1,
    readOnly: true,
    generatedAt: new Date(now).toISOString(),
    sources: ["/tmp/auth.json"],
    warnings,
    providers,
    byFamily,
  };
}

test("withCache eliminates the omarchy 0% cache-hit loop on repeat excluded-family runs (P-H1)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-omarchy-"));
  const path = join(dir, "usage.json");
  try {
    let loads = 0;
    const loader = async () => {
      loads += 1;
      return makeReport(["antigravity", "opencode-go"], ["antigravity: minor note"]);
    };

    // First `piquota omarchy` run with native claude & codex excluded writes partial: false + excludedFamilies.
    const first = await withCache(
      {
        path,
        now: NOW,
        ttlMs: 60_000,
        merge: true,
        excludeFamilies: new Set(["claude", "codex"]),
        requiredFamilies: ["antigravity", "opencode-go"],
      },
      loader,
    );
    assert.equal(first.cached, false);
    assert.equal(loads, 1);

    const envelope = JSON.parse(readFileSync(path, "utf-8"));
    assert.equal(envelope.partial, false);
    assert.deepEqual(envelope.excludedFamilies, ["claude", "codex"]);

    // Second repeat run within TTL MUST hit cache when exclusions match.
    const second = await withCache(
      {
        path,
        now: NOW + 15_000,
        ttlMs: 60_000,
        merge: true,
        excludeFamilies: new Set(["claude", "codex"]),
        requiredFamilies: ["antigravity", "opencode-go"],
      },
      loader,
    );
    assert.equal(second.cached, true);
    assert.equal(loads, 1, "repeat omarchy run must not re-invoke loader");
    assert.equal(second.ageMs, 15_000);
    assert.deepEqual(Object.keys(second.report.byFamily).sort(), ["antigravity", "opencode-go"]);

    // Full query without requiredFamilies still rejects the partial cache.
    let fullLoads = 0;
    const full = await withCache({ path, now: NOW + 20_000, ttlMs: 60_000 }, async () => {
      fullLoads += 1;
      return makeReport(["claude", "codex", "antigravity", "opencode-go"]);
    });
    assert.equal(full.cached, false);
    assert.equal(fullLoads, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withCache filters required/excluded hits, keeps auto-discovered extras, and computes ageMs from required families", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-filter-"));
  const path = join(dir, "usage.json");
  try {
    // Write claude + copilot + github-actions at NOW, then refresh codex + antigravity at NOW + 30s.
    writeCache(
      makeReport(
        ["claude", "codex", "antigravity", "opencode-go", "copilot", "github-actions"],
        [
          "claude: throttled upstream",
          "codex: slight delay",
          "github-actions: gh missing",
          "no Pi auth store found",
          "/tmp/auth.json: trailing warning",
        ],
        NOW,
      ),
      { path, now: NOW },
    );
    writeCache(
      makeReport(["codex", "antigravity", "opencode-go"], ["codex: fresh warning"], NOW + 30_000),
      { path, now: NOW + 30_000, merge: true, partial: true },
    );

    let loads = 0;
    const hit = await withCache(
      {
        path,
        now: NOW + 40_000,
        ttlMs: 60_000,
        excludeFamilies: new Set(["claude"]),
        requiredFamilies: ["codex", "antigravity", "opencode-go"],
      },
      async () => {
        loads += 1;
        return makeReport(["codex", "antigravity", "opencode-go"]);
      },
    );

    assert.equal(hit.cached, true);
    assert.equal(loads, 0);
    // Excluded claude and unrequested github-actions are removed; auto-discovered copilot is preserved.
    assert.deepEqual(Object.keys(hit.report.byFamily).sort(), ["antigravity", "codex", "copilot", "opencode-go"]);
    assert.deepEqual(
      hit.report.providers.map((p) => p.family).sort(),
      ["antigravity", "codex", "copilot", "opencode-go"],
    );
    // ageMs comes from required families' familySavedAt (NOW + 30s), NOT older claude (NOW).
    assert.equal(hit.ageMs, 10_000);
    // Warnings exclude claude: and github-actions:, while keeping codex: and global unprefixed warnings.
    assert.deepEqual(hit.report.warnings, [
      "codex: fresh warning",
      "no Pi auth store found",
      "/tmp/auth.json: trailing warning",
    ]);

    // Explicitly excluding copilot removes it as well.
    const noCopilot = await withCache(
      {
        path,
        now: NOW + 40_000,
        ttlMs: 60_000,
        excludeFamilies: new Set(["claude", "copilot"]),
        requiredFamilies: ["codex", "antigravity", "opencode-go"],
      },
      async () => {
        loads += 1;
        return makeReport(["codex", "antigravity", "opencode-go"]);
      },
    );
    assert.equal(noCopilot.cached, true);
    assert.deepEqual(Object.keys(noCopilot.report.byFamily).sort(), ["antigravity", "codex", "opencode-go"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withCache filters unrelated family warnings on partial family hits while keeping global warnings (L-M8)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-warn-"));
  const path = join(dir, "usage.json");
  try {
    writeCache(
      makeReport(
        ["claude", "codex", "antigravity"],
        [
          "claude: token expired",
          "codex: showing last known values",
          "antigravity: refresh failed",
          "global notice without prefix",
          "/tmp/auth.json: malformed entry",
        ],
      ),
      { path, now: NOW },
    );

    let loads = 0;
    const partialHit = await withCache(
      { path, now: NOW + 5000, ttlMs: 60_000, families: ["codex"] },
      async () => {
        loads += 1;
        return makeReport(["codex"]);
      },
    );

    assert.equal(partialHit.cached, true);
    assert.equal(loads, 0);
    assert.deepEqual(partialHit.report.providers.map((p) => p.family), ["codex"]);
    assert.deepEqual(partialHit.report.warnings, [
      "codex: showing last known values",
      "global notice without prefix",
      "/tmp/auth.json: malformed entry",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeCache persists compact JSON without pretty-print whitespace while redacting emails (P-L2)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-compact-"));
  const path = join(dir, "usage.json");
  try {
    const res = writeCache(makeReport(["claude"], ["claude: note for secret@example.com"]), { path, now: NOW });
    assert.equal(res.ok, true);
    const raw = readFileSync(path, "utf-8");
    assert.equal(raw.includes("\n"), false, "usage.json must be compact single-line JSON");
    assert.equal(raw.includes("secret@example.com"), false, "emails must remain redacted");
    const hit = readCache({ path, now: NOW + 1000, ttlMs: 60_000 });
    assert.ok(hit);
    assert.equal(hit.report.providers[0].account, "<email>");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD2-001: explicit subset and expiry-evicted caches never drop copilot/openrouter, while repeat omarchy hits preserve them", async () => {
  // Scenario 1 & 2: explicit subset run (without full-discovery base) must miss on both full `piquota` and `piquota omarchy`.
  const dir1 = mkdtempSync(join(tmpdir(), "pi-quota-cache-jd2-001-a-"));
  const path1 = join(dir1, "usage.json");
  try {
    const subset = await withCache(
      {
        path: path1,
        now: NOW,
        ttlMs: 60_000,
        families: ["claude", "codex", "antigravity", "opencode-go"],
      },
      async () => makeReport(["claude", "codex", "antigravity", "opencode-go"]),
    );
    assert.equal(subset.cached, false);
    assert.equal(JSON.parse(readFileSync(path1, "utf-8")).partial, true);

    // Scenario 1: full `piquota` run (passes requiredFamilies) must NOT serve the explicit-subset cache.
    let fullLoads = 0;
    const fullRun = await withCache(
      {
        path: path1,
        now: NOW + 5_000,
        ttlMs: 60_000,
        requiredFamilies: ["claude", "codex", "antigravity", "opencode-go"],
      },
      async () => {
        fullLoads += 1;
        return makeReport(["claude", "codex", "antigravity", "opencode-go", "copilot", "openrouter"]);
      },
    );
    assert.equal(fullRun.cached, false, "full run must reject explicit-subset partial cache");
    assert.equal(fullLoads, 1);
    assert.deepEqual(
      Object.keys(fullRun.report.byFamily).sort(),
      ["antigravity", "claude", "codex", "copilot", "opencode-go", "openrouter"],
    );

    // Reset to an explicit-subset cache and verify Scenario 2: `piquota omarchy` also rejects it.
    rmSync(path1, { force: true });
    await withCache(
      {
        path: path1,
        now: NOW,
        ttlMs: 60_000,
        families: ["claude", "codex", "antigravity", "opencode-go"],
      },
      async () => makeReport(["claude", "codex", "antigravity", "opencode-go"]),
    );

    let omarchyLoads = 0;
    const omarchyRun = await withCache(
      {
        path: path1,
        now: NOW + 5_000,
        ttlMs: 60_000,
        merge: true,
        excludeFamilies: new Set(["claude", "codex"]),
        requiredFamilies: ["antigravity", "opencode-go"],
      },
      async () => {
        omarchyLoads += 1;
        return makeReport(["antigravity", "opencode-go", "copilot", "openrouter"]);
      },
    );
    assert.equal(omarchyRun.cached, false, "piquota omarchy must reject explicit-subset partial cache");
    assert.equal(omarchyLoads, 1);
    assert.ok("copilot" in omarchyRun.report.byFamily);
    assert.ok("openrouter" in omarchyRun.report.byFamily);
  } finally {
    rmSync(dir1, { recursive: true, force: true });
  }

  // Scenario 3: expired copilot/openrouter eviction sets partial: true and forces a full refresh.
  const dir2 = mkdtempSync(join(tmpdir(), "pi-quota-cache-jd2-001-b-"));
  const path2 = join(dir2, "usage.json");
  try {
    writeCache(
      makeReport(["claude", "codex", "antigravity", "opencode-go", "copilot", "openrouter"], [], NOW),
      { path: path2, now: NOW },
    );
    // Subset refresh at NOW + 40s keeps partial: false while leaving copilot/openrouter at NOW.
    writeCache(
      makeReport(["claude", "codex", "antigravity", "opencode-go"], [], NOW + 40_000),
      { path: path2, now: NOW + 40_000, ttlMs: 60_000, merge: true, partial: true },
    );
    assert.equal(JSON.parse(readFileSync(path2, "utf-8")).partial, false);

    // At NOW + 70s (ttlMs 60s), copilot/openrouter are expired and evicted -> readCache returns partial: true.
    const inspected = readCache({ path: path2, now: NOW + 70_000, ttlMs: 60_000 });
    assert.ok(inspected);
    assert.equal(inspected.partial, true, "evicting expired families must mark readCache hit as partial");
    assert.equal("copilot" in inspected.report.byFamily, false);
    assert.equal("openrouter" in inspected.report.byFamily, false);

    let rediscovered = 0;
    const afterEviction = await withCache(
      {
        path: path2,
        now: NOW + 70_000,
        ttlMs: 60_000,
        requiredFamilies: ["claude", "codex", "antigravity", "opencode-go"],
      },
      async () => {
        rediscovered += 1;
        return makeReport(["claude", "codex", "antigravity", "opencode-go", "copilot", "openrouter"], [], NOW + 70_000);
      },
    );
    assert.equal(afterEviction.cached, false, "full run must miss after copilot/openrouter expiry eviction");
    assert.equal(rediscovered, 1);
    assert.ok("copilot" in afterEviction.report.byFamily);
    assert.ok("openrouter" in afterEviction.report.byFamily);
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }

  // Scenario 4: repeat `piquota omarchy` gets cache hit preserving copilot/openrouter, and subset merge trims excludedFamilies.
  const dir3 = mkdtempSync(join(tmpdir(), "pi-quota-cache-jd2-001-c-"));
  const path3 = join(dir3, "usage.json");
  try {
    let omarchyLoads = 0;
    const first = await withCache(
      {
        path: path3,
        now: NOW,
        ttlMs: 60_000,
        merge: true,
        excludeFamilies: new Set(["claude", "codex"]),
        requiredFamilies: ["antigravity", "opencode-go"],
      },
      async () => {
        omarchyLoads += 1;
        return makeReport(["antigravity", "opencode-go", "copilot", "openrouter"]);
      },
    );
    assert.equal(first.cached, false);
    assert.equal(omarchyLoads, 1);
    const saved1 = JSON.parse(readFileSync(path3, "utf-8"));
    assert.equal(saved1.partial, false);
    assert.deepEqual(saved1.excludedFamilies, ["claude", "codex"]);

    const second = await withCache(
      {
        path: path3,
        now: NOW + 10_000,
        ttlMs: 60_000,
        merge: true,
        excludeFamilies: new Set(["claude", "codex"]),
        requiredFamilies: ["antigravity", "opencode-go"],
      },
      async () => {
        omarchyLoads += 1;
        return makeReport(["antigravity", "opencode-go"]);
      },
    );
    assert.equal(second.cached, true, "repeat omarchy run must hit cache");
    assert.equal(omarchyLoads, 1);
    assert.deepEqual(
      Object.keys(second.report.byFamily).sort(),
      ["antigravity", "copilot", "opencode-go", "openrouter"],
      "repeat omarchy cache hit must preserve auto-discovered copilot and openrouter",
    );

    // Merging an explicit subset run (`claude`) into the non-partial omarchy cache preserves partial: false
    // and removes `claude` from excludedFamilies (leaving only `codex`).
    const subsetRefresh = await withCache(
      {
        path: path3,
        now: NOW + 15_000,
        ttlMs: 60_000,
        families: ["claude"],
      },
      async () => makeReport(["claude"], [], NOW + 15_000),
    );
    assert.equal(subsetRefresh.cached, false);
    const saved2 = JSON.parse(readFileSync(path3, "utf-8"));
    assert.equal(saved2.partial, false, "subset merge into non-partial cache must preserve partial: false");
    assert.deepEqual(saved2.excludedFamilies, ["codex"], "refreshed family must be removed from excludedFamilies");

    // Now an omarchy run excluding only `codex` hits cache and includes fresh `claude` + `copilot` + `openrouter`.
    let partialExclLoads = 0;
    const excludeCodexOnly = await withCache(
      {
        path: path3,
        now: NOW + 20_000,
        ttlMs: 60_000,
        merge: true,
        excludeFamilies: new Set(["codex"]),
        requiredFamilies: ["claude", "antigravity", "opencode-go"],
      },
      async () => {
        partialExclLoads += 1;
        return makeReport(["claude", "antigravity", "opencode-go"]);
      },
    );
    assert.equal(excludeCodexOnly.cached, true);
    assert.equal(partialExclLoads, 0);
    assert.deepEqual(
      Object.keys(excludeCodexOnly.report.byFamily).sort(),
      ["antigravity", "claude", "copilot", "opencode-go", "openrouter"],
    );
  } finally {
    rmSync(dir3, { recursive: true, force: true });
  }
});

test("withCache single-flight lock coalesces concurrent misses and cleans up fetch.lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-lock-"));
  const path = join(dir, "usage.json");
  const lockPath = resolveFetchLockPath({ path });
  try {
    let loads = 0;
    let lockExistedDuringLoad = false;
    const loader = async () => {
      loads += 1;
      lockExistedDuringLoad = existsSync(lockPath);
      await new Promise((resolve) => setTimeout(resolve, 120));
      return makeReport(["claude", "codex"], [], NOW);
    };

    const [first, second] = await Promise.all([
      withCache({ path, now: NOW, ttlMs: 60_000, lockPollMs: 20, lockWaitMs: 2_000 }, loader),
      (async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return withCache({ path, now: NOW, ttlMs: 60_000, lockPollMs: 20, lockWaitMs: 2_000 }, loader);
      })(),
    ]);

    assert.equal(loads, 1, "sibling caller must reuse the freshly populated cache instead of stampeding loader()");
    assert.equal(lockExistedDuringLoad, true, "fetch.lock must be held while loader runs");
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.deepEqual(Object.keys(second.report.byFamily).sort(), ["claude", "codex"]);
    assert.equal(existsSync(lockPath), false, "fetch.lock must be removed in finally");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withCache evicts stale fetch.lock, respects nonce ownership, cleans up on error, and honors lock: false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-lock-stale-"));
  const path = join(dir, "usage.json");
  const lockPath = resolveFetchLockPath({ path });
  try {
    // 1. Stale lock (created 30s ago) is evicted immediately
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 30_000, nonce: "stale-nonce" }));
    let loads = 0;
    const res = await withCache(
      { path, now: NOW, ttlMs: 60_000, lockStaleMs: 25_000 },
      async () => {
        loads += 1;
        const lockContent = JSON.parse(readFileSync(lockPath, "utf-8"));
        assert.notEqual(lockContent.nonce, "stale-nonce", "stale lock must be replaced by fresh nonce");
        return makeReport(["claude"], [], NOW);
      },
    );
    assert.equal(loads, 1);
    assert.equal(res.cached, false);
    assert.equal(existsSync(lockPath), false);

    // 2. Nonce ownership: if another process replaces fetch.lock while loader runs, finally must NOT unlink the newer lock
    rmSync(path, { force: true });
    await withCache({ path, now: NOW, ttlMs: 60_000 }, async () => {
      writeFileSync(lockPath, JSON.stringify({ pid: 424242, createdAt: Date.now(), nonce: "foreign-owner-nonce" }));
      return makeReport(["claude"], [], NOW);
    });
    assert.equal(existsSync(lockPath), true, "finally must never unlink a lock owned by a different nonce");
    assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).nonce, "foreign-owner-nonce");
    rmSync(lockPath, { force: true });

    // 3. Loader throwing still cleans up our own fetch.lock
    rmSync(path, { force: true });
    await assert.rejects(
      () =>
        withCache({ path, now: NOW, ttlMs: 60_000 }, async () => {
          assert.equal(existsSync(lockPath), true);
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(existsSync(lockPath), false, "fetch.lock must be cleaned up even when loader throws");

    // 4. lock: false bypasses lockfile creation completely
    let sawLock = false;
    await withCache({ path, now: NOW, ttlMs: 60_000, lock: false }, async () => {
      sawLock = existsSync(lockPath);
      return makeReport(["claude"], [], NOW);
    });
    assert.equal(sawLock, false, "lock: false must bypass fetch.lock");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD3-I04: readCache recomputes window pace alongside resetsInSec on warm cache hits", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-pace-"));
  const path = join(dir, "usage.json");
  try {
    // 5h window: at NOW, 1h has elapsed (20%), 55% used (+35% delta), 4h left.
    const resetsAt = new Date(NOW + 4 * 3600_000).toISOString();
    const initialProvider = makeProvider("claude", {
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
    const report = {
      engine: "pi-quota",
      schemaVersion: 1,
      readOnly: true,
      generatedAt: new Date(NOW).toISOString(),
      sources: ["/tmp/auth.json"],
      warnings: [],
      providers: [initialProvider],
      byFamily: { claude: [initialProvider] },
    };
    writeCache(report, { path, now: NOW });

    // 30 minutes later (within 1h TTL): 1.5h elapsed (30%), delta drops from 35 to 25, runsOutInSec increases.
    const hit = readCache({ path, now: NOW + 1800_000, ttlMs: 3600_000 });
    assert.ok(hit);
    const win = hit.report.providers[0].windows[0];
    assert.equal(win.resetsInSec, 3.5 * 3600);
    assert.ok(win.pace);
    assert.equal(win.pace.elapsedPercent, 30);
    assert.equal(win.pace.deltaPercent, 25);
    assert.equal(win.pace.status, "deficit");
    assert.ok(typeof win.pace.runsOutInSec === "number" && win.pace.runsOutInSec > 2945);

    const byFamWin = hit.report.byFamily.claude[0].windows[0];
    assert.equal(byFamWin.resetsInSec, 3.5 * 3600);
    assert.equal(byFamWin.pace?.elapsedPercent, 30);
    assert.equal(byFamWin.pace?.deltaPercent, 25);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD3-I07: stale fetch.lock eviction is serialized via .evict lock without unlinking a sibling's fresh lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-evict-"));
  const path = join(dir, "usage.json");
  const lockPath = resolveFetchLockPath({ path });
  const evictPath = `${lockPath}.evict`;
  try {
    // Seed an expired fetch.lock and launch two concurrent callers; only one may evict and run loader().
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 30_000, nonce: "stale-nonce" }));
    let loads = 0;
    const loader = async () => {
      loads += 1;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return makeReport(["claude"], [], NOW);
    };
    const [a, b] = await Promise.all([
      withCache({ path, now: NOW, ttlMs: 60_000, lockStaleMs: 25_000, lockPollMs: 15, lockWaitMs: 2_000 }, loader),
      withCache({ path, now: NOW, ttlMs: 60_000, lockStaleMs: 25_000, lockPollMs: 15, lockWaitMs: 2_000 }, loader),
    ]);
    assert.equal(loads, 1, "concurrent callers racing on a stale lock must coalesce to a single loader");
    assert.equal([a.cached, b.cached].sort().join(","), "false,true");
    assert.equal(existsSync(lockPath), false, "fetch.lock must be cleaned up");
    assert.equal(existsSync(evictPath), false, "fetch.lock.evict must be cleaned up in finally");

    // Also verify recovery when an abandoned stale `.evict` lock was left behind alongside a stale `fetch.lock`.
    rmSync(path, { force: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 30_000, nonce: "stale-lock" }));
    writeFileSync(evictPath, JSON.stringify({ pid: 999998, createdAt: Date.now() - 30_000, nonce: "stale-evict" }));
    let recoveredLoads = 0;
    const recovered = await withCache({ path, now: NOW, ttlMs: 60_000, lockStaleMs: 25_000 }, async () => {
      recoveredLoads += 1;
      return makeReport(["claude"], [], NOW);
    });
    assert.equal(recoveredLoads, 1);
    assert.equal(recovered.cached, false);
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(evictPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readCache forwards options.env to computeWindowPace for PI_QUOTA_PACE_WORKDAYS", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-workdays-"));
  const path = join(dir, "usage.json");
  try {
    // Weekly window spanning 7 full calendar days ending Sunday 2026-06-14T00:00:00Z.
    // At Friday 2026-06-12T00:00:00Z: calendar elapsed = 5/7 (~71.4%), workdays elapsed = 4/5 (80%).
    const resetsAt = "2026-06-14T00:00:00.000Z";
    const sampleNow = Date.parse("2026-06-12T00:00:00.000Z");
    const report = {
      engine: "pi-quota",
      schemaVersion: 1,
      readOnly: true,
      generatedAt: new Date(sampleNow - 10_000).toISOString(),
      sources: [],
      warnings: [],
      providers: [
        {
          family: "claude",
          label: "Claude (Pi)",
          account: "acct",
          plan: "pro",
          ok: true,
          error: null,
          windows: [
            {
              id: "weekly",
              label: "Weekly window",
              usedPercent: 75,
              remainingPercent: 25,
              resetsAt,
              resetsInSec: 2 * 86_400,
              windowSeconds: 7 * 86_400,
              note: null,
            },
          ],
          updatedAt: new Date(sampleNow - 10_000).toISOString(),
          expiresInMin: 60,
        },
      ],
      byFamily: {},
    };
    report.byFamily = { claude: [report.providers[0]] };
    writeCache(report, { path, now: sampleNow - 10_000 });

    const calHit = readCache({ path, now: sampleNow, ttlMs: 60_000, env: {} });
    assert.ok(calHit);
    assert.equal(calHit.report.providers[0].windows[0].pace?.mode, undefined);

    const workHit = readCache({ path, now: sampleNow, ttlMs: 60_000, env: { PI_QUOTA_PACE_WORKDAYS: "1" } });
    assert.ok(workHit);
    assert.equal(workHit.report.providers[0].windows[0].pace?.mode, "workdays");
    assert.ok(
      (workHit.report.providers[0].windows[0].pace?.elapsedPercent ?? 0) >
        (calHit.report.providers[0].windows[0].pace?.elapsedPercent ?? 0),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearCache returns removed: false on missing file and removed: true when deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-clear-"));
  const path = join(dir, "usage.json");
  try {
    assert.deepEqual(clearCache({ path }), { removed: false, path });
    writeCache(makeReport(["claude"], [], NOW), { path, now: NOW });
    assert.equal(existsSync(path), true);
    assert.deepEqual(clearCache({ path }), { removed: true, path });
    assert.equal(existsSync(path), false);
    assert.deepEqual(clearCache({ path }), { removed: false, path });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readCache and mergeReportIntoCache filter null/corrupt entries in providers, byFamily, and warnings", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-corrupt-"));
  const path = join(dir, "usage.json");
  try {
    const valid = makeProvider("claude");
    writeFileSync(
      path,
      JSON.stringify({
        savedAt: NOW,
        partial: false,
        excludedFamilies: [],
        familySavedAt: { claude: NOW },
        report: {
          generatedAt: new Date(NOW).toISOString(),
          warnings: [null, 42, "claude: valid warning"],
          providers: [null, "bad", valid],
          byFamily: {
            claude: [null, valid],
            broken: "not-an-array",
          },
        },
      }),
    );

    const hit = readCache({ path, now: NOW + 1_000, ttlMs: 60_000 });
    assert.ok(hit);
    assert.equal(hit.report.providers.length, 1);
    assert.equal(hit.report.providers[0].family, "claude");
    assert.deepEqual(hit.report.warnings, ["claude: valid warning"]);
    assert.equal(hit.report.byFamily.claude.length, 1);
    assert.equal("broken" in hit.report.byFamily, false);

    const merged = mergeReportIntoCache(
      /** @type {any} */ ({
        providers: [null, valid],
        byFamily: { claude: [null, valid] },
        warnings: [null, 123, "claude: old"],
      }),
      /** @type {any} */ ({
        providers: [makeProvider("codex")],
        byFamily: { codex: [null, makeProvider("codex")] },
        warnings: [undefined, "codex: fresh"],
      }),
    );
    assert.equal(merged.providers.length, 2);
    assert.deepEqual(merged.warnings, ["codex: fresh", "claude: old"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withCache immediately evicts a fresh fetch.lock owned by a dead PID (ESRCH)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-deadpid-"));
  const path = join(dir, "usage.json");
  const lockPath = resolveFetchLockPath({ path });
  try {
    // Pick a PID guaranteed to return ESRCH without sending signals to live processes.
    let deadPid = 2_000_000;
    while (deadPid < 2_000_100) {
      try {
        process.kill(deadPid, 0);
        deadPid += 1;
      } catch (error) {
        if (error?.code === "ESRCH") break;
        deadPid += 1;
      }
    }
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, createdAt: Date.now(), nonce: "dead-owner" }));
    const start = Date.now();
    let loads = 0;
    const res = await withCache(
      { path, now: NOW, ttlMs: 60_000, lockStaleMs: 25_000, lockWaitMs: 3_000 },
      async () => {
        loads += 1;
        return makeReport(["claude"], [], NOW);
      },
    );
    const elapsedMs = Date.now() - start;
    assert.equal(loads, 1);
    assert.equal(res.cached, false);
    assert.ok(elapsedMs < 1_000, `dead-PID lock should evict immediately (took ${elapsedMs}ms)`);
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withCache caps cache lifetime to 10s when every configured provider fails transiently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-transient-ttl-"));
  const path = join(dir, "usage.json");
  try {
    const transientOnlyReport = {
      generatedAt: new Date(NOW).toISOString(),
      warnings: [],
      providers: [
        makeProvider("claude", { ok: false, windows: [], error: "fetch failed: ENOTFOUND" }),
        makeProvider("codex", { ok: false, notConfigured: true, windows: [], error: "no codex credential" }),
      ],
      byFamily: {},
    };
    transientOnlyReport.byFamily = {
      claude: [transientOnlyReport.providers[0]],
      codex: [transientOnlyReport.providers[1]],
    };

    await withCache({ path, now: NOW, ttlMs: 60_000 }, async () => transientOnlyReport);
    const warm = readCache({ path, now: NOW + 5_000, ttlMs: 60_000 });
    assert.ok(warm, "transient report stays warm within 10s");
    assert.equal(warm.ageMs, 5_000, "transient cap must preserve accurate ageMs via maxTtlMs instead of backdating savedAt");
    assert.equal(
      readCache({ path, now: NOW + 11_000, ttlMs: 60_000 }),
      null,
      "transient-only report must expire after 10s instead of lingering for full 60s TTL",
    );
    assert.equal(
      readCache({ path, now: NOW + 11_000, ttlMs: 300_000 }),
      null,
      "transient-only maxTtlMs cap must also apply to longer-TTL callers",
    );
    const envelope = JSON.parse(readFileSync(path, "utf-8"));
    assert.equal(envelope.savedAt, NOW);
    assert.equal(envelope.maxTtlMs, TRANSIENT_ONLY_TTL_MS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L1-2: withCache with requiredFamilies: [] keeps auto-discovered families and never leaks github-actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-l1-2-"));
  const path = join(dir, "usage.json");
  try {
    writeCache(
      makeReport(["claude", "codex", "antigravity", "opencode-go", "copilot", "github-actions"], [], NOW),
      { path, now: NOW },
    );
    let loads = 0;
    const hit = await withCache(
      {
        path,
        now: NOW + 5_000,
        ttlMs: 60_000,
        excludeFamilies: new Set(["claude", "codex", "antigravity", "opencode-go"]),
        requiredFamilies: [],
      },
      async () => {
        loads += 1;
        return makeReport(["copilot"]);
      },
    );
    assert.equal(hit.cached, true);
    assert.equal(loads, 0);
    assert.deepEqual(Object.keys(hit.report.byFamily), ["copilot"]);
    assert.deepEqual(hit.report.providers.map((p) => p.family), ["copilot"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L1-3: short-TTL partial withCache preserves still-fresh sibling families for default-TTL readers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-l1-3-"));
  const path = join(dir, "usage.json");
  try {
    writeCache(makeReport(["claude", "codex", "antigravity", "opencode-go"], [], NOW), { path, now: NOW });
    // 20s later, a --watch 5 claude partial refresh misses its 5s TTL and rewrites claude;
    // codex/antigravity/opencode-go (20s old < 60s DEFAULT_TTL_MS) must be preserved!
    const refreshed = await withCache(
      { path, now: NOW + 20_000, ttlMs: 5_000, families: ["claude"] },
      async () => makeReport(["claude"], [], NOW + 20_000),
    );
    assert.equal(refreshed.cached, false);

    const fullHit = readCache({ path, now: NOW + 25_000, ttlMs: 60_000 });
    assert.ok(fullHit);
    assert.deepEqual(
      Object.keys(fullHit.report.byFamily).sort(),
      ["antigravity", "claude", "codex", "opencode-go"],
      "short-TTL partial refresh must not evict still-fresh siblings",
    );
    assert.equal(fullHit.familySavedAt.claude, NOW + 20_000);
    assert.equal(fullHit.familySavedAt.codex, NOW);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L1-8, P1-4, L1-10: readCache expires future-skewed caches, shares provider/byFamily refs, and mergeReportIntoCache preserves claudeSource", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-l1-8-"));
  const path = join(dir, "usage.json");
  try {
    // Future-dated cache (> 60s ahead of now) is treated as expired; small skew (< 60s) clamps ageMs to 0.
    writeCache(makeReport(["claude", "codex"], [], NOW + 120_000), { path, now: NOW + 120_000 });
    assert.equal(readCache({ path, now: NOW, ttlMs: 60_000 }), null, "cache >60s in the future must expire");

    writeCache(makeReport(["claude", "codex"], [], NOW + 10_000), { path, now: NOW + 10_000 });
    const slightSkew = readCache({ path, now: NOW, ttlMs: 60_000 });
    assert.ok(slightSkew);
    assert.equal(slightSkew.ageMs, 0, "ageMs must clamp to >= 0");
    assert.strictEqual(
      slightSkew.report.byFamily.claude[0],
      slightSkew.report.providers[0],
      "readCache must re-link byFamily to share provider object references",
    );

    const existing = { ...makeReport(["claude", "codex"], [], NOW), claudeSource: "claude-code" };
    const partialCodex = { ...makeReport(["codex"], [], NOW + 5_000), claudeSource: null };
    const merged = mergeReportIntoCache(existing, partialCodex);
    assert.equal(merged.claudeSource, "claude-code", "partial merge without claude must preserve claudeSource");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1, P1-5, P1-7: isWarmHealthyReport accepts notConfigured, skipCachedHistory skips cache hits only, and enrichCachedTransientIncidents fast-returns", async () => {
  assert.equal(
    isWarmHealthyReport({
      providers: [
        { family: "claude", ok: true },
        { family: "opencode-go", ok: false, notConfigured: true },
      ],
    }),
    true,
    "notConfigured providers must still qualify for the warm-healthy fast path",
  );
  assert.equal(
    isWarmHealthyReport({
      providers: [
        { family: "claude", ok: true },
        { family: "codex", ok: false, notConfigured: false, error: "HTTP 503" },
      ],
    }),
    false,
  );

  const healthyReport = makeReport(["claude"], [], NOW);
  assert.strictEqual(
    await enrichCachedTransientIncidents(healthyReport, { now: NOW }),
    healthyReport,
    "healthy report returns same reference immediately",
  );

  const dir = mkdtempSync(join(tmpdir(), "pi-quota-report-p1-5-"));
  try {
    const historyPath = join(dir, ".local", "state", "pi-quota", "history.json");
    let collectCalls = 0;
    const collectFn = async () => {
      collectCalls += 1;
      return makeReport(["claude"], [], NOW);
    };

    // Cache miss with skipCachedHistory: true STILL records history.
    const first = await loadQuotaReport({
      home: dir,
      env: {},
      now: NOW,
      families: ["claude"],
      skipCachedHistory: true,
      collectFn,
    });
    assert.equal(first.cached, false);
    assert.equal(collectCalls, 1);
    assert.equal(existsSync(historyPath), true, "cache miss must still record history");

    // Seed a 2nd sample so sparkline would appear if history were attached on cache hit.
    writeFileSync(
      historyPath,
      JSON.stringify({
        version: 1,
        series: {
          "claude:pi:5h": [
            { ts: NOW - 30 * 60_000, used: 10 },
            { ts: NOW, used: 25 },
          ],
        },
      }),
    );

    const second = await loadQuotaReport({
      home: dir,
      env: {},
      now: NOW + 5_000,
      families: ["claude"],
      skipCachedHistory: true,
      collectFn,
    });
    assert.equal(second.cached, true);
    assert.equal(collectCalls, 1);
    assert.equal(
      second.report.providers[0].windows[0].sparkline,
      undefined,
      "warm cache hit with skipCachedHistory: true must skip history attachment",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD5-I05: partial refresh replacing the only previously healthy family with a transient failure caps maxTtlMs to 10s", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cache-jd5-i05-"));
  const path = join(dir, "usage.json");
  try {
    writeCache(makeReport(["claude"], [], NOW), { path, now: NOW });
    const transientClaude = {
      ...makeReport(["claude"], [], NOW + 5_000),
      providers: [
        {
          family: "claude",
          label: "Claude (Pi)",
          account: "acct",
          plan: "pro",
          ok: false,
          notConfigured: false,
          error: "Claude usage request failed: HTTP 503",
          windows: [],
          updatedAt: new Date(NOW + 5_000).toISOString(),
          expiresInMin: 60,
        },
      ],
    };
    transientClaude.byFamily = { claude: [transientClaude.providers[0]] };

    await withCache(
      { path, now: NOW + 5_000, ttlMs: 60_000, families: ["claude"], force: true },
      async () => transientClaude,
    );

    const envelope = JSON.parse(readFileSync(path, "utf-8"));
    assert.equal(envelope.maxTtlMs, TRANSIENT_ONLY_TTL_MS);
    assert.equal(readCache({ path, now: NOW + 16_000, ttlMs: 60_000 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

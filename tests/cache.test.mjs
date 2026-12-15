/**
 * Local cache tests: partial/omarchy cache hits, warning scoping, compact JSON.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readCache, withCache, writeCache } from "../src/cache.js";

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

    // First `piquota omarchy` run with native claude & codex excluded writes partial: true.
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
    assert.equal(envelope.partial, true);

    // Second repeat run within TTL MUST hit cache even though envelope.partial === true.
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

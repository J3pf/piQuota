import test from "node:test";
import assert from "node:assert/strict";

import { recommendProvider, renderRecommendation } from "../src/recommend.js";
import { ansiPalette, plainPalette } from "../src/render/theme.js";

function makeProvider(overrides = {}) {
  return {
    family: "claude",
    label: "Claude (Claude Code CLI)",
    account: "alice@example.com",
    plan: "max",
    ok: true,
    notConfigured: false,
    error: null,
    provenance: "live-api",
    sourceKind: "claude-code",
    primaryWindowId: "5h",
    windows: [
      {
        id: "5h",
        label: "5h window",
        usedPercent: 20,
        remainingPercent: 80,
        resetsAt: "2026-12-16T23:00:00.000Z",
        resetsInSec: 7200,
        windowSeconds: 5 * 3600,
        note: null,
        pace: {
          elapsedPercent: 20,
          deltaPercent: 0,
          status: "on-pace",
          runsOutInSec: null,
          lastsUntilReset: true,
        },
      },
    ],
    ...overrides,
  };
}

test("recommendProvider: returns empty recommendation when report is null, empty, or all providers excluded", () => {
  for (const input of [null, undefined, {}, { providers: [] }]) {
    const rec = recommendProvider(input);
    assert.equal(rec.best, null);
    assert.deepEqual(rec.ranked, []);
    assert.equal(rec.summary, "No healthy providers with remaining quota available");
  }

  const excludedReport = {
    providers: [
      makeProvider({ family: "claude", notConfigured: true }),
      makeProvider({ family: "codex", ok: false, error: "HTTP 500" }),
      makeProvider({
        family: "antigravity",
        windows: [{ id: "5h", label: "5h", usedPercent: 100, remainingPercent: 0, resetsInSec: 1200 }],
      }),
      makeProvider({
        family: "opencode-go",
        windows: [{ id: "5h", label: "5h", usedPercent: null, remainingPercent: 0, resetsInSec: 1200 }],
      }),
      makeProvider({
        family: "copilot",
        windows: [{ id: "monthly", label: "Monthly", usedPercent: null, remainingPercent: null, note: null }],
        spend: null,
        note: null,
      }),
    ],
  };

  const rec = recommendProvider(excludedReport);
  assert.equal(rec.best, null);
  assert.deepEqual(rec.ranked, []);
  assert.equal(rec.summary, "No healthy providers with remaining quota available");
});

test("recommendProvider: ranks healthy providers by headroom and produces a concise summary", () => {
  const report = {
    providers: [
      makeProvider({
        family: "claude",
        label: "Claude (Claude Code CLI)",
        windows: [
          {
            id: "5h",
            label: "5h window",
            usedPercent: 30,
            remainingPercent: 70,
            resetsInSec: 3600,
            pace: { status: "on-pace", lastsUntilReset: true },
          },
        ],
      }),
      makeProvider({
        family: "antigravity",
        label: "Antigravity (agy CLI)",
        sourceKind: "agy-cli",
        provenance: "cli-usage",
        windows: [
          {
            id: "5h",
            label: "5h window",
            usedPercent: 6,
            remainingPercent: 94,
            resetsInSec: 5400,
            pace: { status: "on-pace", lastsUntilReset: true },
          },
        ],
      }),
    ],
  };

  const rec = recommendProvider(report);
  assert.equal(rec.ranked.length, 2);
  assert.equal(rec.best?.family, "antigravity");
  assert.equal(rec.best?.score, 94);
  assert.equal(rec.best?.remainingPercent, 94);
  assert.equal(rec.best?.sourceKind, "agy-cli");
  assert.equal(rec.best?.windowId, "5h");
  assert.equal(rec.best?.paceStatus, "on-pace");
  assert.equal(rec.best?.provenance, "cli-usage");
  assert.equal(rec.summary, "Use Antigravity (agy CLI) — 94% left, on pace");
  assert.equal(rec.ranked[1].family, "claude");
  assert.equal(rec.ranked[1].score, 70);
});

test("recommendProvider: applies pace bonus/penalties, recent burn penalty, freshness penalty, and incident penalty accurately", () => {
  const report = {
    providers: [
      makeProvider({
        family: "claude",
        label: "Claude Reserve",
        windows: [
          {
            id: "5h",
            label: "5h",
            usedPercent: 2,
            remainingPercent: 98,
            resetsInSec: 1000,
            pace: { status: "reserve", lastsUntilReset: true },
          },
        ],
      }),
      makeProvider({
        family: "codex",
        label: "Codex Deficit Runs Out",
        windows: [
          {
            id: "5h",
            label: "5h",
            usedPercent: 20,
            remainingPercent: 80,
            resetsInSec: 1000,
            pace: { status: "deficit", lastsUntilReset: false },
            recentBurnPctPerHour: 45,
          },
        ],
      }),
      makeProvider({
        family: "antigravity",
        label: "Antigravity Sticky Incident",
        provenance: "sticky-cache",
        providerIncident: { indicator: "major", description: "Partial outage" },
        windows: [
          {
            id: "5h",
            label: "5h",
            usedPercent: 10,
            remainingPercent: 90,
            resetsInSec: 1000,
            pace: { status: "on-pace", lastsUntilReset: true },
          },
        ],
      }),
      makeProvider({
        family: "opencode-go",
        label: "OpenCode Operational Incident Ignored",
        providerIncident: { indicator: "none", description: "All Systems Operational" },
        windows: [
          {
            id: "5h",
            label: "5h",
            usedPercent: 30,
            remainingPercent: 70,
            resetsInSec: 1000,
            pace: { status: "deficit", lastsUntilReset: true },
            recentBurnPctPerHour: 39.9,
          },
        ],
      }),
    ],
  };

  const rec = recommendProvider(report);
  const byFamily = Object.fromEntries(rec.ranked.map((item) => [item.family, item]));

  // 98 + 5 (reserve) -> clamped to 100
  assert.equal(byFamily.claude.score, 100);
  assert.match(byFamily.claude.reason, /in reserve/);

  // 80 - 10 (deficit) - 15 (lastsUntilReset === false) - 10 (burn >= 40) = 45
  assert.equal(byFamily.codex.score, 45);
  assert.match(byFamily.codex.reason, /deficit pace/);
  assert.match(byFamily.codex.reason, /may run out before reset/);
  assert.match(byFamily.codex.reason, /high burn 45%\/h/);

  // 90 - 20 (sticky-cache) - 30 (active incident) = 40
  assert.equal(byFamily.antigravity.score, 40);
  assert.match(byFamily.antigravity.reason, /stale cache/);
  assert.match(byFamily.antigravity.reason, /incident \(major\)/);

  // 70 - 10 (deficit, lastsUntilReset true) - 0 (burn 39.9 < 40) - 0 (indicator === "none") = 60
  assert.equal(byFamily["opencode-go"].score, 60);
  assert.doesNotMatch(byFamily["opencode-go"].reason, /incident/);

  assert.deepEqual(
    rec.ranked.map((item) => item.family),
    ["claude", "opencode-go", "codex", "antigravity"],
  );
});

test("recommendProvider: penalizes low weekly windows, disqualifies exhausted non-auxiliary windows, and ignores auxiliary sub-limits", () => {
  const report = {
    providers: [
      makeProvider({
        family: "claude",
        label: "Claude Low Weekly",
        primaryWindowId: "5h",
        windows: [
          { id: "5h", label: "5h", usedPercent: 10, remainingPercent: 90, resetsInSec: 3600 },
          { id: "weekly", label: "Weekly", usedPercent: 88, remainingPercent: 12, resetsInSec: 86400 },
        ],
      }),
      makeProvider({
        family: "codex",
        label: "Codex Exhausted Weekly",
        primaryWindowId: "5h",
        windows: [
          { id: "5h", label: "5h", usedPercent: 10, remainingPercent: 90, resetsInSec: 3600 },
          { id: "weekly", label: "Weekly", usedPercent: 100, remainingPercent: 0, resetsInSec: 86400 },
        ],
      }),
      makeProvider({
        family: "opencode-go",
        label: "OpenCode Healthy 45%",
        primaryWindowId: "5h",
        windows: [
          { id: "5h", label: "5h", usedPercent: 55, remainingPercent: 45, resetsInSec: 3600 },
          { id: "weekly", label: "Weekly", usedPercent: 40, remainingPercent: 60, resetsInSec: 86400 },
        ],
      }),
      makeProvider({
        family: "antigravity",
        label: "Antigravity Auxiliary Exhausted Only",
        primaryWindowId: "5h",
        windows: [
          { id: "5h", label: "5h", usedPercent: 10, remainingPercent: 90, resetsInSec: 3600 },
          { id: "weekly-opus", label: "Opus weekly", usedPercent: 100, remainingPercent: 0, resetsInSec: 86400 },
          { id: "code-review", label: "Code review", usedPercent: 100, remainingPercent: 0, resetsInSec: 86400 },
        ],
      }),
    ],
  };

  const rec = recommendProvider(report);
  const byFamily = Object.fromEntries(rec.ranked.map((item) => [item.family, item]));

  // 90 - 25 = 65
  assert.equal(byFamily.claude.score, 65);
  assert.match(byFamily.claude.reason, /weekly low \(12%\)/);

  // Weekly-exhausted provider cannot serve requests and is disqualified rather than outranking a healthy 45% provider.
  assert.equal(byFamily.codex, undefined);
  assert.equal(byFamily["opencode-go"].score, 45);

  // Auxiliary sub-limits do not disqualify or penalize main headroom
  assert.equal(byFamily.antigravity.score, 90);
  assert.equal(rec.best?.family, "antigravity");
});

test("recommendProvider: scores healthy pay-as-you-go and balance providers at base 50 and clamps scores to [0, 100]", () => {
  const report = {
    providers: [
      makeProvider({
        family: "openrouter",
        label: "OpenRouter (Pi)",
        primaryWindowId: "spend",
        spend: { amount: 4.2, cap: null, currency: "USD" },
        windows: [
          { id: "spend", label: "Spend (no cap)", usedPercent: null, remainingPercent: null, note: "30d $4.20" },
        ],
      }),
      makeProvider({
        family: "copilot",
        label: "Balance Provider",
        primaryWindowId: "balance",
        balance: { amount: 18.5, currency: "USD" },
        windows: [
          { id: "balance", label: "Balance", usedPercent: null, remainingPercent: null, note: "$18.50" },
        ],
      }),
      makeProvider({
        family: "claude",
        label: "Clamped Zero",
        provenance: "sticky-cache",
        providerIncident: { indicator: "critical", description: "Down" },
        windows: [
          {
            id: "5h",
            label: "5h",
            usedPercent: 90,
            remainingPercent: 10,
            resetsInSec: 600,
            pace: { status: "deficit", lastsUntilReset: false },
            recentBurnPctPerHour: 80,
          },
        ],
      }),
    ],
  };

  const rec = recommendProvider(report);
  const byFamily = Object.fromEntries(rec.ranked.map((item) => [item.family, item]));

  assert.equal(byFamily.openrouter.score, 50);
  assert.equal(byFamily.openrouter.remainingPercent, null);
  assert.match(byFamily.openrouter.reason, /pay-as-you-go/);

  assert.equal(byFamily.copilot.score, 50);
  assert.equal(byFamily.copilot.remainingPercent, null);
  assert.match(byFamily.copilot.reason, /balance active/);

  assert.equal(byFamily.claude.score, 0);
});

test("recommendProvider: breaks score ties deterministically by descending remainingPercent, then original index", () => {
  const report = {
    providers: [
      makeProvider({
        family: "openrouter",
        label: "OpenRouter PAYG",
        primaryWindowId: "spend",
        spend: { amount: 1, cap: null, currency: "USD" },
        windows: [{ id: "spend", label: "Spend", usedPercent: null, remainingPercent: null, note: "$1" }],
      }),
      makeProvider({
        family: "claude",
        label: "Claude First 50",
        windows: [{ id: "5h", label: "5h", usedPercent: 50, remainingPercent: 50, resetsInSec: 1800 }],
      }),
      makeProvider({
        family: "codex",
        label: "Codex Second 50",
        windows: [{ id: "5h", label: "5h", usedPercent: 50, remainingPercent: 50, resetsInSec: 1800 }],
      }),
      makeProvider({
        family: "antigravity",
        label: "Antigravity Higher Remaining Penalized To 50",
        provenance: "sticky-cache",
        windows: [{ id: "5h", label: "5h", usedPercent: 30, remainingPercent: 70, resetsInSec: 1800 }],
      }),
    ],
  };

  const rec = recommendProvider(report);
  assert.deepEqual(
    rec.ranked.map((item) => item.family),
    ["antigravity", "claude", "codex", "openrouter"],
  );
  assert.ok(rec.ranked.every((item) => item.score === 50));
});

test("recommendProvider: prefers provider.primaryWindowId over selectPrimaryWindow fallback and respects family filter", () => {
  const report = {
    providers: [
      makeProvider({
        family: "claude",
        label: "Claude Explicit Primary",
        primaryWindowId: "weekly",
        windows: [
          { id: "5h", label: "5h", usedPercent: 80, remainingPercent: 20, resetsInSec: 1800 },
          { id: "weekly", label: "Weekly", usedPercent: 10, remainingPercent: 90, resetsInSec: 86400 },
        ],
      }),
      makeProvider({
        family: "codex",
        label: "Codex",
        windows: [{ id: "5h", label: "5h", usedPercent: 5, remainingPercent: 95, resetsInSec: 1800 }],
      }),
    ],
  };

  const filtered = recommendProvider(report, { families: ["claude"] });
  assert.equal(filtered.ranked.length, 1);
  assert.equal(filtered.best?.family, "claude");
  assert.equal(filtered.best?.windowId, "weekly");
  assert.equal(filtered.best?.remainingPercent, 90);
  // 5h has 20% remaining (>= 15%), so no secondary depletion penalty
  assert.equal(filtered.best?.score, 90);
});

test("recommendProvider: redacts emails and secret tokens from every field and omits raw account", () => {
  const report = {
    providers: [
      makeProvider({
        family: "claude",
        label: "Claude for secret.user@example.com sk-ant-api03-supersecretvalue12345",
        account: "owner@private.org",
        providerIncident: {
          indicator: "minor",
          description: "Token Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcd1234",
        },
        windows: [
          { id: "5h", label: "5h", usedPercent: 15, remainingPercent: 85, resetsInSec: 3600 },
        ],
      }),
    ],
  };

  const rec = recommendProvider(report);
  const serialized = JSON.stringify(rec);

  assert.equal("account" in rec.ranked[0], false);
  assert.ok(!serialized.includes("secret.user@example.com"));
  assert.ok(!serialized.includes("owner@private.org"));
  assert.ok(!serialized.includes("supersecretvalue12345"));
  assert.ok(!serialized.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(serialized.includes("<email>"));
  assert.ok(serialized.includes("<redacted>"));
});

test("renderRecommendation: renders a highlighted recommendation and ranked list for terminal output", () => {
  const rec = recommendProvider({
    providers: [
      makeProvider({
        family: "antigravity",
        label: "Antigravity (agy CLI)",
        windows: [{ id: "5h", label: "5h", usedPercent: 6, remainingPercent: 94, resetsInSec: 7200 }],
      }),
      makeProvider({
        family: "claude",
        label: "Claude (Pi)",
        windows: [{ id: "5h", label: "5h", usedPercent: 45, remainingPercent: 55, resetsInSec: 3600 }],
      }),
    ],
  });

  const plainLines = renderRecommendation(rec, plainPalette());
  assert.equal(plainLines.length, 3);
  assert.match(plainLines[0], /^Recommended: Antigravity \(agy CLI\)/);
  assert.match(plainLines[0], /score 94\.0/);
  assert.match(plainLines[1], /1\.\s+● Antigravity \(agy CLI\)/);
  assert.match(plainLines[1], /resets in 2h 0m/);
  assert.match(plainLines[2], /2\.\s+◑ Claude \(Pi\)/);

  const ansiLines = renderRecommendation(rec, ansiPalette({ color: true }));
  assert.equal(ansiLines.length, 3);
  assert.ok(ansiLines[0].includes("\u001b["));
});

test("renderRecommendation: renders a single warning line when no healthy providers exist", () => {
  const rec = recommendProvider({ providers: [] });
  const lines = renderRecommendation(rec, plainPalette());
  assert.deepEqual(lines, ["No healthy providers with remaining quota available"]);
});

test("recommendProvider: exposes numeric runsOutInSec and recentBurnPctPerHour on ranked entries", () => {
  const rec = recommendProvider({
    providers: [
      makeProvider({
        family: "claude",
        label: "Claude Fast Burn",
        windows: [
          {
            id: "5h",
            label: "5h",
            usedPercent: 40,
            remainingPercent: 60,
            resetsInSec: 10800,
            pace: { status: "deficit", lastsUntilReset: false, runsOutInSec: 3600.4 },
            recentBurnPctPerHour: 42.36,
          },
        ],
      }),
      makeProvider({
        family: "codex",
        label: "Codex Calm",
        windows: [
          {
            id: "5h",
            label: "5h",
            usedPercent: 10,
            remainingPercent: 90,
            resetsInSec: 14400,
          },
        ],
      }),
    ],
  });

  const byFamily = Object.fromEntries(rec.ranked.map((item) => [item.family, item]));
  assert.equal(byFamily.claude.runsOutInSec, 3600);
  assert.equal(byFamily.claude.recentBurnPctPerHour, 42.4);
  assert.equal(byFamily.codex.runsOutInSec, null);
  assert.equal(byFamily.codex.recentBurnPctPerHour, null);
});

test("JD4-I04: renderRecommendation renders resetsInSec <= 0 as 'resetting now' instead of 'resets in now'", () => {
  const rec = recommendProvider({
    providers: [
      makeProvider({
        family: "claude",
        label: "Claude Resetting",
        windows: [{ id: "5h", label: "5h", usedPercent: 20, remainingPercent: 80, resetsInSec: 0 }],
      }),
      makeProvider({
        family: "codex",
        label: "Codex Positive",
        windows: [{ id: "5h", label: "5h", usedPercent: 30, remainingPercent: 70, resetsInSec: 7200 }],
      }),
    ],
  });

  const lines = renderRecommendation(rec, plainPalette());
  assert.match(lines[1], /· resetting now/);
  assert.equal(lines[1].includes("resets in now"), false);
  assert.match(lines[2], /· resets in 2h 0m/);
});

test("recommendProvider: L4-1 disqualifies depleted spend caps, zero balances, empty credits, and note-only payloads", () => {
  const report = {
    providers: [
      makeProvider({
        family: "openrouter",
        label: "OpenRouter $0 Funded Credits",
        primaryWindowId: "credits",
        spend: { amount: 0, cap: 0, currency: "USD" },
        windows: [{ id: "credits", label: "Credits", usedPercent: null, remainingPercent: null, note: "$0.00 / $0.00" }],
      }),
      makeProvider({
        family: "claude",
        label: "Capped Spend Exhausted",
        primaryWindowId: "spend",
        spend: { amount: 25, cap: 25, currency: "USD" },
        windows: [{ id: "spend", label: "Spend", usedPercent: null, remainingPercent: null, note: "$25 / $25" }],
      }),
      makeProvider({
        family: "codex",
        label: "Zero Numeric Balance",
        primaryWindowId: "balance",
        balance: 0,
        windows: [{ id: "balance", label: "Balance", usedPercent: null, remainingPercent: null, note: "$0.00" }],
      }),
      makeProvider({
        family: "antigravity",
        label: "Zero Object Balance",
        primaryWindowId: "balance",
        balance: { remaining: 0, amount: 0, currency: "USD" },
        windows: [{ id: "balance", label: "Balance", usedPercent: null, remainingPercent: null, note: "$0.00" }],
      }),
      makeProvider({
        family: "copilot",
        label: "Credits Window Without Balance Or Cap",
        primaryWindowId: "credits",
        windows: [{ id: "credits", label: "Credits", usedPercent: null, remainingPercent: null, note: "no cap" }],
      }),
      makeProvider({
        family: "opencode-go",
        label: "Note Only Without Spend Or Balance",
        primaryWindowId: "info",
        note: "connected",
        windows: [{ id: "info", label: "Info", usedPercent: null, remainingPercent: null, note: "active" }],
      }),
    ],
  };

  const disqualified = recommendProvider(report);
  assert.equal(disqualified.best, null);
  assert.deepEqual(disqualified.ranked, []);

  // Positive capped spend and positive balance remain eligible.
  const activeReport = {
    providers: [
      makeProvider({
        family: "openrouter",
        label: "OpenRouter Positive Cap",
        primaryWindowId: "credits",
        spend: { amount: 2, cap: 10, currency: "USD" },
        windows: [{ id: "credits", label: "Credits", usedPercent: null, remainingPercent: null, note: "$2 / $10" }],
      }),
      makeProvider({
        family: "copilot",
        label: "Positive Numeric Balance",
        primaryWindowId: "balance",
        balance: 12.5,
        windows: [{ id: "balance", label: "Balance", usedPercent: null, remainingPercent: null }],
      }),
    ],
  };
  const active = recommendProvider(activeReport);
  assert.equal(active.ranked.length, 2);
  assert.equal(active.ranked[0].score, 50);
  assert.equal(active.ranked[1].score, 50);
});

test("recommendProvider: L4-3 excludes non-LLM github-actions unless explicitly requested in options.families", () => {
  const report = {
    providers: [
      makeProvider({
        family: "github-actions",
        label: "GitHub Actions",
        primaryWindowId: "monthly",
        windows: [{ id: "monthly", label: "Monthly", usedPercent: 1, remainingPercent: 99, resetsInSec: 86400 }],
      }),
      makeProvider({
        family: "claude",
        label: "Claude (Pi)",
        windows: [{ id: "5h", label: "5h", usedPercent: 40, remainingPercent: 60, resetsInSec: 3600 }],
      }),
    ],
  };

  const defaultRec = recommendProvider(report);
  assert.deepEqual(defaultRec.ranked.map((r) => r.family), ["claude"]);
  assert.equal(defaultRec.best?.family, "claude");

  const explicitRec = recommendProvider(report, { families: ["github-actions"] });
  assert.deepEqual(explicitRec.ranked.map((r) => r.family), ["github-actions"]);
  assert.equal(explicitRec.best?.family, "github-actions");
});

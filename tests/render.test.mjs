/**
 * Renderer tests: thresholds, widths and the guarantees that keep the panel
 * readable next to long degradation messages.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { bar, plainPalette, ringGlyph, thresholdKey } from "../src/render/theme.js";
import {
  headlineWindow,
  isHotPace,
  renderBoxWidget,
  renderProviderLines,
  renderCompact,
  renderPanel,
  renderStatusLine,
  visibleLength,
} from "../src/render/panel.js";
import { fetchQuota as fetchCodexQuota } from "../src/providers/codex.js";
import { jsonResponse } from "./helpers.mjs";
import {
  buildWindow,
  clampPercent,
  computeWindowPace,
  humanDuration,
  humanReset,
  inferWindowSeconds,
  parseReset,
  sanitizeQuotaResultForExport,
  selectPrimaryWindow,
  workingSecondsBetween,
} from "../src/model.js";

/** @param {Partial<import("../src/model.js").QuotaWindow>} overrides */
function windowFixture(overrides = {}) {
  return {
    id: "5h",
    label: "5h window",
    usedPercent: 20,
    remainingPercent: 80,
    resetsAt: null,
    resetsInSec: 7200,
    windowSeconds: null,
    note: null,
    ...overrides,
  };
}

/** @param {Partial<import("../src/model.js").QuotaResult>} overrides */
function providerFixture(overrides = {}) {
  return {
    family: "codex",
    label: "Codex (Pi)",
    account: "fixture@example.com",
    plan: "plus",
    windows: [windowFixture()],
    error: null,
    ok: true,
    updatedAt: "2030-01-01T00:00:00.000Z",
    source: "/tmp/auth.json",
    expiresInMin: 600,
    ...overrides,
  };
}

test("thresholds match the agreed colour bands", () => {
  assert.equal(thresholdKey(100), "ok");
  assert.equal(thresholdKey(51), "ok");
  assert.equal(thresholdKey(50), "warn");
  assert.equal(thresholdKey(20), "warn");
  assert.equal(thresholdKey(19.9), "danger");
  assert.equal(thresholdKey(0), "danger");
  assert.equal(thresholdKey(null), "unknown");
});

test("ring glyphs cover the full range including the unknown state", () => {
  assert.equal(ringGlyph(null), "◌");
  assert.equal(ringGlyph(100), "●");
  assert.equal(ringGlyph(50), "◑");
  assert.equal(ringGlyph(5), "○");
});

test("bars fill proportionally and tolerate missing values", () => {
  assert.equal(bar(100, 10), "█".repeat(10));
  assert.equal(bar(0, 10), "░".repeat(10));
  assert.equal(bar(50, 10), "█".repeat(5) + "░".repeat(5));
  assert.equal(bar(null, 4), "····");
});

test("the headline window is the tightest one", () => {
  const provider = providerFixture({
    windows: [windowFixture({ id: "weekly", remainingPercent: 90 }), windowFixture({ id: "5h", remainingPercent: 12 })],
  });
  assert.equal(headlineWindow(provider)?.id, "5h");
});

test("reset countdowns read as human durations", () => {
  assert.equal(humanDuration(11520), "3h 12m");
  assert.equal(humanDuration(0), "now");
  assert.equal(humanDuration(45), "45s");
  assert.equal(humanReset(11520), "reset in 3h 12m");
  assert.equal(humanReset(null), "reset unknown");
});

test("the panel keeps a uniform width even when a message is long", () => {
  const providers = [
    providerFixture(),
    providerFixture({
      family: "opencode-go",
      label: "OpenCode Go (Pi)",
      ok: false,
      windows: [],
      error: "Pi key is a valid OpenCode Zen key (70 models visible). The Go 5h/weekly/monthly windows are not exposed to Pi: missing OPENCODE_GO_WORKSPACE_ID and OPENCODE_GO_AUTH_COOKIE in ~/.shuvquota.env",
    }),
  ];
  const lines = renderPanel(providers, plainPalette(), {
    generatedAt: "2030-01-01T00:00:00.000Z",
    warnings: ["one warning long enough to require wrapping inside the box as well"],
    maxWidth: 100,
  });
  const widths = new Set(lines.map((line) => visibleLength(line)));
  assert.equal(widths.size, 1, `expected one width, saw ${[...widths].join(",")}`);
  assert.ok(Math.max(...widths) <= 100);
  assert.equal(lines.some((line) => line.includes("OPENCODE_GO_WORKSPACE_ID")), true);
  assert.equal(lines.some((line) => line.includes("warn:")), true);
});

test("compact and status renderers mention every provider", () => {
  const providers = [
    providerFixture(),
    providerFixture({
      family: "claude",
      label: "Claude (Pi)",
      windows: [windowFixture({ remainingPercent: 15, resetsInSec: 11_520 })],
    }),
  ];
  const compact = renderCompact(providers, plainPalette()).join("\n");
  assert.match(compact, /Codex \(Pi\)/);
  assert.match(compact, /Claude \(Pi\)/);
  assert.match(compact, /reset in 3h 12m/);

  const status = renderStatusLine(providers, plainPalette());
  assert.match(status, /X/);
  assert.match(status, /C/);
  assert.match(status, /15%/);
});

test("transient upstream failure paints ~ + caption, not !", () => {
  const status = renderStatusLine(
    [providerFixture({ ok: false, windows: [], error: "upstream request failed: HTTP 502" })],
    plainPalette(),
  );
  assert.match(status, /X ~ upstream temporarily unavailable/);
  assert.equal(status.includes("!"), false);
});

test("throttle paints … + rate-limited caption", () => {
  const status = renderStatusLine(
    [providerFixture({ ok: false, windows: [], error: "upstream request failed: HTTP 429" })],
    plainPalette(),
  );
  assert.match(status, /X … rate-limited upstream/);
});

test("expired token paints ! + token expired caption", () => {
  const status = renderStatusLine(
    [providerFixture({ ok: false, windows: [], error: "token expired" })],
    plainPalette(),
  );
  assert.match(status, /X ! token expired/);
});

test("auth failure paints ! + credential rejected caption", () => {
  const status = renderStatusLine(
    [providerFixture({ ok: false, windows: [], error: "upstream request failed: HTTP 401" })],
    plainPalette(),
  );
  assert.match(status, /X ! credential rejected/);
});

test("missing credential paints · + not configured caption when the provider is configured", () => {
  const status = renderStatusLine(
    [providerFixture({ ok: false, windows: [], error: "no codex credential in the Pi store" })],
    plainPalette(),
  );
  assert.match(status, /X · not configured/);
});

test("unknown failure paints ? + unavailable caption", () => {
  const status = renderStatusLine(
    [providerFixture({ ok: false, windows: [], error: "API shape may have changed" })],
    plainPalette(),
  );
  assert.match(status, /X \? unavailable/);
});

test("notConfigured providers are excluded from the status line entirely", () => {
  const status = renderStatusLine(
    [
      providerFixture({ family: "claude", label: "Claude (Pi)" }),
      providerFixture({ notConfigured: true, ok: false, windows: [], error: "no codex credential in the Pi store" }),
    ],
    plainPalette(),
  );
  assert.match(status, /C/);
  assert.equal(status.includes("X"), false);

  const empty = renderStatusLine(
    [providerFixture({ notConfigured: true, ok: false, windows: [], error: "no codex credential in the Pi store" })],
    plainPalette(),
  );
  assert.equal(empty, "quota: no configured providers");
});

test("a healthy provider with no remainingPercent shows ? + n/a", () => {
  const status = renderStatusLine(
    [providerFixture({ windows: [windowFixture({ remainingPercent: null })] })],
    plainPalette(),
  );
  assert.match(status, /X \? n\/a/);
});

test("the headline window is the shortest one, not the most consumed", () => {
  const provider = providerFixture({
    windows: [
      windowFixture({ id: "weekly", label: "Weekly window", remainingPercent: 31 }),
      windowFixture({ id: "monthly", label: "Monthly window", remainingPercent: 65 }),
      windowFixture({ id: "5h", label: "5h window", remainingPercent: 97 }),
    ],
  });
  // A weekly window at 31% left is the most consumed, but the 5h is what will
  // stop you first, so the status ring must report the 5h.
  assert.equal(headlineWindow(provider)?.id, "5h");
  assert.match(renderStatusLine([provider], plainPalette()), /97%/);
});

test("the CLI's stamped choice wins, so every surface agrees", () => {
  const provider = providerFixture({
    primaryWindowId: "weekly",
    windows: [
      windowFixture({ id: "5h", label: "5h window", remainingPercent: 97 }),
      windowFixture({ id: "weekly", label: "Weekly window", remainingPercent: 31 }),
    ],
  });
  assert.equal(headlineWindow(provider)?.id, "weekly");
});

test("with several windows of the same rank the tightest one wins", () => {
  const provider = providerFixture({
    windows: [
      windowFixture({ id: "gemini-5h", label: "Gemini · 5h", remainingPercent: 96.7 }),
      windowFixture({ id: "claude-gpt-5h", label: "Claude/GPT · 5h", remainingPercent: 100 }),
      windowFixture({ id: "gemini-weekly", label: "Gemini · weekly", remainingPercent: 3 }),
    ],
  });
  assert.equal(headlineWindow(provider)?.id, "gemini-5h");
});

test("an unrecognized window only wins when nothing better exists", () => {
  const provider = providerFixture({
    windows: [windowFixture({ id: "credits", label: "Credits", remainingPercent: null })],
  });
  assert.equal(headlineWindow(provider)?.id, "credits");
});

test("the panel names the Claude store that was actually read", () => {
  const plainPaint = (key, text) => text;
  const base = {
    family: "claude", label: "Claude (Pi)", account: "fixture@example.com", plan: "pro",
    windows: [], error: null, ok: true, updatedAt: "2030-01-01T00:00:00.000Z", source: "/tmp/x", expiresInMin: 60,
  };

  const fromCli = renderProviderLines({ ...base, sourceKind: "claude-code" }, plainPaint).join("\n");
  assert.match(fromCli, /Claude Code CLI/);

  const fromCodexCli = renderProviderLines({ ...base, family: "codex", label: "Codex (Pi)", sourceKind: "codex-cli" }, plainPaint).join("\n");
  assert.match(fromCodexCli, /Codex CLI/);

  const fromStore = renderProviderLines({ ...base, sourceKind: "pi" }, plainPaint).join("\n");
  assert.equal(fromStore.includes("Claude Code CLI"), false, "Pi's own entry is the unremarkable default");
});

test("the box widget borders and content align to the exact same visible width", () => {
  const plainPaint = (key, text) => text;
  const lines = renderBoxWidget([
    providerFixture(),
    providerFixture({ family: "claude", label: "Claude (Pi)", notConfigured: true, ok: false, windows: [], error: "no claude credential" }),
  ], plainPaint, 0);
  const lengths = lines.map(visibleLength);
  assert.equal(lengths.length, 3, "unconfigured providers are omitted from the box when at least one provider is configured");
  assert.equal(lines.join("\n").includes("Claude"), false);
  for (let i = 1; i < lengths.length; i++) {
    assert.equal(lengths[i], lengths[0], `line ${i} width matches top border width`);
  }

  const weeklyBottleneck = renderBoxWidget([
    providerFixture({
      family: "codex",
      label: "Codex (Pi)",
      windows: [
        windowFixture({ id: "5h", label: "5h window", usedPercent: 12, remainingPercent: 88, resetsInSec: 3600 }),
        windowFixture({ id: "weekly", label: "Weekly window", usedPercent: 78, remainingPercent: 22, resetsInSec: 2 * 86400 + 5 * 3600 }),
      ],
    }),
  ], plainPaint, 0).join("\n");
  assert.match(weeklyBottleneck, /Codex:\s+◔\s+78%\s+7d\s+R:2d 5h/, "promotes 7d window with explicit 7d tag when weekly usage >= 60% and exceeds 5h");

  const hotPaceBox = renderBoxWidget([
    providerFixture({
      family: "codex",
      label: "Codex (Pi)",
      windows: [
        windowFixture({ id: "5h", label: "5h window", usedPercent: 55, remainingPercent: 45, resetsInSec: 4 * 3600 }),
      ],
    }),
  ], plainPaint, 0).join("\n");
  assert.match(hotPaceBox, /Codex:\s+◑\s+55%↑\s+R:4h 0m/, "appends ↑ burn-rate indicator when consumption runs >= 20% ahead of elapsed window time");
});

test("model defensive parsing: booleans, arrays, reset seconds, and phantom quota guards", () => {
  assert.equal(clampPercent(true), null);
  assert.equal(clampPercent(false), null);
  assert.equal(clampPercent([]), null);
  assert.equal(clampPercent([50]), null);
  assert.equal(clampPercent("85"), 85);

  const now = 1_800_000_000_000;
  const resetFromString = parseReset("1800", now);
  assert.equal(resetFromString.resetsInSec, 1800);
  assert.equal(resetFromString.resetsAt, new Date(now + 1800 * 1000).toISOString());

  const resetFromNum = parseReset(3600, now);
  assert.equal(resetFromNum.resetsInSec, 3600);

  const windowWithInvalidRemaining = buildWindow({ id: "test", label: "Test", remainingPercent: "not-a-number", now });
  assert.equal(windowWithInvalidRemaining.usedPercent, null);
  assert.equal(windowWithInvalidRemaining.remainingPercent, null);

  assert.equal(humanDuration(45.8), "46s");
});

test("renderPanel clips ANSI-colored lines by visible width without truncating healthy providers", async () => {
  const { ansiPalette } = await import("../src/render/theme.js");
  const ansiPaint = ansiPalette({ color: true });
  const lines = renderPanel(
    [
      providerFixture({
        windows: [
          windowFixture({
            id: "5h",
            label: "5h window",
            remainingPercent: 84,
            resetsInSec: 7200,
            note: "extra usage 4.50 USD",
          }),
        ],
      }),
    ],
    ansiPaint,
    { generatedAt: "2030-01-01T00:00:00.000Z", warnings: [] },
  );
  const plainLines = lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""));
  assert.match(plainLines.join("\n"), /84% left · reset in 2h 0m · extra usage 4\.50 USD/);
  for (let i = 1; i < lines.length; i++) {
    assert.equal(visibleLength(lines[i]), visibleLength(lines[0]), `line ${i} visible width matches top border`);
  }
});

test("an agy CLI antigravity result names the CLI it actually read", () => {
  const plainPaint = (key, text) => text;
  const rendered = renderProviderLines(
    providerFixture({
      family: "antigravity",
      label: "Antigravity (agy CLI)",
      account: "agy CLI",
      sourceKind: "agy-cli",
      windows: [windowFixture({ id: "gemini-5h", label: "Gemini · 5h" })],
    }),
    plainPaint,
  ).join("\n");
  assert.match(rendered, /Antigravity \(agy CLI\)/);
  assert.equal(rendered.includes("Antigravity (Pi)"), false, "there is no Pi entry to point the user at");
});

test("renderPanel applies ANSI warn color (\\u001b[33m) to error lines", async () => {
  const { ansiPalette } = await import("../src/render/theme.js");
  const ansiPaint = ansiPalette({ color: true });
  const lines = renderPanel(
    [
      providerFixture({
        ok: false,
        windows: [],
        error: "upstream request failed: HTTP 503 service temporarily unavailable for a long enough message to wrap cleanly",
      }),
    ],
    ansiPaint,
    { generatedAt: "2030-01-01T00:00:00.000Z", maxWidth: 64 },
  );
  const errorLines = lines.filter((line) => line.includes("upstream request failed") || line.includes("wrap cleanly"));
  assert.ok(errorLines.length >= 2, "expected wrapped error lines");
  for (const line of errorLines) {
    assert.equal(line.includes("\u001b[33m"), true, `expected ANSI warn escape in error line: ${JSON.stringify(line)}`);
  }
});

test("buildWindow falls back to resetsInSec when resetsAt is unparseable (L-L2)", () => {
  const now = 1_800_000_000_000;
  for (const invalidResetsAt of ["", "not-a-timestamp", -10]) {
    const win = buildWindow({
      id: "5h",
      label: "5h window",
      usedPercent: 10,
      resetsAt: invalidResetsAt,
      resetsInSec: 1800,
      now,
    });
    assert.equal(win.resetsInSec, 1800, `resetsAt=${JSON.stringify(invalidResetsAt)} must fall back to resetsInSec`);
    assert.equal(win.resetsAt, new Date(now + 1800 * 1000).toISOString());
  }
});

test("renderBoxWidget omits Agy C/G when absent, renders all accounts per family, and scopes empty fallback (L-H10, L-M10)", () => {
  const plainPaint = (_key, text) => text;

  // 1. Antigravity with only Gemini bucket must NOT fabricate Agy C/G from Gemini.
  const geminiOnly = renderBoxWidget(
    [
      providerFixture({
        family: "antigravity",
        label: "Antigravity (Pi)",
        windows: [windowFixture({ id: "gemini-5h", label: "Gemini · 5h", usedPercent: 30, remainingPercent: 70 })],
      }),
    ],
    plainPaint,
    0,
  ).join("\n");
  assert.match(geminiOnly, /Agy:\s+◕\s+30%/);
  assert.equal(geminiOnly.includes("Agy C/G:"), false, "Agy C/G must not fabricate Gemini quota");

  // 2. Antigravity with both buckets renders both with distinct values.
  const bothBuckets = renderBoxWidget(
    [
      providerFixture({
        family: "antigravity",
        label: "Antigravity (Pi)",
        windows: [
          windowFixture({ id: "gemini-5h", label: "Gemini · 5h", usedPercent: 10, remainingPercent: 90 }),
          windowFixture({ id: "claude-gpt-5h", label: "Claude/GPT · 5h", usedPercent: 45, remainingPercent: 55 }),
        ],
      }),
    ],
    plainPaint,
    0,
  ).join("\n");
  assert.match(bothBuckets, /Agy:\s+●\s+10%/);
  assert.match(bothBuckets, /Agy C\/G:\s+◑\s+45%/);

  // 3. Multi-account family renders every account, not just the first.
  const multiAccount = renderBoxWidget(
    [
      providerFixture({
        family: "codex",
        account: "acct-1",
        windows: [windowFixture({ id: "5h", usedPercent: 15, remainingPercent: 85 })],
      }),
      providerFixture({
        family: "codex",
        account: "acct-2",
        windows: [windowFixture({ id: "5h", usedPercent: 70, remainingPercent: 30 })],
      }),
    ],
    plainPaint,
    0,
  );
  const codexRows = multiAccount.filter((line) => line.includes("Codex:"));
  assert.equal(codexRows.length, 2, "both Codex accounts must be rendered");
  assert.match(codexRows[0], /15%/);
  assert.match(codexRows[1], /70%/);

  // 4. Empty-configured fallback only renders the requested family, not unrequested families.
  const unconfiguredSubset = renderBoxWidget(
    [
      providerFixture({
        family: "codex",
        ok: false,
        notConfigured: true,
        windows: [],
        error: "no codex credential in the Pi store",
      }),
    ],
    plainPaint,
    0,
  ).join("\n");
  assert.match(unconfiguredSubset, /Codex:/);
  assert.equal(unconfiguredSubset.includes("Claude:"), false);
  assert.equal(unconfiguredSubset.includes("OP-Go:"), false);
  assert.equal(unconfiguredSubset.includes("Agy:"), false);
});

test("renderBoxWidget and renderCompact paint non-OK statuses by errorKind severity (L-L2)", () => {
  /** @type {Array<{ key: string, text: string }>} */
  const boxCalls = [];
  const spyBoxPaint = (key, text) => {
    boxCalls.push({ key, text });
    return text;
  };
  const providers = [
    providerFixture({ family: "claude", label: "Claude (Pi)", ok: false, windows: [], error: "HTTP 429 rate limited" }),
    providerFixture({ family: "codex", label: "Codex (Pi)", ok: false, windows: [], error: "HTTP 401 unauthorized" }),
  ];
  const boxText = renderBoxWidget(providers, spyBoxPaint, 0).join("\n");
  assert.match(boxText, /Claude:\s+… rate-limited upstream/);
  assert.match(boxText, /Codex:\s+! credential rejected/);
  assert.ok(boxCalls.some((c) => c.key === "warn" && c.text.includes("rate-limited upstream")));
  assert.ok(boxCalls.some((c) => c.key === "danger" && c.text.includes("credential rejected")));

  /** @type {Array<{ key: string, text: string }>} */
  const compactCalls = [];
  const spyCompactPaint = (key, text) => {
    compactCalls.push({ key, text });
    return text;
  };
  const compactText = renderCompact(providers, spyCompactPaint).join("\n");
  assert.match(compactText, /Claude \(Pi\)\s+… HTTP 429 rate limited/);
  assert.match(compactText, /Codex \(Pi\)\s+! HTTP 401 unauthorized/);
  assert.ok(compactCalls.some((c) => c.key === "warn" && c.text.includes("HTTP 429")));
  assert.ok(compactCalls.some((c) => c.key === "danger" && c.text.includes("HTTP 401")));
});

test("renderPanel avoids redundant second-pass provider rendering and wraps errors at contentWidth - 4 (P-M7, L-M10)", () => {
  let providerBoldPaints = 0;
  const spyPaint = (key, text) => {
    if (key === "bold" && text === "Codex (Pi)") providerBoldPaints += 1;
    return text;
  };
  const lines = renderPanel([providerFixture()], spyPaint, { generatedAt: "2030-01-01T00:00:00.000Z" });
  assert.equal(providerBoldPaints, 1, "each provider must only be rendered once, reusing firstPass");
  const widths = new Set(lines.map(visibleLength));
  assert.equal(widths.size, 1);

  // Error line of exact length contentWidth - 4 fits on one line without spurious wrap.
  const exactErr = "x".repeat(56);
  const errLines = renderProviderLines(
    providerFixture({ ok: false, windows: [], error: exactErr }),
    (_key, text) => text,
    60,
  );
  assert.equal(errLines.length, 2, "56-char error fits in contentWidth=60 (60 - 4) without wrapping");
  assert.equal(visibleLength(errLines[1]), 60);
});

test("renderBoxWidget disambiguates Agy Pi label when both agy-cli and pi Antigravity sources are present", () => {
  const plainPaint = (_key, text) => text;
  const box = renderBoxWidget(
    [
      providerFixture({
        family: "antigravity",
        label: "Antigravity (agy CLI)",
        sourceKind: "agy-cli",
        windows: [
          windowFixture({ id: "gemini-5h", label: "Gemini · 5h", usedPercent: 18, remainingPercent: 82 }),
          windowFixture({ id: "claude-gpt-5h", label: "Claude/GPT · 5h", usedPercent: 0, remainingPercent: 100 }),
        ],
      }),
      providerFixture({
        family: "antigravity",
        label: "Antigravity (Pi)",
        sourceKind: "pi",
        windows: [windowFixture({ id: "5h", label: "5h", usedPercent: 0, remainingPercent: 100 })],
      }),
    ],
    plainPaint,
    0,
  ).join("\n");
  assert.match(box, /│ Agy:\s+.*18%/);
  assert.match(box, /│ Agy C\/G:\s+.*0%/);
  assert.match(box, /│ Agy Pi:\s+.*0%/);
});

test("computeWindowPace and inferWindowSeconds cover deficit, reserve, on-pace, exhaustion, noise guard, and clock skew", () => {
  assert.equal(inferWindowSeconds({ id: "5h", label: "5h window", windowSeconds: null }), 18_000);
  assert.equal(inferWindowSeconds({ id: "weekly", label: "Weekly window", windowSeconds: null }), 604_800);
  assert.equal(inferWindowSeconds({ id: "monthly", label: "Monthly window", windowSeconds: null }), 2_592_000);
  assert.equal(inferWindowSeconds({ id: "daily", label: "Daily window", windowSeconds: null }), 86_400);
  assert.equal(inferWindowSeconds({ id: "custom", label: "Custom", windowSeconds: 3600 }), 3600);
  assert.equal(inferWindowSeconds({ id: "credits", label: "Credits", windowSeconds: null }), null);

  // Deficit: 1h elapsed out of 5h (20%), 55% used (+35% ahead) -> runs out in ~2945s (~49m)
  const hot = buildWindow({
    id: "5h",
    label: "5h window",
    usedPercent: 55,
    resetsInSec: 4 * 3600,
    windowSeconds: 5 * 3600,
    now: 1_800_000_000_000,
  });
  assert.deepEqual(hot.pace, {
    elapsedPercent: 20,
    deltaPercent: 35,
    status: "deficit",
    runsOutInSec: 2945,
    lastsUntilReset: false,
  });
  assert.equal(isHotPace(hot, hot.usedPercent), true);

  // Reserve: 4h elapsed (80%), 20% used (-60%) -> lasts until reset
  const slow = computeWindowPace({ id: "5h", label: "5h", usedPercent: 20, resetsInSec: 3600, windowSeconds: 18_000 });
  assert.deepEqual(slow, {
    elapsedPercent: 80,
    deltaPercent: -60,
    status: "reserve",
    runsOutInSec: null,
    lastsUntilReset: true,
  });

  // On-pace: 50% elapsed, 52% used (+2%) -> on-pace
  const steady = computeWindowPace({ id: "5h", label: "5h", usedPercent: 52, resetsInSec: 9000, windowSeconds: 18_000 });
  assert.equal(steady?.status, "on-pace");
  assert.equal(steady?.deltaPercent, 2);

  // Exhausted (100% used)
  const exhausted = computeWindowPace({ id: "5h", label: "5h", usedPercent: 100, resetsInSec: 3600, windowSeconds: 18_000 });
  assert.equal(exhausted?.lastsUntilReset, false);
  assert.equal(exhausted?.runsOutInSec, 0);

  // Early-window noise guards: elapsedPercent < 5 or usedPercent < 5 suppress runsOutInSec
  const earlyTime = computeWindowPace({ id: "5h", label: "5h", usedPercent: 12, resetsInSec: 17_600, windowSeconds: 18_000 });
  assert.equal(earlyTime?.lastsUntilReset, true);
  assert.equal(earlyTime?.runsOutInSec, null);

  const lowUsage = computeWindowPace({ id: "5h", label: "5h", usedPercent: 4, resetsInSec: 9000, windowSeconds: 18_000 });
  assert.equal(lowUsage?.lastsUntilReset, true);
  assert.equal(lowUsage?.runsOutInSec, null);

  // Small clock skew (<= 60s) tolerated; large skew (> 60s) or missing data returns null
  const slightSkew = computeWindowPace({ id: "5h", label: "5h", usedPercent: 10, resetsInSec: 18_045, windowSeconds: 18_000 });
  assert.ok(slightSkew !== null);
  assert.equal(slightSkew.elapsedPercent, 0);
  assert.equal(computeWindowPace({ id: "5h", label: "5h", usedPercent: 10, resetsInSec: 18_061, windowSeconds: 18_000 }), null);
  assert.equal(computeWindowPace({ id: "5h", label: "5h", usedPercent: null, resetsInSec: 3600, windowSeconds: 18_000 }), null);
  assert.equal(computeWindowPace({ id: "credits", label: "Credits", usedPercent: 50, resetsInSec: 3600, windowSeconds: null }), null);
});

test("panel renders pace ETA cue, sticky-cache stale badge, and degraded providerIncident while preserving uniform width", () => {
  const plainPaint = (_key, text) => text;
  const hotWin = buildWindow({
    id: "5h",
    label: "5h window",
    usedPercent: 55,
    resetsInSec: 4 * 3600,
    windowSeconds: 5 * 3600,
    now: 1_800_000_000_000,
  });
  const stickyProvider = providerFixture({
    provenance: "sticky-cache",
    staleAgeSec: 720,
    windows: [hotWin],
  });
  const incidentProvider = providerFixture({
    family: "claude",
    label: "Claude (Pi)",
    ok: false,
    windows: [],
    error: "Claude usage request failed: HTTP 503",
    providerIncident: { indicator: "major", description: "Elevated errors on Claude API" },
  });

  const stickyLines = renderProviderLines(stickyProvider, plainPaint, 100).join("\n");
  assert.match(stickyLines, /stale 12m/);
  assert.match(stickyLines, /runs out in 49m/);

  const incidentLines = renderProviderLines(incidentProvider, plainPaint, 100).join("\n");
  assert.match(incidentLines, /status \(major\): Elevated errors on Claude API/);

  const panel = renderPanel([stickyProvider, incidentProvider], plainPaint, {
    generatedAt: "2030-01-01T00:00:00.000Z",
    maxWidth: 80,
  });
  const widths = new Set(panel.map(visibleLength));
  assert.equal(widths.size, 1, "panel must maintain uniform width with pace ETA, stale badge, and incident details");
});

test("sanitizeQuotaResultForExport preserves provenance, staleAgeSec, spend, extraUsage, and redacts providerIncident", () => {
  const result = providerFixture({
    account: "alice@example.com",
    provenance: "sticky-cache",
    staleAgeSec: 180,
    spend: { amount: 12.5, cap: 50, currency: "USD" },
    extraUsage: { used: 12.5, limit: 50, currency: "USD", utilization: 25 },
    providerIncident: { indicator: "minor", description: "Contact ops@example.com for token sk-ant-oat01-secret123" },
  });
  const sanitized = sanitizeQuotaResultForExport(result);
  assert.equal(sanitized.account, "<email>");
  assert.equal(sanitized.provenance, "sticky-cache");
  assert.equal(sanitized.staleAgeSec, 180);
  assert.deepEqual(sanitized.spend, { amount: 12.5, cap: 50, currency: "USD" });
  assert.deepEqual(sanitized.extraUsage, { used: 12.5, limit: 50, currency: "USD", utilization: 25 });
  assert.equal(sanitized.providerIncident?.description.includes("ops@example.com"), false);
  assert.equal(sanitized.providerIncident?.description.includes("secret123"), false);
});

test("selectPrimaryWindow and renderBoxWidget keep primary 5h/weekly selection unaffected by auxiliary windows", () => {
  const plainPaint = (_key, text) => text;
  const windows = [
    windowFixture({ id: "5h", label: "5h window", usedPercent: 15, remainingPercent: 85, windowSeconds: 18_000 }),
    windowFixture({ id: "weekly", label: "Weekly window", usedPercent: 20, remainingPercent: 80, windowSeconds: 604_800 }),
    windowFixture({ id: "code-review", label: "Code review", usedPercent: 90, remainingPercent: 10, windowSeconds: 18_000 }),
    windowFixture({ id: "extra-spark-5h", label: "Spark · 5h", usedPercent: 95, remainingPercent: 5, windowSeconds: 18_000 }),
  ];
  assert.equal(selectPrimaryWindow(windows)?.id, "5h");

  const weeklyOnly = [
    windowFixture({ id: "weekly", label: "Weekly window", usedPercent: 20, remainingPercent: 80, windowSeconds: 604_800 }),
    windowFixture({ id: "weekly-opus", label: "Opus · weekly", usedPercent: 95, remainingPercent: 5, windowSeconds: 604_800 }),
    windowFixture({ id: "extra-spark-5h", label: "Spark · 5h", usedPercent: 90, remainingPercent: 10, windowSeconds: 18_000 }),
  ];
  assert.equal(selectPrimaryWindow(weeklyOnly)?.id, "weekly");
  const box = renderBoxWidget([providerFixture({ family: "claude", windows: weeklyOnly })], plainPaint, 0).join("\n");
  assert.match(box, /Claude:\s+.*20%\s+7d/);
});

test("JD3-001: renderProviderLines and renderPanel render providerIncident on restored ok sticky-cache providers", () => {
  const plainPaint = (_key, text) => text;
  const stickyWithIncident = providerFixture({
    family: "claude",
    label: "Claude (Pi)",
    ok: true,
    provenance: "sticky-cache",
    staleAgeSec: 600,
    providerIncident: { indicator: "major", description: "Elevated errors on Claude API" },
    windows: [windowFixture({ id: "5h", label: "5h window", usedPercent: 40, remainingPercent: 60, resetsInSec: 3600 })],
  });

  const lines = renderProviderLines(stickyWithIncident, plainPaint, 100).join("\n");
  assert.match(lines, /stale 10m/);
  assert.match(lines, /status \(major\): Elevated errors on Claude API/);
  assert.match(lines, /60% left/);

  const panel = renderPanel([stickyWithIncident], plainPaint, {
    generatedAt: "2030-01-01T00:00:00.000Z",
    maxWidth: 76,
  });
  const widths = new Set(panel.map(visibleLength));
  assert.equal(widths.size, 1, "panel must maintain uniform width with incident on sticky-cache provider");
  assert.equal(panel.some((line) => line.includes("Elevated errors on Claude API")), true);
});

test("JD3-I01: sanitizeQuotaResultForExport redacts label, plan, and currency; Codex additional_rate_limits redacts names", async () => {
  const secretEmail = "ops.leak@example.com";
  const secretToken = "sk-proj-CODEXSECRET98765";
  const dirty = providerFixture({
    account: secretEmail,
    plan: `team ${secretEmail} ${secretToken}`,
    spend: { amount: 12.5, cap: 50, currency: `USD ${secretEmail} ${secretToken}` },
    extraUsage: { used: 12.5, limit: 50, currency: `EUR ${secretEmail} ${secretToken}`, utilization: 25 },
    windows: [
      windowFixture({
        id: "extra-1",
        label: `Pool ${secretEmail} ${secretToken}`,
        note: `note ${secretEmail}`,
      }),
    ],
  });

  const sanitized = sanitizeQuotaResultForExport(dirty);
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes(secretEmail), false, "export must redact emails in label/plan/currency");
  assert.equal(serialized.includes("CODEXSECRET98765"), false, "export must redact tokens in label/plan/currency");
  assert.match(sanitized.plan ?? "", /<email>/);
  assert.match(sanitized.windows[0].label, /<email>/);
  assert.match(sanitized.spend?.currency ?? "", /<email>/);
  assert.match(sanitized.extraUsage?.currency ?? "", /<email>/);

  const codexResult = await fetchCodexQuota(
    {
      provider: "openai-codex",
      family: "codex",
      label: "Codex (Pi)",
      access: "fake-access-token",
      accountId: "acct_12345678",
      source: "/tmp/auth.json",
      sourceKind: "pi",
      planType: "plus",
    },
    {
      now: 1_800_000_000_000,
      fetchFn: async () =>
        jsonResponse({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_after_seconds: 3600 },
          },
          additional_rate_limits: [
            {
              limit_name: `Spark ${secretEmail} ${secretToken}`,
              rate_limit: {
                primary_window: { used_percent: 30, limit_window_seconds: 18_000, reset_after_seconds: 3600 },
              },
            },
          ],
        }),
    },
  );
  assert.equal(codexResult.ok, true);
  const extraWin = codexResult.windows.find((w) => w.id.startsWith("extra-"));
  assert.ok(extraWin);
  assert.equal(extraWin.label.includes(secretEmail), false, "Codex additional_rate_limits label must redact emails");
  assert.equal(extraWin.label.includes("CODEXSECRET98765"), false, "Codex additional_rate_limits label must redact tokens");
  assert.equal(extraWin.id.includes("ops"), false, "Codex additional_rate_limits id must not leak email username");
});

test("work-days pacing counts Mon-Fri UTC seconds for weekly windows and preserves calendar mode otherwise", () => {
  // Monday 2026-10-05T00:00:00Z -> Monday 2026-10-12T00:00:00Z (7 full days = 5 working days)
  const monStart = Date.parse("2026-10-05T00:00:00.000Z");
  const nextMon = Date.parse("2026-10-12T00:00:00.000Z");
  const wedNoon = Date.parse("2026-10-07T12:00:00.000Z");
  const tueNoon = Date.parse("2026-10-06T12:00:00.000Z");
  const satNoon = Date.parse("2026-10-10T12:00:00.000Z");

  assert.equal(workingSecondsBetween(monStart, nextMon), 5 * 86_400);
  assert.equal(workingSecondsBetween(Date.parse("2026-10-10T06:00:00.000Z"), Date.parse("2026-10-11T18:00:00.000Z")), 0);
  assert.equal(
    workingSecondsBetween(Date.parse("2026-10-09T12:00:00.000Z"), Date.parse("2026-10-12T12:00:00.000Z")),
    86_400,
  );

  const weeklyWin = {
    id: "weekly",
    label: "Weekly window",
    usedPercent: 50,
    remainingPercent: 50,
    resetsAt: new Date(nextMon).toISOString(),
    resetsInSec: Math.round((nextMon - wedNoon) / 1000),
    windowSeconds: 7 * 86_400,
    note: null,
  };

  // Calendar mode (default): 2.5 / 7 = 35.7% elapsed -> +14.3% deficit, no mode field
  const calPace = computeWindowPace(weeklyWin, wedNoon, { env: {} });
  assert.equal(calPace?.elapsedPercent, 35.7);
  assert.equal(calPace?.status, "deficit");
  assert.equal("mode" in (calPace ?? {}), false);

  // Workdays mode: 2.5 / 5 = 50.0% elapsed -> 0% delta, on-pace, mode: "workdays"
  const workPace = computeWindowPace(weeklyWin, wedNoon, { workdays: true });
  assert.deepEqual(workPace, {
    elapsedPercent: 50,
    deltaPercent: 0,
    status: "on-pace",
    runsOutInSec: null,
    lastsUntilReset: true,
    mode: "workdays",
  });

  // Env flag activates workdays mode
  const envPace = computeWindowPace(weeklyWin, wedNoon, { env: { PI_QUOTA_PACE_WORKDAYS: "1" } });
  assert.equal(envPace?.mode, "workdays");
  assert.equal(envPace?.elapsedPercent, 50);

  // Workdays deficit projects runsOutInSec onto remaining working seconds
  const hotWeekly = { ...weeklyWin, usedPercent: 60, remainingPercent: 40, resetsInSec: Math.round((nextMon - tueNoon) / 1000) };
  const hotWorkPace = computeWindowPace(hotWeekly, tueNoon, { workdays: true });
  assert.equal(hotWorkPace?.elapsedPercent, 30);
  assert.equal(hotWorkPace?.deltaPercent, 30);
  assert.equal(hotWorkPace?.status, "deficit");
  assert.equal(hotWorkPace?.lastsUntilReset, false);
  assert.equal(hotWorkPace?.runsOutInSec, 86_400);
  assert.equal(hotWorkPace?.mode, "workdays");

  // Weekend after 5 full workdays -> 100% elapsed, lasts until reset
  const weekendWin = { ...weeklyWin, usedPercent: 80, remainingPercent: 20, resetsInSec: Math.round((nextMon - satNoon) / 1000) };
  const weekendPace = computeWindowPace(weekendWin, satNoon, { workdays: true });
  assert.equal(weekendPace?.elapsedPercent, 100);
  assert.equal(weekendPace?.lastsUntilReset, true);
  assert.equal(weekendPace?.runsOutInSec, null);

  // 5h intraday windows ignore workdays mode and preserve exact calendar shape
  const fiveHour = computeWindowPace(
    { id: "5h", label: "5h window", usedPercent: 50, resetsInSec: 9000, windowSeconds: 18_000 },
    wedNoon,
    { workdays: true },
  );
  assert.equal("mode" in (fiveHour ?? {}), false);
});

test("sanitizeQuotaResultForExport sanitizes resetCredits, sparkline, recentBurnPctPerHour, and history", () => {
  const dirty = providerFixture({
    resetCredits: /** @type {any} */ ({
      available: 2.9,
      nextExpiresAt: "2030-01-10T00:00:00Z",
      expirations: ["2030-01-10T00:00:00Z", "alice@example.com sk-secret"],
      secretEmail: "leak@example.com",
    }),
    windows: [
      windowFixture({
        sparkline: "▁▂▄▆",
        recentBurnPctPerHour: 12.34,
        history: /** @type {any} */ ([
          { ts: 1_800_000_000_000, used: 10.25, extra: "leak@example.com" },
          { ts: "bad", used: 20 },
        ]),
      }),
      windowFixture({
        id: "weekly",
        sparkline: "leak@example.com",
        recentBurnPctPerHour: -5,
      }),
    ],
  });

  const clean = sanitizeQuotaResultForExport(dirty);
  assert.deepEqual(clean.resetCredits, {
    available: 2,
    nextExpiresAt: "2030-01-10T00:00:00.000Z",
    expirations: ["2030-01-10T00:00:00.000Z"],
  });
  assert.equal(clean.windows[0].sparkline, "▁▂▄▆");
  assert.equal(clean.windows[0].recentBurnPctPerHour, 12.3);
  assert.deepEqual(clean.windows[0].history, [{ ts: 1_800_000_000_000, used: 10.3 }]);
  assert.equal(clean.windows[1].sparkline, null);
  assert.equal(clean.windows[1].recentBurnPctPerHour, null);
  const serialized = JSON.stringify(clean);
  assert.equal(serialized.includes("leak@example.com"), false);
  assert.equal(serialized.includes("sk-secret"), false);
});

test("renderProviderLines and renderPanel display sparklines and reset credits while keeping uniform box width", () => {
  const plainPaint = (_key, text) => text;
  const singleCredit = providerFixture({
    resetCredits: { available: 1, nextExpiresAt: "2030-01-10T00:00:00.000Z", expirations: ["2030-01-10T00:00:00.000Z"] },
    windows: [windowFixture({ sparkline: "▁▂▃▄▅▆" })],
  });
  const multiCredits = providerFixture({
    resetCredits: { available: 3, nextExpiresAt: null, expirations: [] },
    windows: [windowFixture({ sparkline: "▄▅▆▇" })],
  });

  const singleLines = renderProviderLines(singleCredit, plainPaint, 100).join("\n");
  assert.match(singleLines, /1 reset credit(?!s)/);
  assert.match(singleLines, /▁▂▃▄▅▆/);

  const multiLines = renderProviderLines(multiCredits, plainPaint, 100).join("\n");
  assert.match(multiLines, /3 reset credits/);
  assert.match(multiLines, /▄▅▆▇/);

  const panel = renderPanel([singleCredit, multiCredits], plainPaint, {
    generatedAt: "2030-01-01T00:00:00.000Z",
    maxWidth: 72,
  });
  const widths = new Set(panel.map(visibleLength));
  assert.equal(widths.size, 1, "panel must maintain uniform box width with sparkline and reset credits");
});

test("visibleLength and renderPanel iterate code points without splitting surrogate pairs", () => {
  const emoji = "🔥";
  assert.equal(emoji.length, 2, "UTF-16 surrogate pair length is 2");
  assert.equal(visibleLength(emoji), 1, "visibleLength must count supplementary code point as 1");
  assert.equal(visibleLength(`\u001b[32m${emoji}abc\u001b[0m`), 4);

  const lines = renderProviderLines(
    providerFixture({
      account: `${emoji.repeat(30)}`,
      windows: [windowFixture({ note: `${emoji.repeat(40)}` })],
    }),
    (key, text) => `\u001b[32m${text}\u001b[0m`,
    54,
  );
  for (const line of lines) {
    assert.equal(/[\uD800-\uDFFF]/.test(line.replace(/\uD83D\uDD25/g, "")), false, "clip must never emit lone surrogate code units");
  }
});

test("L4-10 & L4-11: renderWindow/renderCompact guard non-finite resetsInSec and renderBoxWidget clamps narrow terminals", () => {
  const plainPaint = (_key, text) => text;
  const providerWithUndefinedReset = providerFixture({
    family: "claude",
    label: "Claude (Pi)",
    windows: [
      {
        id: "5h",
        label: "5h window",
        usedPercent: 20,
        remainingPercent: 80,
        resetsAt: null,
        resetsInSec: undefined,
        note: null,
      },
    ],
  });
  const providerWithNaNReset = providerFixture({
    family: "codex",
    label: "Codex (Pi)",
    windows: [
      {
        id: "5h",
        label: "5h window",
        usedPercent: 30,
        remainingPercent: 70,
        resetsAt: null,
        resetsInSec: Number.NaN,
        note: null,
      },
    ],
  });

  const detailText = [
    ...renderProviderLines(providerWithUndefinedReset, plainPaint, 80),
    ...renderProviderLines(providerWithNaNReset, plainPaint, 80),
  ].join("\n");
  assert.equal(detailText.includes("unknown"), false, `renderWindow must omit non-finite resetsInSec: ${detailText}`);

  const compactText = renderCompact([providerWithUndefinedReset, providerWithNaNReset], plainPaint).join("\n");
  assert.equal(compactText.includes("unknown"), false, `renderCompact must omit non-finite resetsInSec: ${compactText}`);

  for (const width of [22, 10, 6, 4]) {
    const narrowBox = renderBoxWidget([providerFixture({ family: "claude", label: "Claude (Pi)" })], plainPaint, width);
    assert.ok(narrowBox.length >= 3);
    for (const row of narrowBox) {
      assert.ok(
        visibleLength(row) <= width,
        `narrow box row exceeded totalWidth=${width} (got ${visibleLength(row)}): ${JSON.stringify(row)}`,
      );
    }
  }
});

test("JD5-I01: renderBoxWidget falls back to monthly-<slug> when multi-org GitHub Actions org 0 fails", () => {
  const plainPaint = (_key, text) => text;
  const ghaFallback = providerFixture({
    family: "github-actions",
    label: "GitHub Actions",
    windows: [
      windowFixture({
        id: "monthly-org-b",
        label: "org-b · Monthly",
        usedPercent: 35,
        remainingPercent: 65,
      }),
    ],
  });
  const box = renderBoxWidget([ghaFallback], plainPaint).join("\n");
  assert.match(box, /GH Actions:.*35%/);
  assert.equal(box.includes("? n/a"), false);
});


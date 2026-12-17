import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  NATIVE_BY_FAMILY,
  inspectNativeRecords,
  nativeFamilies,
  preSkippedFamilies,
  runOmarchyCommand,
  skippedFamilies,
} from "../src/cli/commands/omarchy.js";
import { collectQuota } from "../src/engine.js";
import { publishRecords, resolveOmarchyDir, syncOmarchyAssets } from "../src/omarchy/publish.js";
import { buildRecord, buildRecords, describeError } from "../src/omarchy/record.js";
import { fetchQuota as fetchOpenRouterQuota } from "../src/providers/openrouter.js";
import { jsonResponse, routedFetch } from "./helpers.mjs";

const NOW = Date.parse("2026-10-04T05:00:00.000Z");

/** @returns {any} */
function provider(overrides = {}) {
  return {
    family: "claude",
    label: "Claude (Pi)",
    account: "someone@example.com",
    plan: "pro",
    windows: [
      { id: "5h", label: "5h window", usedPercent: 25, remainingPercent: 75, resetsAt: "2026-10-04T10:00:00.000Z" },
      { id: "weekly", label: "Weekly window", usedPercent: 40.5, remainingPercent: 59.5, resetsAt: null },
    ],
    error: null,
    ok: true,
    source: "/home/u/.claude/.credentials.json",
    updatedAt: "2026-10-04T05:00:00.000Z",
    ...overrides,
  };
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), "pi-quota-omarchy-"));
}

test("a healthy provider maps to a ready record with fractional used percent", () => {
  const built = buildRecord(provider(), { now: NOW });
  assert.equal(built.id, "pi-claude");
  assert.deepEqual(built.record, {
    schemaVersion: 1,
    id: "pi-claude",
    name: "Claude",
    ready: true,
    tierLabel: "pro",
    limits: [
      { label: "5h window", title: "Session", percent: 0.25, resetsAt: "2026-10-04T10:00:00.000Z" },
      { label: "Weekly window", title: "Weekly", percent: 0.405, resetsAt: "" },
    ],
    limitsStale: false,
    limitsFetchedAt: NOW,
    usageStatusText: "",
    authHelpText: "",
    hasLocalStats: false,
    hasPromptStats: false,
    updatedAt: "2026-10-04T05:00:00.000Z",
  });
});

test("windows without a percentage are dropped instead of reading as 0% used", () => {
  const built = buildRecord(
    provider({ windows: [{ id: "5h", label: "5h window", usedPercent: null }, { id: "x", label: "Gemini · 5h", usedPercent: 10 }] }),
    { now: NOW },
  );
  assert.equal(built.record.limits.length, 1);
  assert.equal(built.record.limits[0].title, "Gemini · 5h");
});

test("a provider that is not configured produces no record", () => {
  const built = buildRecord(
    provider({ ok: false, windows: [], error: "no opencode-go credential in the Pi store" }),
    { now: NOW },
  );
  assert.equal(built, null);
});

test("an expired or rejected sign-in surfaces a status and a help text", () => {
  const expired = buildRecord(provider({ ok: false, windows: [], error: "Claude Code token expired or rejected; run `claude` once" }), { now: NOW });
  assert.equal(expired.record.ready, false);
  assert.equal(expired.record.usageStatusText, "Sign-in expired");
  assert.match(expired.record.authHelpText, /claude/);

  const rejected = buildRecord(provider({ family: "codex", ok: false, windows: [], error: "HTTP 401 unauthorized" }), { now: NOW });
  assert.equal(rejected.record.usageStatusText, "Credential rejected");
  assert.match(rejected.record.authHelpText, /openai-codex/);
});

test("an error record keeps a placeholder limit the panel never draws", () => {
  const { record } = buildRecord(provider({ ok: false, windows: [], error: "HTTP 503" }), { now: NOW });
  assert.equal(record.limits.length, 1);
  assert.ok(record.limits[0].percent < 0, "the panel filters percent < 0, so nothing is drawn");
});

test("transient and throttled failures degrade into readable states", () => {
  const transient = buildRecord(provider({ ok: false, windows: [], error: "fetch failed: ECONNRESET" }), { now: NOW });
  assert.equal(transient.record.usageStatusText, "Temporarily unavailable");
  const throttled = buildRecord(provider({ ok: false, windows: [], error: "backing off after a throttle: next attempt in 30s" }), { now: NOW });
  assert.equal(throttled.record.usageStatusText, "Rate limited");
});

test("an unknown error is shown redacted and truncated", () => {
  const { record } = buildRecord(provider({ ok: false, windows: [], error: `weird failure for a@b.io ${"x".repeat(500)}` }), { now: NOW });
  assert.equal(record.usageStatusText, "Quota unavailable");
  assert.ok(record.authHelpText.length <= 200);
  assert.ok(!record.authHelpText.includes("a@b.io"));
});

test("buildRecords keeps one record per family and never throws on garbage", () => {
  const report = {
    providers: [provider(), provider({ label: "second claude" }), null, { family: 42 }, provider({ family: "codex", label: "Codex (Pi)" })],
  };
  const records = buildRecords(/** @type {any} */ (report), { now: NOW });
  assert.deepEqual(records.map((r) => r.id), ["pi-claude", "pi-codex"]);
  assert.deepEqual(buildRecords(/** @type {any} */ (null)), []);
});

test("records never carry tokens, accounts or e-mail addresses", () => {
  const secret = "sk-abcdefSECRETSECRET";
  const records = buildRecords(
    /** @type {any} */ ({
      providers: [
        provider({ plan: "pro", account: "someone@example.com", accessToken: secret }),
        provider({ family: "codex", label: "Codex (Pi)", ok: false, windows: [], error: `Bearer ${secret} rejected for someone@example.com` }),
      ],
    }),
    { now: NOW },
  );
  const text = JSON.stringify(records);
  assert.ok(!text.includes("someone@example.com"));
  assert.ok(!text.includes("SECRETSECRET"));
  assert.ok(!text.includes("account"));
  assert.ok(!text.includes("/home/u"), "credential source paths stay out of the record");
});

test("publishRecords writes valid JSON atomically and leaves no temp files", () => {
  const dir = join(tempDir(), "usage");
  try {
    const records = buildRecords(/** @type {any} */ ({ providers: [provider()] }), { now: NOW });
    const result = publishRecords(records, { dir });
    assert.deepEqual(result.written, [join(dir, "pi-claude.json")]);
    assert.equal(JSON.parse(readFileSync(join(dir, "pi-claude.json"), "utf-8")).id, "pi-claude");
    assert.deepEqual(readdirSync(dir), ["pi-claude.json"]);

    // A second run built with a later updatedAt (+1h) and new limitsFetchedAt does not rewrite the file on disk (JD3-I02).
    const unchangedContentBefore = readFileSync(join(dir, "pi-claude.json"), "utf-8");
    const laterRecords = buildRecords(
      /** @type {any} */ ({ providers: [provider({ updatedAt: "2026-10-04T06:00:00.000Z" })] }),
      { now: NOW + 3_600_000 },
    );
    publishRecords(laterRecords, { dir });
    assert.equal(readFileSync(join(dir, "pi-claude.json"), "utf-8"), unchangedContentBefore);

    // A run with a changed tierLabel replaces the file in place.
    publishRecords(buildRecords(/** @type {any} */ ({ providers: [provider({ plan: "max" })] }), { now: NOW }), { dir });
    assert.equal(JSON.parse(readFileSync(join(dir, "pi-claude.json"), "utf-8")).tierLabel, "max");
    assert.deepEqual(readdirSync(dir), ["pi-claude.json"]);
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
});

test("stale pi-*.json records are removed and foreign records are untouched", () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "pi-antigravity.json"), "{}");
    writeFileSync(join(dir, "claude.json"), '{"id":"claude"}');
    writeFileSync(join(dir, "notes.txt"), "keep");
    const records = buildRecords(/** @type {any} */ ({ providers: [provider()] }), { now: NOW });
    const result = publishRecords(records, { dir });
    assert.deepEqual(result.removed, [join(dir, "pi-antigravity.json")]);
    assert.ok(!existsSync(join(dir, "pi-antigravity.json")));
    assert.deepEqual(readdirSync(dir).sort(), ["claude.json", "notes.txt", "pi-claude.json"]);
    assert.equal(readFileSync(join(dir, "claude.json"), "utf-8"), '{"id":"claude"}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the output directory honours PI_QUOTA_OMARCHY_DIR, then XDG_STATE_HOME, then ~/.local/state", () => {
  assert.equal(resolveOmarchyDir({ env: { PI_QUOTA_OMARCHY_DIR: "/x/y", XDG_STATE_HOME: "/s" } }), "/x/y");
  assert.equal(resolveOmarchyDir({ env: { XDG_STATE_HOME: "/s" } }), "/s/omarchy/agents/usage");
  assert.equal(resolveOmarchyDir({ env: {}, home: "/h" }), "/h/.local/state/omarchy/agents/usage");
});

test("the command publishes from the loaded report and survives a failing load", async () => {
  const dir = tempDir();
  try {
    const code = await runOmarchyCommand({
      load: async () => /** @type {any} */ ({ providers: [provider()] }),
      dir,
      quiet: true,
    });
    assert.equal(code, 0);
    assert.ok(existsSync(join(dir, "pi-claude.json")));

    const failing = await runOmarchyCommand({
      load: async () => {
        throw new Error("boom for a@b.io");
      },
      dir,
      quiet: true,
    });
    assert.equal(failing, 1);
    assert.ok(existsSync(join(dir, "pi-claude.json")), "a failed collection leaves the previous records in place");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PI_QUOTA_OMARCHY_SKIP drops a family and removes its stale record", async () => {
  const dir = tempDir();
  const env = { PI_QUOTA_OMARCHY_SKIP: " Claude " };
  assert.deepEqual([...skippedFamilies(env)], ["claude"]);
  writeFileSync(join(dir, "pi-claude.json"), "{}");
  const report = { providers: [provider({ family: "claude" }), provider({ family: "codex" })] };
  const code = await runOmarchyCommand({ load: async () => report, dir, env, quiet: true });
  assert.equal(code, 0);
  assert.equal(existsSync(join(dir, "pi-claude.json")), false);
  assert.equal(existsSync(join(dir, "pi-codex.json")), true);
});

test("omarchy automatically skips claude when native claude.json exists in target dir", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "claude.json"), "{}");
  writeFileSync(join(dir, "pi-claude.json"), "{}");
  assert.deepEqual([...skippedFamilies({}, dir)], ["claude"]);

  const report = { providers: [provider({ family: "claude" }), provider({ family: "codex" })] };
  const code = await runOmarchyCommand({ load: async () => report, dir, env: {}, quiet: true });
  assert.equal(code, 0);
  assert.equal(existsSync(join(dir, "pi-claude.json")), false);
  assert.equal(existsSync(join(dir, "pi-codex.json")), true);

  writeFileSync(join(dir, "codex.json"), '{"limits":[]}');
  assert.deepEqual([...skippedFamilies({}, dir)], ["claude"], "codex.json with empty limits does not suppress pi-codex.json");

  writeFileSync(join(dir, "codex.json"), '{"limits":[{"percent":0.1}]}');
  assert.deepEqual([...skippedFamilies({}, dir)].sort(), ["claude", "codex"]);
});

test("omarchy record summarizes long provider names to fit tab switcher", () => {
  const agy = buildRecord(provider({ family: "antigravity", label: "Antigravity (Pi)" }), { now: NOW });
  assert.equal(agy.record.name, "Agy");

  const opencode = buildRecord(provider({ family: "opencode-go", label: "OpenCode Go (Pi)" }), { now: NOW });
  assert.equal(opencode.record.name, "OP-Go");

  const gh = buildRecord(provider({ family: "github-actions", label: "GitHub Actions", account: "KoralisSoft" }), { now: NOW });
  assert.equal(gh.record.name, "GH Actions");

  const copilot = buildRecord(provider({ family: "copilot", label: "GitHub Copilot (Pi)" }), { now: NOW });
  assert.equal(copilot.record.name, "Copilot");

  const openrouter = buildRecord(provider({ family: "openrouter", label: "OpenRouter (Pi)" }), { now: NOW });
  assert.equal(openrouter.record.name, "OpenRouter");

  const claude = buildRecord(provider({ family: "claude", label: "Claude (Pi)" }), { now: NOW });
  assert.equal(claude.record.name, "Claude");

  const codex = buildRecord(provider({ family: "codex", label: "Codex (Pi)" }), { now: NOW });
  assert.equal(codex.record.name, "Codex");
});

test("github-actions record summarizes tab name to GH Actions, identifies organization in tierLabel, and surfaces consumed minutes in limits", () => {
  const ghProvider = {
    family: "github-actions",
    label: "GitHub Actions",
    account: "KoralisSoft",
    plan: "free",
    windows: [
      {
        id: "monthly",
        label: "Monthly window",
        usedPercent: 6.7,
        remainingPercent: 93.3,
        resetsAt: "2026-11-01T00:00:00.000Z",
        note: "134 of 2000 min used | 1866 left",
      },
    ],
    error: null,
    ok: true,
    source: "gh CLI",
    updatedAt: "2026-10-04T05:00:00.000Z",
  };
  const built = buildRecord(ghProvider, { now: NOW });
  assert.equal(built.id, "pi-github-actions");
  assert.equal(built.record.name, "GH Actions", "tab name must be summarized so tabs do not overflow");
  assert.equal(built.record.tierLabel, "KoralisSoft · free", "hero tierLabel must clearly identify the organization");
  assert.equal(built.record.limits.length, 1);
  assert.equal(built.record.limits[0].title, "KoralisSoft (134 / 2000 min)", "limits title must display organization and consumed minutes");
  assert.equal(built.record.limits[0].percent, 0.067);
});

test("github-actions record formats multiple organization windows distinctly in limits", () => {
  const ghProvider = {
    family: "github-actions",
    label: "GitHub Actions",
    account: "KoralisFut, J3pf",
    plan: "free",
    windows: [
      {
        id: "monthly",
        label: "KoralisFut monthly",
        usedPercent: 16.7,
        remainingPercent: 83.3,
        resetsAt: "2026-11-01T00:00:00.000Z",
        note: "500 of 3000 min used | 2500 left",
      },
      {
        id: "monthly-j3pf",
        label: "J3pf monthly",
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: "2026-11-01T00:00:00.000Z",
        note: "0 of 2000 min used | 2000 left",
      },
    ],
    error: null,
    ok: true,
    source: "gh CLI",
    updatedAt: "2026-10-04T05:00:00.000Z",
  };
  const built = buildRecord(ghProvider, { now: NOW });
  assert.equal(built.record.name, "GH Actions");
  assert.equal(built.record.tierLabel, "KoralisFut, J3pf · free");
  assert.equal(built.record.limits.length, 2);
  assert.equal(built.record.limits[0].title, "KoralisFut (500 / 3000 min)");
  assert.equal(built.record.limits[1].title, "J3pf (0 / 2000 min)");
});

test("syncOmarchyAssets copies SVG marks into Omarchy plugin asset directories idempotently", () => {
  const home = tempDir();
  try {
    const pluginDir = join(home, ".config", "omarchy", "plugins", "my.agents");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "manifest.json"), "{}");
    const unrelatedDir = join(home, ".config", "omarchy", "plugins", "luisc.clock");
    mkdirSync(unrelatedDir, { recursive: true });
    writeFileSync(join(unrelatedDir, "manifest.json"), "{}");

    const copied = syncOmarchyAssets({ home });
    assert.ok(copied.length > 0);
    assert.ok(existsSync(join(pluginDir, "assets", "antigravity.svg")));
    assert.ok(existsSync(join(pluginDir, "assets", "pi-antigravity.svg")));
    assert.ok(existsSync(join(pluginDir, "assets", "opencode-go.svg")));
    assert.ok(existsSync(join(pluginDir, "assets", "github-actions.svg")));
    assert.ok(existsSync(join(pluginDir, "assets", "copilot.svg")));
    assert.ok(existsSync(join(pluginDir, "assets", "pi-copilot.svg")));
    assert.ok(existsSync(join(pluginDir, "assets", "openrouter.svg")));
    assert.ok(existsSync(join(pluginDir, "assets", "pi-openrouter.svg")));
    assert.equal(existsSync(join(unrelatedDir, "assets")), false, "unrelated plugins like clock are not polluted with agent SVGs");

    // Idempotent: identical files must not be touched to prevent triggering Omarchy shell reload watches
    const secondPass = syncOmarchyAssets({ home });
    assert.equal(secondPass.length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("coexisting native codex.json or claude.json disambiguates Pi tab names and notifies only on file additions or removals", async () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "codex.json"), '{"id":"codex","name":"Codex","limits":[]}');
    writeFileSync(join(dir, "claude.json"), '{"id":"claude","name":"Claude Code","limits":[]}');
    const fakeAuth = join(dir, "auth.json");
    writeFileSync(fakeAuth, '{"anthropic":{"access":"tok"}}');

    assert.deepEqual([...nativeFamilies(dir, {})].sort(), ["claude", "codex"]);
    assert.deepEqual(
      [...preSkippedFamilies({ PI_QUOTA_AUTH_PATH: join(dir, "missing.json") }, dir)],
      ["claude"],
      "without a distinct Pi anthropic credential, claude is pre-skipped before network collection",
    );
    assert.deepEqual(
      [...preSkippedFamilies({ PI_QUOTA_AUTH_PATH: fakeAuth }, dir)],
      [],
      "with a distinct Pi anthropic credential and empty claude.json limits, claude is collected",
    );
    // When Pi's claude has live windows and claude.json has empty limits, claude is not skipped
    const report = {
      providers: [
        provider({ family: "claude", label: "Claude (Pi)" }),
        provider({ family: "codex", label: "Codex (Pi)" }),
      ],
    };
    assert.deepEqual([...skippedFamilies({}, dir, report.providers)], []);

    const code = await runOmarchyCommand({ load: async () => /** @type {any} */ (report), dir, env: {}, quiet: true });
    assert.equal(code, 0);
    const piCodex = JSON.parse(readFileSync(join(dir, "pi-codex.json"), "utf-8"));
    const piClaude = JSON.parse(readFileSync(join(dir, "pi-claude.json"), "utf-8"));
    assert.equal(piCodex.name, "Codex (Pi)");
    assert.equal(piClaude.name, "Claude (Pi)");

    // Notification callback fires only when files are newly created or removed, not on in-place updates
    const events = [];
    const records = buildRecords(/** @type {any} */ ({ providers: [provider({ family: "antigravity", label: "Antigravity (Pi)" })] }), { now: NOW });
    publishRecords(records, { dir, notifyFn: (info) => events.push(info) });
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].created, [join(dir, "pi-antigravity.json")]);
    assert.equal(events[0].removed.length, 2, "removed pi-claude.json and pi-codex.json");

    // Second pass with updated percent on existing file does not fire notifyFn
    const updatedRecords = buildRecords(
      /** @type {any} */ ({
        providers: [
          provider({
            family: "antigravity",
            label: "Antigravity (Pi)",
            windows: [{ id: "5h", label: "5h window", usedPercent: 55, remainingPercent: 45, resetsAt: "2026-10-04T10:00:00.000Z" }],
          }),
        ],
      }),
      { now: NOW },
    );
    publishRecords(updatedRecords, { dir, notifyFn: (info) => events.push(info) });
    assert.equal(events.length, 1, "updating an existing record in place must not trigger rescan notification");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openrouter prepaid credits populate native Omarchy balance ledger", () => {
  const orProvider = provider({
    family: "openrouter",
    label: "OpenRouter (Pi)",
    plan: "paid",
    windows: [
      {
        id: "5h",
        label: "Credits",
        usedPercent: 62.5,
        remainingPercent: 37.5,
        resetsAt: null,
        note: "$12.50 / $20.00",
      },
    ],
  });
  const built = buildRecord(orProvider, { now: NOW });
  assert.deepEqual(built.record.balance, {
    remaining: 7.5,
    funded: 20,
    spent: 12.5,
    currency: "USD",
  });
});

test("describeError points an agy CLI failure at the CLI, not at /login", () => {
  const cli = describeError("antigravity", "agy is not signed in; run `agy` once in a terminal to authenticate", "agy-cli");
  assert.match(cli.authHelpText, /`agy`/);
  assert.equal(cli.authHelpText.includes("/login antigravity"), false);

  const pi = describeError("antigravity", "Antigravity token rejected; run /login antigravity in Pi", "pi");
  assert.match(pi.authHelpText, /\/login antigravity/);
});

test("collectQuota with excludeFamilies still auto-discovers copilot and openrouter", async () => {
  const dir = tempDir();
  try {
    const authPath = join(dir, "auth.json");
    writeFileSync(
      authPath,
      JSON.stringify({
        anthropic: { type: "oauth", access: "sk-ant-oat01-FAKE" },
        "github-copilot": { type: "oauth", refresh: "ghu_FAKE_TOKEN", access: "tid=1" },
        openrouter: { type: "api_key", key: "sk-or-fake" },
      }),
    );
    const { fetchFn, calls } = routedFetch([
      [
        "api.github.com/copilot_internal/user",
        () =>
          jsonResponse({
            copilot_plan: "individual_pro",
            quota_reset_date: "2028-02-01T00:00:00.000Z",
            quota_snapshots: {
              premium_interactions: { entitlement: 300, remaining: 240, percent_remaining: 80 },
            },
          }),
      ],
      [
        "openrouter.ai/api/v1/key",
        () => jsonResponse({ data: { label: "or-main", limit: 10, limit_remaining: 8, usage: 2, is_free_tier: false } }),
      ],
    ]);

    const report = await collectQuota({
      paths: [authPath],
      claudeCodePaths: [],
      excludeFamilies: new Set(["claude"]),
      now: NOW,
      fetchFn,
      env: {},
      home: dir,
      stores: [],
      allowBrowser: false,
    });

    assert.equal(report.byFamily.claude, undefined, "excluded family is skipped");
    assert.equal(calls.some((c) => String(c.url).includes("anthropic")), false, "no HTTP call is made for excluded claude");
    assert.equal(report.byFamily.copilot?.[0]?.ok, true, "copilot is still auto-discovered");
    assert.equal(report.byFamily.openrouter?.[0]?.ok, true, "openrouter is still auto-discovered");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publishRecords with prune: false updates requested records without deleting unrelated pi-*.json files", () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "pi-claude.json"), '{"id":"pi-claude"}');
    writeFileSync(join(dir, "pi-antigravity.json"), '{"id":"pi-antigravity"}');
    const records = buildRecords(/** @type {any} */ ({ providers: [provider({ family: "codex", label: "Codex (Pi)" })] }), { now: NOW });

    const result = publishRecords(records, { dir, prune: false });
    assert.deepEqual(result.removed, []);
    assert.ok(existsSync(join(dir, "pi-codex.json")));
    assert.ok(existsSync(join(dir, "pi-claude.json")), "unrelated pi-claude.json is preserved");
    assert.ok(existsSync(join(dir, "pi-antigravity.json")), "unrelated pi-antigravity.json is preserved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncOmarchyAssets is strictly additive for non-prefixed SVGs and skipped when redirected without home", () => {
  const home = tempDir();
  const redirectDir = tempDir();
  try {
    const pluginDir = join(home, ".config", "omarchy", "plugins", "my.agents");
    const assetsDir = join(pluginDir, "assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(pluginDir, "manifest.json"), "{}");
    const existingCustomSvg = "<svg>omarchy-owned-claude</svg>";
    writeFileSync(join(assetsDir, "claude.svg"), existingCustomSvg);

    syncOmarchyAssets({ home });
    assert.equal(
      readFileSync(join(assetsDir, "claude.svg"), "utf-8"),
      existingCustomSvg,
      "existing non-prefixed claude.svg owned by Omarchy must never be overwritten",
    );
    assert.ok(existsSync(join(assetsDir, "pi-claude.svg")), "pi-prefixed SVG is still installed");

    // When PI_QUOTA_OMARCHY_DIR redirects without an explicit home, publishRecords must not touch plugin assets.
    const isolatedHome = tempDir();
    try {
      const isolatedPlugin = join(isolatedHome, ".config", "omarchy", "plugins", "my.agents");
      mkdirSync(isolatedPlugin, { recursive: true });
      writeFileSync(join(isolatedPlugin, "manifest.json"), "{}");
      const records = buildRecords(/** @type {any} */ ({ providers: [provider()] }), { now: NOW });
      publishRecords(records, { env: { HOME: isolatedHome, PI_QUOTA_OMARCHY_DIR: redirectDir } });
      assert.equal(
        existsSync(join(isolatedPlugin, "assets")),
        false,
        "redirected PI_QUOTA_OMARCHY_DIR without explicit home must not write into plugins dir",
      );
    } finally {
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(redirectDir, { recursive: true, force: true });
  }
});

test("resolveOmarchyDir prioritizes options.home over ambient XDG_STATE_HOME and preSkippedFamilies honours PI_AUTH_PATH", () => {
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = "/ambient/xdg/state";
  try {
    assert.equal(
      resolveOmarchyDir({ home: "/explicit/home" }),
      "/explicit/home/.local/state/omarchy/agents/usage",
    );
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  }

  const dir = tempDir();
  try {
    writeFileSync(join(dir, "claude.json"), '{"id":"claude","limits":[]}');
    const piAuth = join(dir, "pi-auth.json");
    writeFileSync(piAuth, JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat01-FAKE" } }));
    assert.deepEqual(
      [...preSkippedFamilies({ PI_AUTH_PATH: piAuth }, dir)],
      [],
      "PI_AUTH_PATH is inspected by hasPiAnthropicCredential just like PI_QUOTA_AUTH_PATH",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("partial-family --sync-omarchy never reads expired cache, never re-runs mergeLastGood, and never prunes unrelated records", () => {
  const root = tempDir();
  try {
    const home = join(root, "home");
    const cacheHome = join(root, "cache");
    const stateHome = join(root, "state");
    const omarchyDir = join(root, "omarchy");
    const authPath = join(root, "auth.json");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(cacheHome, "pi-quota"), { recursive: true });
    mkdirSync(stateHome, { recursive: true });
    mkdirSync(omarchyDir, { recursive: true });
    writeFileSync(authPath, "{}");

    // Pre-seed live Omarchy records for unrelated providers (codex at 10%, copilot at 20%).
    const liveCodex = JSON.stringify({
      schemaVersion: 1,
      id: "pi-codex",
      name: "Codex",
      ready: true,
      limits: [{ label: "5h window", title: "Session", percent: 0.1, resetsAt: "" }],
    });
    const liveCopilot = JSON.stringify({
      schemaVersion: 1,
      id: "pi-copilot",
      name: "Copilot",
      ready: true,
      limits: [{ label: "Monthly", title: "Monthly", percent: 0.2, resetsAt: "" }],
    });
    writeFileSync(join(omarchyDir, "pi-codex.json"), liveCodex);
    writeFileSync(join(omarchyDir, "pi-copilot.json"), liveCopilot);

    // Pre-seed an EXPIRED usage.json with stale codex (99% used) and no copilot.
    const expiredTs = Date.now() - 2 * 60 * 60 * 1000;
    const staleCodex = provider({
      family: "codex",
      label: "Codex (Pi)",
      windows: [{ id: "5h", label: "5h window", usedPercent: 99, remainingPercent: 1, resetsAt: null }],
    });
    writeFileSync(
      join(cacheHome, "pi-quota", "usage.json"),
      JSON.stringify({
        savedAt: expiredTs,
        partial: false,
        familySavedAt: { claude: expiredTs, codex: expiredTs, antigravity: expiredTs, "opencode-go": expiredTs },
        report: {
          engine: "pi-quota",
          schemaVersion: 1,
          readOnly: true,
          generatedAt: new Date(expiredTs).toISOString(),
          sources: [],
          warnings: [],
          providers: [staleCodex],
          byFamily: { claude: [], codex: [staleCodex], antigravity: [], "opencode-go": [] },
        },
      }),
    );

    // Pre-seed last-good.json with an older savedAt (3h ago) so a second mergeLastGood would be visible.
    const oldSavedAt = Date.now() - 3 * 60 * 60 * 1000;
    writeFileSync(
      join(cacheHome, "pi-quota", "last-good.json"),
      JSON.stringify({
        codex: {
          result: staleCodex,
          results: [staleCodex],
          savedAt: oldSavedAt,
          entries: [{ result: staleCodex, savedAt: oldSavedAt }],
        },
      }),
    );

    const cli = fileURLToPath(new URL("../bin/piquota.js", import.meta.url));
    const childEnv = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CACHE_HOME: cacheHome,
      XDG_STATE_HOME: stateHome,
      PI_QUOTA_AUTH_PATH: authPath,
      PI_QUOTA_OMARCHY_DIR: omarchyDir,
      PI_QUOTA_CLAUDE_SOURCE: "pi",
      PI_QUOTA_ANTIGRAVITY_SOURCE: "pi",
    };

    try {
      execFileSync(process.execPath, [cli, "claude", "--json", "--sync-omarchy"], {
        env: childEnv,
        encoding: "utf-8",
      });
    } catch (error) {
      // Exit code 1 is expected when claude is notConfigured.
      assert.equal(error.status, 1);
    }

    assert.equal(
      readFileSync(join(omarchyDir, "pi-codex.json"), "utf-8"),
      liveCodex,
      "partial --sync-omarchy must not overwrite live pi-codex.json with expired cache data",
    );
    assert.equal(
      readFileSync(join(omarchyDir, "pi-copilot.json"), "utf-8"),
      liveCopilot,
      "partial --sync-omarchy must never prune unrelated pi-copilot.json",
    );
    const lastGoodAfter = JSON.parse(readFileSync(join(cacheHome, "pi-quota", "last-good.json"), "utf-8"));
    assert.equal(
      lastGoodAfter.codex.savedAt,
      oldSavedAt,
      "partial --sync-omarchy must not reset last-good savedAt via a second mergeLastGood pass",
    );

    // Now verify `piquota omarchy` rejects the partial usage.json written by `piquota claude` and runs loadFresh().
    const partialCache = JSON.parse(readFileSync(join(cacheHome, "pi-quota", "usage.json"), "utf-8"));
    assert.equal(partialCache.partial, true, "single-family run must stamp partial: true on usage.json");

    execFileSync(process.execPath, [cli, "omarchy"], {
      env: childEnv,
      encoding: "utf-8",
    });
    const afterOmarchyCache = JSON.parse(readFileSync(join(cacheHome, "pi-quota", "usage.json"), "utf-8"));
    assert.equal(
      afterOmarchyCache.partial,
      false,
      "piquota omarchy must reject partial usage.json and refresh a full cache",
    );
    assert.ok("codex" in afterOmarchyCache.report.byFamily, "refreshed full cache includes non-claude families");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectNativeRecords requires ready !== false, finite percent >= 0, and fresh updatedAt (L-H13, P-M6)", async () => {
  const dir = tempDir();
  try {
    const freshIso = new Date(NOW - 5 * 60_000).toISOString();
    const staleIso = new Date(NOW - 45 * 60_000).toISOString();

    // Unready or placeholder native codex.json must NOT suppress pi-codex.json.
    writeFileSync(join(dir, "codex.json"), JSON.stringify({ ready: false, limits: [{ percent: 0.2 }], updatedAt: freshIso }));
    assert.deepEqual([...preSkippedFamilies({}, dir, { now: NOW })], []);

    writeFileSync(join(dir, "codex.json"), JSON.stringify({ ready: true, limits: [{ percent: -1 }], updatedAt: freshIso }));
    assert.deepEqual([...preSkippedFamilies({}, dir, { now: NOW })], []);

    // Stale or unparseable updatedAt must NOT suppress pi-codex.json.
    writeFileSync(join(dir, "codex.json"), JSON.stringify({ ready: true, limits: [{ percent: 0.2 }], updatedAt: staleIso }));
    assert.deepEqual([...preSkippedFamilies({}, dir, { now: NOW })], []);

    writeFileSync(join(dir, "codex.json"), JSON.stringify({ ready: true, limits: [{ percent: 0.2 }], updatedAt: "not-a-date" }));
    assert.deepEqual([...preSkippedFamilies({}, dir, { now: NOW })], []);

    // Fresh, ready, valid native codex.json DOES suppress codex.
    writeFileSync(join(dir, "codex.json"), JSON.stringify({ ready: true, limits: [{ percent: 0.2 }], updatedAt: freshIso }));
    const inspected = inspectNativeRecords(dir, { now: NOW });
    assert.equal(inspected.hasLimits.has("codex"), true);
    assert.deepEqual([...preSkippedFamilies({}, dir, inspected)], ["codex"]);

    // Stale native claude.json with a distinct Pi anthropic credential is NOT skipped.
    const fakeAuth = join(dir, "auth.json");
    writeFileSync(fakeAuth, '{"anthropic":{"access":"tok"}}');
    writeFileSync(join(dir, "claude.json"), JSON.stringify({ ready: true, limits: [{ percent: 0.4 }], updatedAt: staleIso }));
    const staleClaudeInspected = inspectNativeRecords(dir, { now: NOW });
    assert.equal(staleClaudeInspected.emptyLimits.has("claude"), true);
    assert.deepEqual([...preSkippedFamilies({ PI_QUOTA_AUTH_PATH: fakeAuth }, dir, staleClaudeInspected)], ["codex"]);

    // Reusing `inspected` in runOmarchyCommand publishes pi-claude.json and omits codex.
    const report = {
      providers: [provider({ family: "claude" }), provider({ family: "codex" })],
    };
    const code = await runOmarchyCommand({
      load: async () => /** @type {any} */ (report),
      dir,
      env: {},
      inspected: staleClaudeInspected,
      quiet: true,
    });
    assert.equal(code, 0);
    assert.equal(existsSync(join(dir, "pi-claude.json")), true);
    assert.equal(existsSync(join(dir, "pi-codex.json")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncOmarchyAssets narrows plugin matching to agents/quota and gates steady-state ticks with a fingerprint (P-H11, L-H12)", () => {
  const home = tempDir();
  try {
    const pluginsDir = join(home, ".config", "omarchy", "plugins");
    const agentsDir = join(pluginsDir, "omarchy.agents");
    const manifestMatchedDir = join(pluginsDir, "custom-panel");
    const ignoredNames = ["battery-status", "system-stats", "git-status", "disk-usage"];

    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "manifest.json"), JSON.stringify({ id: "omarchy.agents", name: "Agents" }));
    mkdirSync(manifestMatchedDir, { recursive: true });
    writeFileSync(join(manifestMatchedDir, "manifest.json"), JSON.stringify({ id: "user.agents", name: "AI Agents" }));

    for (const name of ignoredNames) {
      const dir = join(pluginsDir, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id: `user.${name}`, name }));
    }

    const first = syncOmarchyAssets({ home });
    assert.ok(first.length > 0);
    assert.equal(existsSync(join(agentsDir, "assets", "pi-claude.svg")), true);
    assert.equal(existsSync(join(manifestMatchedDir, "assets", "pi-claude.svg")), true);
    for (const name of ignoredNames) {
      assert.equal(
        existsSync(join(pluginsDir, name, "assets")),
        false,
        `unrelated plugin ${name} must never be polluted with agent SVGs`,
      );
    }

    // Fingerprint stamp written under ~/.local/state/pi-quota/
    const stampPath = join(home, ".local", "state", "pi-quota", "omarchy-assets-sync.json");
    assert.equal(existsSync(stampPath), true, "asset sync must persist state fingerprint stamp");

    // Steady-state second pass short-circuits via fingerprint stamp.
    assert.deepEqual(syncOmarchyAssets({ home }), []);

    // Deleting a synced pi-*.svg invalidates the fingerprint and restores it.
    rmSync(join(agentsDir, "assets", "pi-claude.svg"));
    const restored = syncOmarchyAssets({ home });
    assert.ok(restored.includes(join(agentsDir, "assets", "pi-claude.svg")));
    assert.equal(existsSync(join(agentsDir, "assets", "pi-claude.svg")), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("publishRecords short-circuits when records are empty and prune is false (P-H11)", () => {
  const root = tempDir();
  try {
    const missingDir = join(root, "does-not-exist-yet");
    const result = publishRecords([], { dir: missingDir, prune: false });
    assert.deepEqual(result, { dir: missingDir, written: [], created: [], removed: [] });
    assert.equal(existsSync(missingDir), false, "empty non-pruning publish must not create dir or touch disk");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildRecord omits notConfigured providers, buildRecords prefers healthy entries, and openrouter window titles stay semantic (L-H13, L-M13, L-M5)", () => {
  // notConfigured flag omits record even when error text is non-missing.
  assert.equal(
    buildRecord(provider({ ok: false, notConfigured: true, windows: [], error: "token expired" }), { now: NOW }),
    null,
  );

  // buildRecords prefers ok: true over failed/notConfigured siblings for the same family.
  const records = buildRecords(
    /** @type {any} */ ({
      providers: [
        provider({ family: "claude", ok: false, notConfigured: true, windows: [], error: "no claude credential" }),
        provider({ family: "claude", ok: false, windows: [], error: "HTTP 503" }),
        provider({ family: "claude", ok: true, plan: "max" }),
        provider({ family: "codex", ok: false, notConfigured: true, windows: [], error: "no codex credential" }),
        provider({ family: "codex", ok: false, windows: [], error: "HTTP 401 unauthorized" }),
      ],
    }),
    { now: NOW },
  );
  assert.equal(records.length, 2);
  assert.equal(records[0].id, "pi-claude");
  assert.equal(records[0].record.ready, true);
  assert.equal(records[0].record.tierLabel, "max");
  assert.equal(records[1].id, "pi-codex");
  assert.equal(records[1].record.ready, false);

  // OpenRouter titles use semantic labels/fallbacks instead of "Session".
  const openrouter = buildRecord(
    provider({
      family: "openrouter",
      label: "OpenRouter (Pi)",
      windows: [
        { id: "5h", label: "Credits", usedPercent: 50, remainingPercent: 50, note: "$10.00 / $20.00" },
        { id: "limit", label: "", usedPercent: 25, remainingPercent: 75 },
        { id: "credits", label: "", usedPercent: 10, remainingPercent: 90 },
        { id: "spend", label: "", usedPercent: 0, remainingPercent: 100 },
      ],
    }),
    { now: NOW },
  );
  assert.deepEqual(
    openrouter.record.limits.map((l) => l.title),
    ["Credits", "Key limit", "Credits", "Spend"],
  );
});

test("JD2-002: real fetchOpenRouterQuota uncapped spend and $0 credits map to ready Omarchy records", async () => {
  const credential = {
    provider: "openrouter",
    family: "openrouter",
    label: "OpenRouter (Pi)",
    source: "/tmp/auth.json",
    sourceKind: "pi",
    identity: "or-key",
    key: "sk-or-v1-FAKE-UNCAPPED",
    kind: "api_key",
  };

  // Case 1: uncapped pay-as-you-go account (/credits returns 403, /key has usage without limit).
  const uncappedFetch = /** @type {typeof fetch} */ (async (url) => {
    if (String(url).includes("/credits")) {
      return jsonResponse({ error: { message: "Forbidden" } }, { status: 403 });
    }
    return jsonResponse({
      data: {
        label: "payg-key",
        limit: null,
        limit_remaining: null,
        usage: 12.5,
        usage_daily: 1.25,
        usage_weekly: 4.5,
        usage_monthly: 12.5,
        is_free_tier: false,
      },
    });
  });
  const uncappedResult = await fetchOpenRouterQuota(credential, { now: NOW, fetchFn: uncappedFetch });
  assert.equal(uncappedResult.ok, true);
  assert.equal(uncappedResult.windows[0].id, "spend");
  assert.equal(uncappedResult.windows[0].usedPercent, null);

  const uncappedRecord = buildRecord(uncappedResult, { now: NOW });
  assert.ok(uncappedRecord);
  assert.equal(uncappedRecord.id, "pi-openrouter");
  assert.equal(uncappedRecord.record.ready, true, "uncapped OpenRouter must emit ready: true");
  assert.equal(uncappedRecord.record.usageStatusText, "");
  assert.equal(uncappedRecord.record.authHelpText, "");
  assert.equal(uncappedRecord.record.limits.length, 1);
  assert.equal(uncappedRecord.record.limits[0].percent, 0);
  assert.equal(uncappedRecord.record.limits[0].title, "Spend (no cap)");

  // Case 2: $0 funded credits account (/credits returns total_credits: 0, total_usage: 0).
  const zeroCreditsFetch = /** @type {typeof fetch} */ (async (url) => {
    if (String(url).includes("/credits")) {
      return jsonResponse({ data: { total_credits: 0, total_usage: 0 } });
    }
    return jsonResponse({
      data: {
        label: "empty-credits-key",
        limit: null,
        limit_remaining: null,
        usage: 0,
        is_free_tier: false,
      },
    });
  });
  const zeroCreditsResult = await fetchOpenRouterQuota(
    { ...credential, key: "sk-or-v1-FAKE-ZERO-CREDITS" },
    { now: NOW, fetchFn: zeroCreditsFetch },
  );
  assert.equal(zeroCreditsResult.ok, true);
  assert.equal(zeroCreditsResult.windows[0].id, "credits");
  assert.equal(zeroCreditsResult.windows[0].usedPercent, null);

  const zeroCreditsRecord = buildRecord(zeroCreditsResult, { now: NOW });
  assert.ok(zeroCreditsRecord);
  assert.equal(zeroCreditsRecord.id, "pi-openrouter");
  assert.equal(zeroCreditsRecord.record.ready, true, "$0 funded OpenRouter credits must emit ready: true");
  assert.equal(zeroCreditsRecord.record.usageStatusText, "");
  assert.equal(zeroCreditsRecord.record.authHelpText, "");
  assert.equal(zeroCreditsRecord.record.limits.length, 1);
  assert.equal(zeroCreditsRecord.record.limits[0].percent, 1);
  assert.equal(zeroCreditsRecord.record.limits[0].title, "Credits");
});

test("JD2-I01 & JD2-I03: syncOmarchyAssets honours env.HOME for stamp path and invalidates on SVG or manifest edits", () => {
  const root = tempDir();
  try {
    const fakeHome = join(root, "home");
    const assetsDir = join(root, "bundled-assets");
    const pluginsDir = join(fakeHome, ".config", "omarchy", "plugins");
    const agentsDir = join(pluginsDir, "omarchy.agents");
    const preExistingDir = join(pluginsDir, "custom-panel");

    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(preExistingDir, { recursive: true });
    writeFileSync(join(assetsDir, "claude.svg"), "<svg>v1</svg>");
    writeFileSync(join(agentsDir, "manifest.json"), JSON.stringify({ id: "omarchy.agents", name: "Agents" }));
    writeFileSync(join(preExistingDir, "manifest.json"), JSON.stringify({ id: "user.other", name: "Other" }));

    // JD2-I03: passing only env.HOME (without options.home) must write stamp under env.HOME, not host home.
    const first = syncOmarchyAssets({ env: { HOME: fakeHome }, assetsDir });
    assert.ok(first.includes(join(agentsDir, "assets", "pi-claude.svg")));
    const stampPath = join(fakeHome, ".local", "state", "pi-quota", "omarchy-assets-sync.json");
    assert.equal(existsSync(stampPath), true, "stamp must be persisted under env.HOME");
    assert.equal(existsSync(join(preExistingDir, "assets")), false);

    // Steady-state hit.
    assert.deepEqual(syncOmarchyAssets({ env: { HOME: fakeHome }, assetsDir }), []);

    // JD2-I01 (a): in-place SVG edit (with assetsDir mtime restored!) invalidates stamp even in a fresh process where cachedSvgBundle is null.
    const origAssetsDirStat = statSync(assetsDir);
    writeFileSync(join(assetsDir, "claude.svg"), "<svg>v2-updated-icon</svg>");
    utimesSync(assetsDir, origAssetsDirStat.atime, origAssetsDirStat.mtime);

    const publishUrl = new URL("../src/omarchy/publish.js", import.meta.url).href;
    const childOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { syncOmarchyAssets } from ${JSON.stringify(publishUrl)};
         console.log(JSON.stringify(syncOmarchyAssets({ env: { HOME: ${JSON.stringify(fakeHome)} }, assetsDir: ${JSON.stringify(assetsDir)} })));`,
      ],
      { encoding: "utf-8" },
    );
    const syncedInChild = JSON.parse(childOut.trim());
    assert.ok(
      syncedInChild.includes(join(agentsDir, "assets", "pi-claude.svg")),
      "fresh process must invalidate stamp on in-place SVG edit",
    );
    assert.equal(readFileSync(join(agentsDir, "assets", "pi-claude.svg"), "utf-8"), "<svg>v2-updated-icon</svg>");

    // JD2-I01 (b): editing manifest.json inside a pre-existing directory (with pluginsDir mtime unchanged) invalidates stamp.
    const origPluginsDirStat = statSync(pluginsDir);
    writeFileSync(join(preExistingDir, "manifest.json"), JSON.stringify({ id: "user.agents", name: "AI Agents" }));
    utimesSync(pluginsDir, origPluginsDirStat.atime, origPluginsDirStat.mtime);

    const afterManifestEdit = syncOmarchyAssets({ env: { HOME: fakeHome }, assetsDir });
    assert.ok(
      afterManifestEdit.includes(join(preExistingDir, "assets", "pi-claude.svg")),
      "editing manifest.json inside pre-existing directory must invalidate stamp",
    );
    assert.equal(readFileSync(join(preExistingDir, "assets", "pi-claude.svg"), "utf-8"), "<svg>v2-updated-icon</svg>");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("JD2-I06: inspectNativeRecords normalizes numeric Unix-second updatedAt epochs", () => {
  const dir = tempDir();
  try {
    const freshUnixSec = Math.floor((NOW - 5 * 60_000) / 1000);
    const staleUnixSec = Math.floor((NOW - 45 * 60_000) / 1000);
    const freshUnixMs = NOW - 5 * 60_000;

    // Fresh Unix-second epoch (< 1e11) must be treated as fresh, NOT stale.
    writeFileSync(
      join(dir, "codex.json"),
      JSON.stringify({ ready: true, limits: [{ percent: 0.25 }], updatedAt: freshUnixSec }),
    );
    const freshSecInspected = inspectNativeRecords(dir, { now: NOW });
    assert.equal(freshSecInspected.hasLimits.has("codex"), true, "fresh Unix-second updatedAt must count as fresh");
    assert.equal(freshSecInspected.emptyLimits.has("codex"), false);

    // Stale Unix-second epoch must still be rejected as stale.
    writeFileSync(
      join(dir, "codex.json"),
      JSON.stringify({ ready: true, limits: [{ percent: 0.25 }], updatedAt: staleUnixSec }),
    );
    const staleSecInspected = inspectNativeRecords(dir, { now: NOW });
    assert.equal(staleSecInspected.hasLimits.has("codex"), false, "stale Unix-second updatedAt must be treated as stale");
    assert.equal(staleSecInspected.emptyLimits.has("codex"), true);

    // Fresh Unix-millisecond epoch (>= 1e11) continues to work unchanged.
    writeFileSync(
      join(dir, "codex.json"),
      JSON.stringify({ ready: true, limits: [{ percent: 0.25 }], updatedAt: freshUnixMs }),
    );
    const freshMsInspected = inspectNativeRecords(dir, { now: NOW });
    assert.equal(freshMsInspected.hasLimits.has("codex"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Omarchy 4 native deduplication covers all 6 providers, balance/spend liveness, and PI_QUOTA_OMARCHY_ALL override", async () => {
  assert.deepEqual(NATIVE_BY_FAMILY, {
    claude: "claude.json",
    codex: "codex.json",
    antigravity: "agy.json",
    copilot: "copilot.json",
    "opencode-go": "opencode.json",
    openrouter: "openrouter.json",
  });

  const dir = tempDir();
  try {
    const freshIso = new Date(NOW - 5 * 60_000).toISOString();
    const staleIso = new Date(NOW - 45 * 60_000).toISOString();

    writeFileSync(join(dir, "claude.json"), JSON.stringify({ ready: true, limits: [{ percent: 0.2 }], updatedAt: freshIso }));
    writeFileSync(join(dir, "codex.json"), JSON.stringify({ ready: true, limits: [{ percent: 0.3 }], updatedAt: freshIso }));
    writeFileSync(join(dir, "agy.json"), JSON.stringify({ ready: true, limits: [{ percent: 0.4 }], updatedAt: freshIso }));
    writeFileSync(join(dir, "copilot.json"), JSON.stringify({ ready: true, limits: [{ percent: 0.5 }], updatedAt: freshIso }));
    writeFileSync(join(dir, "opencode.json"), JSON.stringify({ ready: true, balance: { remaining: 12.5 }, updatedAt: freshIso }));
    writeFileSync(join(dir, "openrouter.json"), JSON.stringify({ ready: true, spend: { amount: 4.25, cap: 0 }, updatedAt: freshIso }));

    const inspected = inspectNativeRecords(dir, { now: NOW });
    assert.deepEqual(
      [...inspected.hasLimits].sort(),
      ["antigravity", "claude", "codex", "copilot", "opencode-go", "openrouter"],
    );
    assert.deepEqual(
      [...preSkippedFamilies({}, dir, { inspected })].sort(),
      ["antigravity", "claude", "codex", "copilot", "opencode-go", "openrouter"],
    );

    // Stale agy.json does not suppress antigravity, and unready openrouter.json does not suppress openrouter.
    writeFileSync(join(dir, "agy.json"), JSON.stringify({ ready: true, limits: [{ percent: 0.4 }], updatedAt: staleIso }));
    writeFileSync(join(dir, "openrouter.json"), JSON.stringify({ ready: false, spend: { amount: 4.25 }, updatedAt: freshIso }));
    const partial = inspectNativeRecords(dir, { now: NOW });
    assert.equal(partial.hasLimits.has("antigravity"), false);
    assert.equal(partial.hasLimits.has("openrouter"), false);
    assert.deepEqual(
      [...skippedFamilies({}, dir, [], partial)].sort(),
      ["claude", "codex", "copilot", "opencode-go"],
    );

    // PI_QUOTA_OMARCHY_ALL=1 and options.includeNative bypass native deduplication.
    assert.deepEqual([...preSkippedFamilies({ PI_QUOTA_OMARCHY_ALL: "1" }, dir, { inspected })], []);
    assert.deepEqual([...preSkippedFamilies({}, dir, { inspected, includeNative: true })], []);
    assert.deepEqual([...skippedFamilies({ PI_QUOTA_OMARCHY_ALL: "true" }, dir, [], inspected)], []);
    assert.deepEqual([...skippedFamilies({}, dir, [], inspected, { includeNative: true })], []);

    const report = {
      providers: [
        provider({ family: "claude" }),
        provider({ family: "antigravity", label: "Antigravity (Pi)" }),
        provider({ family: "openrouter", label: "OpenRouter (Pi)" }),
      ],
    };
    const code = await runOmarchyCommand({
      load: async () => /** @type {any} */ (report),
      dir,
      env: {},
      inspected,
      includeNative: true,
      quiet: true,
    });
    assert.equal(code, 0);
    assert.equal(existsSync(join(dir, "pi-claude.json")), true);
    assert.equal(existsSync(join(dir, "pi-antigravity.json")), true);
    assert.equal(existsSync(join(dir, "pi-openrouter.json")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Omarchy 4 record emits limitsStale, limitsFetchedAt, spend, and supports spend-only healthy records", () => {
  const sticky = buildRecord(
    provider({
      provenance: "sticky-cache",
      staleAgeSec: 300,
      updatedAt: "2026-10-04T05:00:00.000Z",
    }),
    { now: NOW },
  );
  assert.equal(sticky.record.limitsStale, true);
  assert.equal(sticky.record.limitsFetchedAt, NOW - 300_000);

  // Real mergeLastGood output preserves original updatedAt (T0) alongside staleAgeSec = (now - T0) / 1000;
  // buildRecord must not double-subtract staleAgeSec from updatedAt.
  const stickyReal = buildRecord(
    provider({
      provenance: "sticky-cache",
      staleAgeSec: 1800,
      updatedAt: new Date(NOW - 1_800_000).toISOString(),
    }),
    { now: NOW },
  );
  assert.equal(stickyReal.record.limitsStale, true);
  assert.equal(stickyReal.record.limitsFetchedAt, NOW - 1_800_000);

  const failed = buildRecord(
    provider({ ok: false, windows: [], error: "HTTP 503" }),
    { now: NOW },
  );
  assert.equal(failed.record.limitsStale, false);
  assert.equal(failed.record.limitsFetchedAt, 0);

  // Healthy spend-only provider (0 limits) is ready: true with Omarchy 4 spend payload.
  const spendOnly = buildRecord(
    provider({
      family: "openrouter",
      label: "OpenRouter (Pi)",
      windows: [],
      spend: { amount: 14.75, cap: 50, currency: "USD" },
    }),
    { now: NOW },
  );
  assert.equal(spendOnly.record.ready, true);
  assert.deepEqual(spendOnly.record.limits, []);
  assert.deepEqual(spendOnly.record.spend, {
    amount: 14.75,
    cap: 50,
    currency: "USD",
    days: [],
    through: "2026-10-04",
    utc: true,
    estimated: false,
  });

  // Uncapped spend emits cap: 0.
  const uncapped = buildRecord(
    provider({
      family: "openrouter",
      label: "OpenRouter (Pi)",
      windows: [],
      spend: { amount: 3.5, cap: null, currency: "USD" },
    }),
    { now: NOW },
  );
  assert.equal(uncapped.record.ready, true);
  assert.equal(uncapped.record.spend.cap, 0);
});

test("buildRecords emits Omarchy 4 accounts[] for multi-account families without leaking emails or tokens", () => {
  const report = {
    providers: [
      provider({
        family: "antigravity",
        label: "Antigravity (agy CLI)",
        account: "alice@example.com",
        plan: "pro",
        sourceKind: "agy-cli",
        provenance: "cli-usage",
        windows: [{ id: "5h", label: "5h window", usedPercent: 15, remainingPercent: 85, resetsAt: "2026-10-04T10:00:00.000Z" }],
      }),
      provider({
        family: "antigravity",
        label: "Antigravity (Pi)",
        account: "bob@example.com",
        plan: "free",
        sourceKind: "pi",
        provenance: "sticky-cache",
        staleAgeSec: 120,
        windows: [{ id: "5h", label: "5h window", usedPercent: 60, remainingPercent: 40, resetsAt: "2026-10-04T10:00:00.000Z" }],
      }),
    ],
  };

  const records = buildRecords(/** @type {any} */ (report), { now: NOW });
  assert.equal(records.length, 1);
  assert.equal(records[0].id, "pi-antigravity");
  assert.equal(records[0].record.ready, true);
  assert.ok(Array.isArray(records[0].record.accounts));
  assert.equal(records[0].record.accounts.length, 2);

  const [first, second] = records[0].record.accounts;
  assert.equal(first.id, "agy-cli");
  assert.equal(first.name, "Antigravity (agy CLI)");
  assert.equal(first.plan, "pro");
  assert.equal(first.tierLabel, "pro");
  assert.equal(first.stale, false);
  assert.equal(first.fetchedAt, NOW);
  assert.equal(first.limits[0].percent, 0.15);
  assert.equal(first.usageStatusText, "");
  assert.equal(first.authHelpText, "");

  assert.equal(second.id, "pi");
  assert.equal(second.name, "Antigravity (Pi)");
  assert.equal(second.plan, "free");
  assert.equal(second.tierLabel, "free");
  assert.equal(second.stale, true);
  assert.equal(second.fetchedAt, NOW - 120_000);
  assert.equal(second.limits[0].percent, 0.6);

  const serialized = JSON.stringify(records);
  assert.equal(serialized.includes("alice@example.com"), false);
  assert.equal(serialized.includes("bob@example.com"), false);
});

test("JD3-I02: publishRecords masks limitsFetchedAt and accounts[].fetchedAt, and buildRecord eliminates sticky ±500ms jitter", () => {
  const dir = tempDir();
  try {
    // 1. Real mergeLastGood sticky record preserves T0 in updatedAt; buildRecord prefers exact updatedAtMs (< now - 1000) with zero ±500ms jitter.
    const t0 = NOW - 1_800_000;
    const stickyA = buildRecord(
      provider({ provenance: "sticky-cache", staleAgeSec: 1800, updatedAt: new Date(t0).toISOString() }),
      { now: NOW },
    );
    const stickyB = buildRecord(
      provider({ provenance: "sticky-cache", staleAgeSec: 1800, updatedAt: new Date(t0).toISOString() }),
      { now: NOW + 450 },
    );
    assert.equal(stickyA.record.limitsFetchedAt, t0);
    assert.equal(stickyB.record.limitsFetchedAt, t0, "exact updatedAtMs eliminates integer-second ±500ms jitter");

    // 2. Multi-account record republished with advanced updatedAt + accounts[].fetchedAt does not rewrite file on disk.
    const multiFirst = buildRecords(
      /** @type {any} */ ({
        providers: [
          provider({ family: "antigravity", label: "Antigravity (agy CLI)", sourceKind: "agy-cli", updatedAt: new Date(NOW).toISOString() }),
          provider({ family: "antigravity", label: "Antigravity (Pi)", sourceKind: "pi", updatedAt: new Date(NOW).toISOString() }),
        ],
      }),
      { now: NOW },
    );
    publishRecords(multiFirst, { dir });
    const target = join(dir, "pi-antigravity.json");
    const contentBefore = readFileSync(target, "utf-8");

    const multiLater = buildRecords(
      /** @type {any} */ ({
        providers: [
          provider({ family: "antigravity", label: "Antigravity (agy CLI)", sourceKind: "agy-cli", updatedAt: new Date(NOW + 600_000).toISOString() }),
          provider({ family: "antigravity", label: "Antigravity (Pi)", sourceKind: "pi", updatedAt: new Date(NOW + 600_000).toISOString() }),
        ],
      }),
      { now: NOW + 600_000 },
    );
    publishRecords(multiLater, { dir });
    assert.equal(readFileSync(target, "utf-8"), contentBefore, "unchanged multi-account record must not be rewritten");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD3-I08: recordName applies (Pi) disambiguation to all 6 native Omarchy 4 families when nativeFamilies includes them", () => {
  const allNative = new Set(["claude", "codex", "antigravity", "copilot", "opencode-go", "openrouter"]);
  const cases = [
    ["claude", "Claude (Pi)", "Claude", "Claude (Pi)"],
    ["codex", "Codex (Pi)", "Codex", "Codex (Pi)"],
    ["antigravity", "Antigravity (Pi)", "Agy", "Agy (Pi)"],
    ["copilot", "GitHub Copilot (Pi)", "Copilot", "Copilot (Pi)"],
    ["opencode-go", "OpenCode Go (Pi)", "OP-Go", "OP-Go (Pi)"],
    ["openrouter", "OpenRouter (Pi)", "OpenRouter", "OpenRouter (Pi)"],
  ];
  for (const [family, label, bareExpected, disambiguatedExpected] of cases) {
    const bare = buildRecord(provider({ family, label }), { now: NOW });
    assert.equal(bare.record.name, bareExpected, `${family} without native record keeps bare short name`);
    const disambiguated = buildRecord(provider({ family, label }), { now: NOW, nativeFamilies: allNative });
    assert.equal(disambiguated.record.name, disambiguatedExpected, `${family} with native record gets (Pi) suffix`);
  }
});

test("buildRecord and buildRecords pass sanitized resetCredits through to Omarchy 4 records and accounts[]", () => {
  const withCredits = buildRecord(
    provider({
      family: "codex",
      label: "Codex (Pi)",
      resetCredits: {
        available: 2,
        nextExpiresAt: "2026-10-20T00:00:00Z",
        expirations: ["2026-10-20T00:00:00Z", "invalid-secret-alice@example.com"],
        leaked: "sk-secret",
      },
    }),
    { now: NOW },
  );
  assert.deepEqual(withCredits.record.resetCredits, {
    available: 2,
    nextExpiresAt: "2026-10-20T00:00:00.000Z",
    expirations: ["2026-10-20T00:00:00.000Z"],
  });
  assert.equal(JSON.stringify(withCredits.record).includes("alice@example.com"), false);

  const zeroCredits = buildRecord(
    provider({
      family: "codex",
      label: "Codex (Pi)",
      resetCredits: { available: 0, nextExpiresAt: null, expirations: [] },
    }),
    { now: NOW },
  );
  assert.equal("resetCredits" in zeroCredits.record, false);

  const multi = buildRecords(
    /** @type {any} */ ({
      providers: [
        provider({
          family: "codex",
          label: "Codex (CLI)",
          sourceKind: "codex-cli",
          resetCredits: { available: 1, nextExpiresAt: "2026-10-15T00:00:00.000Z", expirations: ["2026-10-15T00:00:00.000Z"] },
        }),
        provider({
          family: "codex",
          label: "Codex (Pi)",
          sourceKind: "pi",
        }),
      ],
    }),
    { now: NOW },
  );
  assert.equal(multi[0].record.resetCredits.available, 1);
  assert.equal(multi[0].record.accounts[0].resetCredits.available, 1);
  assert.equal("resetCredits" in multi[0].record.accounts[1], false);
});

test("JD4-I05: extractResetCredits rejects boolean available: true while preserving numeric available counts", () => {
  const boolCredits = buildRecord(
    provider({
      family: "codex",
      label: "Codex (Pi)",
      resetCredits: /** @type {any} */ ({
        available: true,
        nextExpiresAt: "2026-10-20T00:00:00.000Z",
        expirations: ["2026-10-20T00:00:00.000Z"],
      }),
    }),
    { now: NOW },
  );
  assert.equal("resetCredits" in boolCredits.record, false);

  const numericCredits = buildRecord(
    provider({
      family: "codex",
      label: "Codex (Pi)",
      resetCredits: {
        available: 2,
        nextExpiresAt: "2026-10-20T00:00:00.000Z",
        expirations: ["2026-10-20T00:00:00.000Z"],
      },
    }),
    { now: NOW },
  );
  assert.equal(numericCredits.record.resetCredits?.available, 2);
});

test("syncOmarchyAssets sets 0700 state dir, 0600 stamp, atomic additive wx SVG safety, and skips stamp on plugin error", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-quota-omarchy-perms-"));
  const home = join(root, "home");
  const assetsDir = join(root, "assets");
  const pluginsDir = join(home, ".config", "omarchy", "plugins");
  const goodPlugin = join(pluginsDir, "omarchy.agents");
  const goodAssets = join(goodPlugin, "assets");
  const badPlugin = join(pluginsDir, "zzz.agents");
  const badAssets = join(badPlugin, "assets");
  try {
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(goodAssets, { recursive: true });
    writeFileSync(join(assetsDir, "claude.svg"), "<svg>bundled-claude</svg>");
    writeFileSync(join(assetsDir, "openrouter.svg"), "<svg>bundled-openrouter</svg>");
    writeFileSync(join(goodPlugin, "manifest.json"), JSON.stringify({ id: "omarchy.agents", name: "Agents" }));
    // Pre-existing non-prefixed SVG must never be overwritten (atomic `wx` + EEXIST).
    writeFileSync(join(goodAssets, "claude.svg"), "<svg>native-omarchy-claude</svg>");

    const copied = syncOmarchyAssets({ home, env: {}, assetsDir });
    assert.equal(readFileSync(join(goodAssets, "claude.svg"), "utf-8"), "<svg>native-omarchy-claude</svg>");
    assert.equal(readFileSync(join(goodAssets, "openrouter.svg"), "utf-8"), "<svg>bundled-openrouter</svg>");
    assert.equal(readFileSync(join(goodAssets, "pi-claude.svg"), "utf-8"), "<svg>bundled-claude</svg>");
    assert.ok(!copied.includes(join(goodAssets, "claude.svg")));
    assert.ok(copied.includes(join(goodAssets, "openrouter.svg")));

    const stateDir = join(home, ".local", "state", "pi-quota");
    const stampPath = join(stateDir, "omarchy-assets-sync.json");
    assert.equal(existsSync(stampPath), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(stateDir).mode & 0o777, 0o700, "state dir must be 0700");
      assert.equal(statSync(stampPath).mode & 0o777, 0o600, "omarchy-assets-sync.json must be 0600");
    }

    // If a plugin directory fails to write (non-root read-only dir), skip writing the stamp so future ticks retry.
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      rmSync(stampPath, { force: true });
      mkdirSync(badAssets, { recursive: true });
      writeFileSync(join(badPlugin, "manifest.json"), JSON.stringify({ id: "zzz.agents", name: "Agents" }));
      chmodSync(badAssets, 0o500);
      try {
        syncOmarchyAssets({ home, env: {}, assetsDir });
        assert.equal(existsSync(stampPath), false, "partial plugin error must skip writing omarchy-assets-sync.json");
      } finally {
        chmodSync(badAssets, 0o700);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("L4-5 & P4-3: resolveOmarchyDir honors env.HOME, syncOmarchyAssets honors XDG_CONFIG_HOME, and prune: false skips SVG sync", () => {
  const root = tempDir();
  try {
    const customHome = join(root, "custom-home");
    const customConfig = join(root, "custom-config");
    const assetsDir = join(root, "bundled-assets");
    const pluginDir = join(customConfig, "omarchy", "plugins", "omarchy.agents");

    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(assetsDir, "claude.svg"), "<svg>v1</svg>");
    writeFileSync(join(pluginDir, "manifest.json"), JSON.stringify({ id: "omarchy.agents", name: "Agents" }));

    assert.equal(
      resolveOmarchyDir({ env: { HOME: customHome } }),
      join(customHome, ".local", "state", "omarchy", "agents", "usage"),
      "resolveOmarchyDir must fall back to env.HOME instead of host homedir()",
    );

    const copied = syncOmarchyAssets({
      env: { HOME: customHome, XDG_CONFIG_HOME: customConfig },
      assetsDir,
    });
    assert.ok(copied.includes(join(pluginDir, "assets", "pi-claude.svg")));
    assert.equal(existsSync(join(pluginDir, "assets", "claude.svg")), true);

    // Explicit options.home still takes precedence over ambient process.env.XDG_CONFIG_HOME.
    const prevXdgConfig = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(root, "ambient-config");
    try {
      const homePlugins = join(customHome, ".config", "omarchy", "plugins", "omarchy.agents");
      mkdirSync(homePlugins, { recursive: true });
      writeFileSync(join(homePlugins, "manifest.json"), JSON.stringify({ id: "omarchy.agents", name: "Agents" }));
      const homeCopied = syncOmarchyAssets({ home: customHome, assetsDir });
      assert.ok(homeCopied.includes(join(homePlugins, "assets", "pi-claude.svg")));
    } finally {
      if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    }

    // publishRecords with prune: false skips syncOmarchyAssets on incremental single-family turns.
    const incHome = join(root, "inc-home");
    const incPlugin = join(incHome, ".config", "omarchy", "plugins", "omarchy.agents");
    mkdirSync(incPlugin, { recursive: true });
    writeFileSync(join(incPlugin, "manifest.json"), JSON.stringify({ id: "omarchy.agents", name: "Agents" }));
    const records = buildRecords(/** @type {any} */ ({ providers: [provider()] }), { now: NOW });
    publishRecords(records, { home: incHome, env: {}, prune: false });
    assert.equal(
      existsSync(join(incPlugin, "assets")),
      false,
      "incremental prune: false publish must skip syncOmarchyAssets",
    );
    publishRecords(records, { home: incHome, env: {}, prune: true });
    assert.equal(
      existsSync(join(incPlugin, "assets", "pi-claude.svg")),
      true,
      "full publish (prune: true) must sync provider SVGs",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


/**
 * Engine, cache and Moshi-artifact tests.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { collectQuota, enabledFamilies } from "../src/engine.js";
import { fetchQuota as fetchCodex } from "../src/providers/codex.js";
import { backoffKey, backoffState, clearBackoff, createBackoffSnapshot, readBackoff, recordBackoff, resolveBackoffDir, resolveBackoffPath } from "../src/providers/backoff.js";
import { computeWindowPace, humanReset, inferWindowSeconds, parseReset, parseResetSeconds, windowFromSeconds, windowRank } from "../src/model.js";
import { clearCache, readCache, withCache, writeCache } from "../src/cache.js";
import { parseAgyStatusline, parseClaudeStatusline, writeStatuslineSnapshot } from "../src/statusline/ingest.js";
import {
  agyUsageBody,
  antigravityUsageBody,
  claudeUsageBody,
  codexUsageBody,
  githubActionsSummaryBody,
  githubActionsUsageBody,
  jsonResponse,
  routedFetch,
} from "./helpers.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-auth.json", import.meta.url));
const NOW = 1_800_000_000_000;

function fullRoutes() {
  return routedFetch([
    ["api.anthropic.com", () => jsonResponse(claudeUsageBody())],
    ["chatgpt.com", () => jsonResponse(codexUsageBody())],
    ["cloudcode", () => jsonResponse(antigravityUsageBody())],
    ["opencode.ai/zen", () => jsonResponse({ object: "list", data: [{ id: "m1" }, { id: "m2" }] })],
  ]);
}

test("collectQuota reports all five registered families when GitHub Actions is enabled", async () => {
  const { fetchFn } = fullRoutes();
  const runCommand = (_command, args) => {
    const path = args.at(-1);
    const body = path.startsWith("/orgs/")
      ? { login: "KoralisSoft", plan: { name: "free" } }
      : path.includes("/usage/summary")
        ? githubActionsSummaryBody()
        : githubActionsUsageBody();
    return { status: 0, stdout: JSON.stringify(body), stderr: "", error: null };
  };
  const report = await collectQuota({
    paths: [FIXTURE],
    claudeCodePaths: [],
    now: NOW,
    fetchFn,
    runCommand,
    env: { PI_QUOTA_GITHUB_ACTIONS: "1", PI_QUOTA_GITHUB_ORG: "KoralisSoft", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    stores: [],
    allowBrowser: false,
  });

  assert.deepEqual(Object.keys(report.byFamily).sort(), ["antigravity", "claude", "codex", "github-actions", "opencode-go"]);
  assert.equal(report.readOnly, true);
  assert.equal(report.schemaVersion, 1);

  const byFamily = Object.fromEntries(report.providers.map((provider) => [provider.family, provider]));
  assert.equal(byFamily.claude.ok, true);
  assert.equal(byFamily.codex.ok, true);
  assert.equal(byFamily.codex.plan, "plus");
  assert.equal(byFamily.antigravity.ok, true);
  assert.equal(byFamily["opencode-go"].ok, false);
  assert.match(byFamily["opencode-go"].error ?? "", /piquota auth opencode/);
  assert.equal(byFamily["github-actions"].ok, true);
});

test("collectQuota marks a family with no credential as degraded, not missing", async () => {
  const { fetchFn } = fullRoutes();
  const report = await collectQuota({ paths: [FIXTURE], claudeCodePaths: [], now: NOW, fetchFn, families: ["claude", "grok"], env: {}, stores: [], allowBrowser: false });
  assert.equal(report.providers.length, 2);
  const grok = report.providers.find((provider) => provider.family === "grok");
  assert.ok(grok);
  assert.equal(grok.ok, false);
  assert.match(grok.error ?? "", /no grok credential/);
});

test("collectQuota provides actionable diagnosis when Pi store has openai API instead of openai-codex", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-openai-"));
  const authPath = join(dir, "auth.json");
  writeFileSync(authPath, JSON.stringify({
    openai: { type: "oauth", access: "fake-access" }
  }));

  const report = await collectQuota({ paths: [authPath], claudeCodePaths: [], now: NOW, families: ["codex"], env: {}, stores: [], allowBrowser: false });
  assert.equal(report.providers.length, 1);
  assert.equal(report.providers[0].family, "codex");
  assert.equal(report.providers[0].notConfigured, true);
  assert.match(report.providers[0].error ?? "", /found 'openai' API; run \/login openai-codex in Pi/);

  writeFileSync(authPath, JSON.stringify({
    openai: { type: "oauth", access: "fake-access", clientId: "dyn-1", scopes: ["chatgpt.tokens.use.direct"] },
    "github-copilot": { type: "oauth", refresh: "ghu_FAKE_TOKEN", access: "tid=1" },
    openrouter: { type: "api_key", key: "sk-or-fake" },
  }));
  const { fetchFn } = routedFetch([
    [
      "api.github.com/copilot_internal/user",
      () =>
        jsonResponse({
          copilot_plan: "individual_pro",
          quota_reset_date: "2028-02-01T00:00:00.000Z",
          quota_snapshots: {
            premium_interactions: { entitlement: 300, remaining: 210, percent_remaining: 70 },
          },
        }),
    ],
    [
      "openrouter.ai/api/v1/key",
      () =>
        jsonResponse({
          data: { label: "or-main", limit: 20, limit_remaining: 15, usage: 5, is_free_tier: false },
        }),
    ],
  ]);
  const chatGptReport = await collectQuota({ paths: [authPath], claudeCodePaths: [], now: NOW, fetchFn, env: {}, stores: [], allowBrowser: false });
  const codexEntry = chatGptReport.providers.find((p) => p.family === "codex");
  assert.match(codexEntry?.error ?? "", /Sign in with ChatGPT OAuth without wham\/usage claims/);
  const copilotEntry = chatGptReport.providers.find((p) => p.family === "copilot");
  assert.equal(copilotEntry?.ok, true, "auto-discovers github-copilot from auth.json");
  assert.equal(copilotEntry?.windows[0]?.usedPercent, 30);
  const openrouterEntry = chatGptReport.providers.find((p) => p.family === "openrouter");
  assert.equal(openrouterEntry?.ok, true, "auto-discovers openrouter from auth.json");
  assert.equal(openrouterEntry?.windows[0]?.usedPercent, 25);
});

test("a crashing provider degrades instead of taking the report down", async () => {
  const fetchFn = /** @type {typeof fetch} */ (async () => {
    throw new Error("socket exploded");
  });
  const report = await collectQuota({ paths: [FIXTURE], claudeCodePaths: [], now: NOW, fetchFn, families: ["codex"], env: {}, stores: [], allowBrowser: false });
  assert.equal(report.providers.length, 1);
  assert.equal(report.providers[0].ok, false);
});

test("the normalized report never contains token material", async () => {
  const { fetchFn } = fullRoutes();
  const githubSecret = "ghp_FAKE_ENGINE_GITHUB_TOKEN_0123456789";
  const runCommand = (_command, args) => {
    const path = args.at(-1);
    const body = path.includes("/usage/summary")
      ? { ...githubActionsSummaryBody(), debugToken: githubSecret }
      : githubActionsUsageBody([
          { product: "actions", sku: "actions_linux", quantity: 52, unitType: "minutes", repositoryName: githubSecret },
        ]);
    return { status: 0, stdout: JSON.stringify(body), stderr: "", error: null };
  };
  const report = await collectQuota({
    paths: [FIXTURE],
    claudeCodePaths: [],
    now: NOW,
    fetchFn,
    runCommand,
    env: {
      PI_QUOTA_GITHUB_ACTIONS: "on",
      PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000",
      GITHUB_TOKEN: githubSecret,
    },
    stores: [],
    allowBrowser: false,
  });
  const serialized = JSON.stringify(report);
  for (const secret of ["sk-ant-oat01", "ya29.", "1//FAKE", "rt.1.FAKE", "sk-FAKE-zen", "fixture-signature", githubSecret]) {
    assert.equal(serialized.includes(secret), false, `report leaked ${secret}`);
  }
});

test("cache round-trips, respects the TTL and stores no secrets", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-quota-cache-"));
  const path = join(directory, "usage.json");
  const { fetchFn } = fullRoutes();
  const report = await collectQuota({ paths: [FIXTURE], claudeCodePaths: [], now: NOW, fetchFn, env: {}, stores: [], allowBrowser: false });

  assert.equal(writeCache(report, { path, now: NOW }).ok, true);
  const hit = readCache({ path, now: NOW + 1000, ttlMs: 60_000 });
  assert.ok(hit);
  assert.equal(hit.report.providers.length, report.providers.length);

  assert.equal(readCache({ path, now: NOW + 61_000, ttlMs: 60_000 }), null);

  const raw = readFileSync(path, "utf-8");
  assert.equal(raw.includes("sk-ant-oat01"), false);
  assert.equal(raw.includes("fixture-signature"), false);
  assert.equal(clearCache({ path }).removed, true);
  assert.equal(readCache({ path }), null);
});

test("withCache refreshes once and then serves the cached copy", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-quota-cache-"));
  const path = join(directory, "usage.json");
  const { fetchFn } = fullRoutes();
  let loads = 0;
  const loader = async () => {
    loads += 1;
    return collectQuota({ paths: [FIXTURE], claudeCodePaths: [], now: NOW, fetchFn, env: {}, stores: [], allowBrowser: false });
  };

  const first = await withCache({ path, now: NOW, ttlMs: 60_000 }, loader);
  assert.equal(first.cached, false);
  const second = await withCache({ path, now: NOW + 5000, ttlMs: 60_000 }, loader);
  assert.equal(second.cached, true);
  assert.equal(loads, 1);
  const third = await withCache({ path, now: NOW + 5000, ttlMs: 60_000, force: true }, loader);
  assert.equal(third.cached, false);
  assert.equal(loads, 2);
});

test("withCache merges a partial family query without poisoning the full cache", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-quota-cache-partial-"));
  const path = join(directory, "usage.json");
  const { fetchFn } = fullRoutes();

  const fullReport = await collectQuota({ paths: [FIXTURE], claudeCodePaths: [], now: NOW, fetchFn, env: {}, stores: [], allowBrowser: false });
  writeCache(fullReport, { path, now: NOW });
  assert.equal(readCache({ path, now: NOW }).report.providers.length, 4);

  const partial = await withCache(
    { path, now: NOW + 1000, ttlMs: 60_000, families: ["codex"] },
    async () => collectQuota({ paths: [FIXTURE], claudeCodePaths: [], families: ["codex"], now: NOW + 1000, fetchFn, env: {}, stores: [], allowBrowser: false }),
  );
  assert.deepEqual(partial.report.providers.map((p) => p.family), ["codex"]);

  const cachedFull = readCache({ path, now: NOW + 1000 });
  assert.equal(cachedFull.report.providers.length, 4);
  assert.deepEqual(Object.keys(cachedFull.report.byFamily).sort(), ["antigravity", "claude", "codex", "opencode-go"]);
});

test("the terminal surface also shows last known values while a provider is throttled", async () => {
  const { mergeLastGood } = await import("../src/sticky.js");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cli-lastgood-"));
  const NOW = 1_800_000_000_000;

  const healthy = {
    engine: "pi-quota", schemaVersion: 1, readOnly: true, generatedAt: new Date(NOW).toISOString(),
    sources: [], warnings: [],
    providers: [{ family: "claude", label: "Claude (Pi)", account: "fixture@example.com", plan: null,
      windows: [{ id: "5h", label: "5h window", usedPercent: 4, remainingPercent: 96, resetsAt: null,
        resetsInSec: 3600, windowSeconds: null, note: null }],
      error: null, ok: true, updatedAt: new Date(NOW).toISOString(), source: "/tmp/auth.json", expiresInMin: 60 }],
    byFamily: {},
  };
  healthy.byFamily = { claude: healthy.providers };

  mergeLastGood(healthy, { env: {}, home: dir, now: NOW });

  const throttled = {
    ...healthy,
    providers: [{ ...healthy.providers[0], ok: false, windows: [], error: "backing off after a throttle: next attempt in 120s" }],
  };
  throttled.byFamily = { claude: throttled.providers };

  const { report } = mergeLastGood(throttled, { env: {}, home: dir, now: NOW + 60_000 });
  assert.equal(report.providers[0].ok, true, "the terminal must not show n/a while merely throttled");
  assert.equal(report.providers[0].windows[0].remainingPercent, 96);
  assert.match(report.providers[0].note ?? "", /last known values, 1 min old/);
});

test("the Claude Code CLI source wins over Pi's own anthropic entry when both exist", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-src-"));
  const usersRoot = join(home, "no-windows-profiles");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-FAKE-claude-code", expiresAt: NOW + 3_600_000, subscriptionType: "max" } }),
  );

  const { fetchFn, calls } = fullRoutes();
  const report = await collectQuota({ paths: [FIXTURE], now: NOW, fetchFn, families: ["claude"], env: {}, home, usersRoot, stores: [], allowBrowser: false });

  const claude = report.providers[0];
  assert.equal(claude.ok, true);
  assert.equal(claude.sourceKind, "claude-code");
  assert.equal(claude.plan, "max");
  assert.equal(claude.label, "Claude (Pi)", "the label never reveals which source was used");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-ant-oat01-FAKE-claude-code");
});

test("with no Claude Code store, Pi's own anthropic entry is used", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-src-"));
  const usersRoot = join(home, "no-windows-profiles");
  const { fetchFn, calls } = fullRoutes();
  const report = await collectQuota({ paths: [FIXTURE], now: NOW, fetchFn, families: ["claude"], env: {}, home, usersRoot, stores: [], allowBrowser: false });

  const claude = report.providers[0];
  assert.equal(claude.ok, true);
  assert.equal(claude.sourceKind, "pi");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-ant-oat01-FAKE-access-for-fixtures-only");
});

test("claude auto mode prefers fresh Pi over expired Claude Code, while pinned claude-code keeps expired token", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-src-"));
  const usersRoot = join(home, "no-windows-profiles");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-FAKE-expired", expiresAt: NOW - 60_000, subscriptionType: "pro" } }),
  );

  // In auto mode, fresh Pi is promoted over expired Claude Code.
  const autoRoutes = fullRoutes();
  const autoReport = await collectQuota({
    paths: [FIXTURE],
    now: NOW,
    fetchFn: autoRoutes.fetchFn,
    families: ["claude"],
    env: {},
    home,
    usersRoot,
    stores: [],
    allowBrowser: false,
  });
  assert.equal(autoReport.providers[0].ok, true);
  assert.equal(autoReport.providers[0].sourceKind, "pi");
  assert.equal(autoReport.claudeSource.mode, "pi");
  assert.equal(autoRoutes.calls[0].init.headers.Authorization, "Bearer sk-ant-oat01-FAKE-access-for-fixtures-only");

  // When pinned to claude-code, the expired Claude Code token is still tried and warned.
  const pinnedRoutes = fullRoutes();
  const pinnedReport = await collectQuota({
    paths: [FIXTURE],
    now: NOW,
    fetchFn: pinnedRoutes.fetchFn,
    families: ["claude"],
    env: { PI_QUOTA_CLAUDE_SOURCE: "claude-code" },
    home,
    usersRoot,
    stores: [],
    allowBrowser: false,
  });
  assert.equal(pinnedReport.providers[0].sourceKind, "claude-code", "pinned source is the only one tried");
  assert.equal(pinnedRoutes.calls[0].init.headers.Authorization, "Bearer sk-ant-oat01-FAKE-expired");
  assert.ok(pinnedReport.warnings.some((warning) => /claude: the Claude Code token expired/.test(warning)));
});

test("PI_QUOTA_CLAUDE_SOURCE=pi overrides the default preference", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-src-"));
  const usersRoot = join(home, "no-windows-profiles");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-FAKE-claude-code", expiresAt: NOW + 3_600_000 } }),
  );

  const { fetchFn, calls } = fullRoutes();
  const report = await collectQuota({
    paths: [FIXTURE], now: NOW, fetchFn, families: ["claude"], env: { PI_QUOTA_CLAUDE_SOURCE: "pi" }, home, usersRoot, stores: [], allowBrowser: false,
  });

  assert.equal(report.providers[0].sourceKind, "pi");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-ant-oat01-FAKE-access-for-fixtures-only");
});

test("PI_QUOTA_CLAUDE_SOURCE=claude-code never falls back to the Pi store", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-src-"));
  const usersRoot = join(home, "no-windows-profiles");
  const { fetchFn, calls } = fullRoutes();
  const report = await collectQuota({
    paths: [FIXTURE], now: NOW, fetchFn, families: ["claude"], env: { PI_QUOTA_CLAUDE_SOURCE: "claude-code" }, home, usersRoot, stores: [], allowBrowser: false,
  });

  assert.equal(report.providers[0].ok, false);
  assert.equal(calls.length, 0, "no request is made when the requested source is missing");
  assert.match(report.providers[0].error, /Claude Code/);
});

test("neither Claude source configured degrades as not-configured, not as a failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-src-"));
  const usersRoot = join(home, "no-windows-profiles");
  const emptyStore = join(home, "empty-auth.json");
  writeFileSync(emptyStore, "{}");

  const { fetchFn } = fullRoutes();
  const report = await collectQuota({ paths: [emptyStore], claudeCodePaths: [], now: NOW, fetchFn, families: ["claude"], env: {}, home, usersRoot, stores: [], allowBrowser: false });

  const claude = report.providers[0];
  assert.equal(claude.ok, false);
  assert.equal(claude.notConfigured, true);
  assert.match(claude.error, /no claude credential/);
});

test("warnings from parallel provider fetches are deterministically ordered by families", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-warn-order-"));
  const fetchFn = /** @type {typeof fetch} */ (async (url) => {
    const urlStr = String(url);
    if (urlStr.includes("anthropic")) {
      await new Promise((r) => setTimeout(r, 20));
      return jsonResponse({}, { status: 429, headers: { "retry-after": "60" } });
    }
    if (urlStr.includes("chatgpt")) {
      await new Promise((r) => setTimeout(r, 5));
      return jsonResponse({}, { status: 429, headers: { "retry-after": "60" } });
    }
    return jsonResponse({});
  });

  const report = await collectQuota({
    paths: [FIXTURE],
    claudeCodePaths: [],
    now: NOW,
    fetchFn,
    families: ["claude", "codex"],
    env: {},
    home,
    stores: [],
    allowBrowser: false,
  });

  const throttledWarnings = report.warnings.filter((w) => w.includes("throttled upstream"));
  assert.equal(throttledWarnings.length, 2);
  assert.ok(throttledWarnings[0].startsWith("claude:"));
  assert.ok(throttledWarnings[1].startsWith("codex:"));
});

test("collectQuota falls back to ~/.codex/auth.json read-only when Pi store lacks openai-codex", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-codex-cli-"));
  const piStore = join(home, "pi-auth.json");
  const codexStore = join(home, "codex-auth.json");
  writeFileSync(piStore, JSON.stringify({ openai: { type: "oauth", access: "eyJ.direct.sig", clientId: "app_123" } }));
  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(NOW / 1000) + 3600,
      "https://api.openai.com/profile": { email: "cli-user@example.com" },
      "https://api.openai.com/auth": { chatgpt_account_id: "acc-cli-999", chatgpt_plan_type: "plus" },
    }),
  ).toString("base64url");
  writeFileSync(
    codexStore,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: `${header}.${payload}.sig`,
        refresh_token: "rt_secret_never_load",
        account_id: "acc-cli-999",
      },
    }),
  );

  const { fetchFn } = fullRoutes();
  const report = await collectQuota({
    paths: [piStore],
    codexAuthPath: codexStore,
    claudeCodePaths: [],
    now: NOW,
    fetchFn,
    families: ["codex"],
    env: {},
    home,
    stores: [],
    allowBrowser: false,
  });

  const codex = report.providers[0];
  assert.equal(codex.ok, true);
  assert.equal(codex.sourceKind, "codex-cli");
  assert.equal(codex.plan, "plus");
  assert.equal(JSON.stringify(report).includes("rt_secret_never_load"), false);
});

test("antigravity falls back to the agy CLI when the Pi store has no antigravity entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-agy-engine-"));
  const authPath = join(dir, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({ "openai-codex": { type: "oauth", access: "fake-access", accountId: "acct_fixture" } }),
  );
  const calls = [];
  const runCommand = (command, args) => {
    calls.push({ command, args });
    return { status: 0, stdout: JSON.stringify(agyUsageBody()), stderr: "", error: null };
  };

  const report = await collectQuota({
    paths: [authPath],
    claudeCodePaths: [],
    now: NOW,
    families: ["antigravity"],
    runCommand,
    env: { PI_QUOTA_AGY_BIN: "/opt/agy" },
    stores: [],
    allowBrowser: false,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/opt/agy");
  const antigravity = report.byFamily.antigravity[0];
  assert.equal(antigravity.ok, true);
  assert.notEqual(antigravity.notConfigured, true);
  assert.equal(antigravity.sourceKind, "agy-cli");
  assert.equal(antigravity.account, "agy CLI");
  assert.deepEqual(antigravity.windows.map((window) => window.id), ["gemini-weekly", "gemini-5h", "claude-gpt-weekly"]);
});

test("auto mode prefers the agy CLI over Pi, while pi/agy/both select exact sources", async () => {
  const base = {
    paths: [FIXTURE],
    claudeCodePaths: [],
    now: NOW,
    families: ["antigravity"],
    stores: [],
    allowBrowser: false,
    refresh: false,
  };
  let agyCalls = 0;
  const runCommand = () => {
    agyCalls += 1;
    return { status: 0, stdout: JSON.stringify(agyUsageBody()), stderr: "", error: null };
  };

  const { fetchFn } = fullRoutes();
  const autoReport = await collectQuota({ ...base, fetchFn, runCommand, env: { PI_QUOTA_AGY_BIN: "/opt/agy" } });
  assert.equal(autoReport.byFamily.antigravity.length, 1);
  assert.equal(autoReport.byFamily.antigravity[0].sourceKind, "agy-cli");
  assert.equal(autoReport.byFamily.antigravity[0].ok, true);
  assert.equal(agyCalls, 1);

  const pinnedPi = await collectQuota({
    ...base,
    fetchFn,
    runCommand: () => {
      throw new Error("agy must not run when source is pinned to pi");
    },
    env: { PI_QUOTA_AGY_BIN: "/opt/agy", PI_QUOTA_ANTIGRAVITY_SOURCE: "pi" },
  });
  assert.equal(pinnedPi.byFamily.antigravity.length, 1);
  assert.equal(pinnedPi.byFamily.antigravity[0].sourceKind, "pi");
  assert.equal(pinnedPi.byFamily.antigravity[0].ok, true);

  const forced = await collectQuota({
    ...base,
    fetchFn,
    runCommand,
    env: { PI_QUOTA_AGY_BIN: "/opt/agy", PI_QUOTA_ANTIGRAVITY_SOURCE: "agy" },
  });
  assert.equal(forced.byFamily.antigravity.length, 1);
  assert.equal(forced.byFamily.antigravity[0].sourceKind, "agy-cli");
  assert.equal(forced.byFamily.antigravity[0].ok, true);

  const both = await collectQuota({
    ...base,
    fetchFn,
    runCommand,
    env: { PI_QUOTA_AGY_BIN: "/opt/agy", PI_QUOTA_ANTIGRAVITY_SOURCE: "both" },
  });
  assert.deepEqual(
    both.byFamily.antigravity.map((entry) => entry.sourceKind),
    ["agy-cli", "pi"],
  );
  assert.equal(both.byFamily.antigravity.every((entry) => entry.ok), true);
});

test("antigravity auto mode falls back from failing agy CLI to Pi, while PI_QUOTA_ANTIGRAVITY_SOURCE=agy does not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-agy-to-pi-"));
  const { fetchFn } = fullRoutes();
  const base = {
    paths: [FIXTURE],
    claudeCodePaths: [],
    now: NOW,
    home: dir,
    families: ["antigravity"],
    fetchFn,
    stores: [],
    allowBrowser: false,
    refresh: false,
  };

  // Case 1: agy CLI is not signed in -> auto falls back to Pi.
  const notSignedIn = await collectQuota({
    ...base,
    runCommand: () => ({ status: 1, stdout: "", stderr: "Error: not signed in", error: null }),
    env: { PI_QUOTA_AGY_BIN: "/opt/agy" },
  });
  assert.equal(notSignedIn.byFamily.antigravity.length, 1);
  assert.equal(notSignedIn.byFamily.antigravity[0].ok, true);
  assert.equal(notSignedIn.byFamily.antigravity[0].sourceKind, "pi");

  // Case 2: agy CLI exits with non-auth error (e.g. broken/unsupported binary) -> auto still falls back to Pi.
  const brokenCli = await collectQuota({
    ...base,
    runCommand: () => ({ status: 2, stdout: "", stderr: "unknown option --print-timeout", error: null }),
    env: { PI_QUOTA_AGY_BIN: "/opt/agy" },
  });
  assert.equal(brokenCli.byFamily.antigravity[0].ok, true);
  assert.equal(brokenCli.byFamily.antigravity[0].sourceKind, "pi");

  // Case 3: explicit PI_QUOTA_ANTIGRAVITY_SOURCE=agy must not fall back to Pi.
  const pinnedAgy = await collectQuota({
    ...base,
    fetchFn: async () => {
      throw new Error("Pi endpoint must not be called when source is pinned to agy");
    },
    runCommand: () => ({ status: 1, stdout: "", stderr: "Error: not signed in", error: null }),
    env: { PI_QUOTA_AGY_BIN: "/opt/agy", PI_QUOTA_ANTIGRAVITY_SOURCE: "agy" },
  });
  assert.equal(pinnedAgy.byFamily.antigravity[0].ok, false);
  assert.equal(pinnedAgy.byFamily.antigravity[0].sourceKind, "agy-cli");
});

test("PI_QUOTA_ANTIGRAVITY_SOURCE=pi keeps the missing-credential message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-agy-off-"));
  const authPath = join(dir, "auth.json");
  writeFileSync(authPath, JSON.stringify({ "openai-codex": { type: "oauth", access: "fake-access" } }));

  const report = await collectQuota({
    paths: [authPath],
    claudeCodePaths: [],
    now: NOW,
    families: ["antigravity"],
    runCommand: () => {
      throw new Error("the CLI must not run when the source is pinned to pi");
    },
    env: { PI_QUOTA_AGY_BIN: "/opt/agy", PI_QUOTA_ANTIGRAVITY_SOURCE: "pi" },
    stores: [],
    allowBrowser: false,
  });

  const antigravity = report.byFamily.antigravity[0];
  assert.equal(antigravity.ok, false);
  assert.equal(antigravity.notConfigured, true);
  assert.match(antigravity.error ?? "", /no antigravity credential in the Pi store/);
});

test("codex auto mode prefers a fresh Codex CLI token over an expired Pi token", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-codex-expired-pi-"));
  const piStore = join(home, "pi-auth.json");
  const codexStore = join(home, "codex-auth.json");

  writeFileSync(
    piStore,
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "pi-expired-access",
        refresh: "rt_pi_expired",
        expires: NOW - 30 * 24 * 3600 * 1000,
        accountId: "acc-pi-old",
      },
    }),
  );

  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(NOW / 1000) + 3600,
      "https://api.openai.com/profile": { email: "cli-fresh@example.com" },
      "https://api.openai.com/auth": { chatgpt_account_id: "acc-cli-fresh", chatgpt_plan_type: "plus" },
    }),
  ).toString("base64url");
  const cliToken = `${header}.${payload}.sig`;
  writeFileSync(
    codexStore,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: cliToken, refresh_token: "rt_cli_never_load", account_id: "acc-cli-fresh" },
    }),
  );

  const { fetchFn, calls } = fullRoutes();
  const report = await collectQuota({
    paths: [piStore],
    codexAuthPath: codexStore,
    claudeCodePaths: [],
    now: NOW,
    fetchFn,
    families: ["codex"],
    env: {},
    home,
    stores: [],
    allowBrowser: false,
  });

  const usageCalls = calls.filter((c) => c.url.includes("/wham/usage"));
  assert.equal(usageCalls.length, 1, "expired Pi token is skipped when Codex CLI token is fresh");
  assert.ok(calls.every((c) => c.init.headers.Authorization === `Bearer ${cliToken}`));
  const codex = report.byFamily.codex[0];
  assert.equal(codex.ok, true);
  assert.equal(codex.sourceKind, "codex-cli");
  assert.equal(report.warnings.some((w) => w.includes("Pi token expired")), false);
});

test("codex auto mode falls back to Codex CLI on 401/403 from Pi, while PI_QUOTA_CODEX_SOURCE=pi stays pinned", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-codex-401-"));
  const piStore = join(home, "pi-auth.json");
  const codexStore = join(home, "codex-auth.json");

  writeFileSync(
    piStore,
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "pi-rejected-access",
        refresh: "rt_pi",
        expires: NOW + 3600 * 1000,
        accountId: "acc-pi",
      },
    }),
  );

  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(NOW / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acc-cli-ok", chatgpt_plan_type: "pro" },
    }),
  ).toString("base64url");
  const cliToken = `${header}.${payload}.sig`;
  writeFileSync(
    codexStore,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: cliToken, account_id: "acc-cli-ok" },
    }),
  );

  const fetchFn = /** @type {typeof fetch} */ (async (_url, init) => {
    if (init?.headers?.Authorization === "Bearer pi-rejected-access") {
      return jsonResponse({ detail: "unauthorized" }, { status: 401 });
    }
    return jsonResponse({ ...codexUsageBody(), plan_type: "pro" });
  });

  const report = await collectQuota({
    paths: [piStore],
    codexAuthPath: codexStore,
    claudeCodePaths: [],
    now: NOW,
    fetchFn,
    families: ["codex"],
    env: {},
    home,
    stores: [],
    allowBrowser: false,
  });

  assert.equal(report.byFamily.codex[0].ok, true);
  assert.equal(report.byFamily.codex[0].sourceKind, "codex-cli");
  assert.equal(report.byFamily.codex[0].plan, "pro");

  const pinnedPi = await collectQuota({
    paths: [piStore],
    codexAuthPath: codexStore,
    claudeCodePaths: [],
    now: NOW,
    fetchFn,
    families: ["codex"],
    env: { PI_QUOTA_CODEX_SOURCE: "pi" },
    home,
    stores: [],
    allowBrowser: false,
  });
  assert.equal(pinnedPi.byFamily.codex[0].ok, false);
  assert.equal(pinnedPi.byFamily.codex[0].sourceKind, "pi");
});

test("antigravity auto mode prefers agy CLI when Pi token is expired and non-refreshable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-agy-expired-"));
  const authPath = join(dir, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      antigravity: {
        type: "oauth",
        access: "ya29.FAKE-expired-no-refresh",
        expires: NOW - 3600 * 1000,
        projectId: "proj-expired",
      },
    }),
  );

  let httpCalls = 0;
  const fetchFn = /** @type {typeof fetch} */ (async () => {
    httpCalls += 1;
    return jsonResponse({}, { status: 401 });
  });
  let agyCalls = 0;
  const runCommand = () => {
    agyCalls += 1;
    return { status: 0, stdout: JSON.stringify(agyUsageBody()), stderr: "", error: null };
  };

  const report = await collectQuota({
    paths: [authPath],
    claudeCodePaths: [],
    now: NOW,
    families: ["antigravity"],
    fetchFn,
    runCommand,
    env: { PI_QUOTA_AGY_BIN: "/opt/agy" },
    home: dir,
    stores: [],
    allowBrowser: false,
  });

  assert.equal(httpCalls, 0, "expired non-refreshable Pi token is bypassed when agy is available");
  assert.equal(agyCalls, 1);
  assert.equal(report.byFamily.antigravity[0].ok, true);
  assert.equal(report.byFamily.antigravity[0].sourceKind, "agy-cli");
});

test("antigravity auto mode falls back to agy CLI when Pi refresh fails or Cloud Code rejects the token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-agy-fallback-"));
  const authPath = join(dir, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      antigravity: {
        type: "oauth",
        access: "ya29.FAKE-expired",
        refresh: "1//FAKE-revoked-refresh",
        expires: NOW - 3600 * 1000,
        projectId: "proj-revoked",
      },
    }),
  );

  // Case 1: Google OAuth refresh fails with 400 invalid_grant.
  const refreshFailFetch = /** @type {typeof fetch} */ (async () =>
    jsonResponse({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 }));
  let agyCalls = 0;
  const runCommand = () => {
    agyCalls += 1;
    return { status: 0, stdout: JSON.stringify(agyUsageBody()), stderr: "", error: null };
  };

  const afterRefreshFail = await collectQuota({
    paths: [authPath],
    claudeCodePaths: [],
    now: NOW,
    families: ["antigravity"],
    fetchFn: refreshFailFetch,
    runCommand,
    env: { PI_QUOTA_AGY_BIN: "/opt/agy" },
    home: dir,
    stores: [],
    allowBrowser: false,
  });
  assert.equal(agyCalls, 1);
  assert.equal(afterRefreshFail.byFamily.antigravity[0].ok, true);
  assert.equal(afterRefreshFail.byFamily.antigravity[0].sourceKind, "agy-cli");
  assert.equal(afterRefreshFail.warnings.some((w) => w.includes("Pi token expired")), false);

  // Case 2: Fresh-looking Pi token without projectId gets 401 on loadCodeAssist.
  writeFileSync(
    authPath,
    JSON.stringify({
      antigravity: {
        type: "oauth",
        access: "ya29.FAKE-rejected",
        expires: NOW + 3600 * 1000,
      },
    }),
  );
  const rejectFetch = /** @type {typeof fetch} */ (async () =>
    jsonResponse({ error: { message: "Request had invalid authentication credentials." } }, { status: 401 }));

  const afterReject = await collectQuota({
    paths: [authPath],
    claudeCodePaths: [],
    now: NOW,
    families: ["antigravity"],
    fetchFn: rejectFetch,
    runCommand,
    env: { PI_QUOTA_AGY_BIN: "/opt/agy" },
    home: dir,
    stores: [],
    allowBrowser: false,
  });
  assert.equal(agyCalls, 2);
  assert.equal(afterReject.byFamily.antigravity[0].ok, true);
  assert.equal(afterReject.byFamily.antigravity[0].sourceKind, "agy-cli");

  // Explicit PI_QUOTA_ANTIGRAVITY_SOURCE=pi must not fall back to agy.
  const pinnedPi = await collectQuota({
    paths: [authPath],
    claudeCodePaths: [],
    now: NOW,
    families: ["antigravity"],
    fetchFn: rejectFetch,
    runCommand: () => {
      throw new Error("agy must not run when source is pinned to pi");
    },
    env: { PI_QUOTA_AGY_BIN: "/opt/agy", PI_QUOTA_ANTIGRAVITY_SOURCE: "pi" },
    home: dir,
    stores: [],
    allowBrowser: false,
  });
  assert.equal(pinnedPi.byFamily.antigravity[0].ok, false);
  assert.equal(pinnedPi.byFamily.antigravity[0].sourceKind, "pi");
  assert.match(pinnedPi.byFamily.antigravity[0].error ?? "", /Antigravity token rejected/);
});

test("claude auto mode falls back from rejected Claude Code token to Pi when Pi succeeds", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-fallback-"));
  const usersRoot = join(home, "no-windows-profiles");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude", ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken: "sk-ant-oat01-FAKE-rejected-cc", expiresAt: NOW - 60_000, subscriptionType: "pro" },
    }),
  );

  const fetchFn = /** @type {typeof fetch} */ (async (_url, init) => {
    if (init?.headers?.Authorization === "Bearer sk-ant-oat01-FAKE-rejected-cc") {
      return jsonResponse({ error: { message: "unauthorized" } }, { status: 401 });
    }
    return jsonResponse(claudeUsageBody());
  });

  const report = await collectQuota({
    paths: [FIXTURE],
    now: NOW,
    fetchFn,
    families: ["claude"],
    env: {},
    home,
    usersRoot,
    stores: [],
    allowBrowser: false,
  });
  assert.equal(report.byFamily.claude[0].ok, true);
  assert.equal(report.byFamily.claude[0].sourceKind, "pi");

  const pinned = await collectQuota({
    paths: [FIXTURE],
    now: NOW,
    fetchFn,
    families: ["claude"],
    env: { PI_QUOTA_CLAUDE_SOURCE: "claude-code" },
    home,
    usersRoot,
    stores: [],
    allowBrowser: false,
  });
  assert.equal(pinned.byFamily.claude[0].ok, false);
  assert.equal(pinned.byFamily.claude[0].sourceKind, "claude-code");
});

test("writeCache redacts raw emails in usage.json and withCache merges against fresh disk cache", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-quota-cache-redact-merge-"));
  const path = join(directory, "usage.json");
  try {
    const { fetchFn } = fullRoutes();
    const initial = await collectQuota({
      paths: [FIXTURE],
      claudeCodePaths: [],
      families: ["claude"],
      now: NOW,
      fetchFn,
      env: {},
      stores: [],
      allowBrowser: false,
    });
    initial.providers[0].account = "private.person@example.com";
    initial.warnings.push("claude: note for private.person@example.com");

    assert.equal(writeCache(initial, { path, now: NOW }).ok, true);
    const raw = readFileSync(path, "utf-8");
    assert.equal(raw.includes("private.person@example.com"), false, "usage.json must redact raw emails");
    assert.equal(raw.includes("<email>"), true);

    // readCache with ignoreTtl reads even an expired cache.
    assert.equal(readCache({ path, now: NOW + 120_000, ttlMs: 60_000 }), null);
    const staleHit = readCache({ path, now: NOW + 120_000, ttlMs: 60_000, ignoreTtl: true });
    assert.ok(staleHit);
    assert.equal(staleHit.report.byFamily.claude.length, 1);

    // Simulate a concurrent writer adding `antigravity` to usage.json WHILE `codex` loader is in-flight.
    const result = await withCache(
      { path, now: NOW + 1000, ttlMs: 60_000, families: ["codex"] },
      async () => {
        const concurrent = await collectQuota({
          paths: [FIXTURE],
          claudeCodePaths: [],
          families: ["antigravity"],
          now: NOW + 500,
          fetchFn,
          env: {},
          stores: [],
          allowBrowser: false,
        });
        writeCache(concurrent, { path, now: NOW + 500, merge: true });
        return collectQuota({
          paths: [FIXTURE],
          claudeCodePaths: [],
          families: ["codex"],
          now: NOW + 1000,
          fetchFn,
          env: {},
          stores: [],
          allowBrowser: false,
        });
      },
    );
    assert.deepEqual(result.report.providers.map((p) => p.family), ["codex"]);

    const merged = readCache({ path, now: NOW + 1000, ttlMs: 60_000 });
    assert.ok(merged);
    assert.deepEqual(
      Object.keys(merged.report.byFamily).sort(),
      ["antigravity", "claude", "codex"],
      "withCache must re-read disk after loader finishes so concurrent writes are not clobbered",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("collectQuota leaves stale Claude .oauth_refresh.lock untouched by default and cleans only with PI_QUOTA_RECOVER_STALE_LOCK=1", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-stale-lock-"));
  const usersRoot = join(home, "no-windows-profiles");
  try {
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: "sk-ant-oat01-FAKE-lock", expiresAt: NOW + 3_600_000, subscriptionType: "pro" },
      }),
    );
    const lockDir = join(claudeDir, ".oauth_refresh.lock");
    mkdirSync(lockDir, { recursive: true });
    const staleDate = new Date(NOW - 300_000);
    utimesSync(lockDir, staleDate, staleDate);

    const { fetchFn } = fullRoutes();
    const defaultReport = await collectQuota({
      paths: [FIXTURE],
      now: NOW,
      fetchFn,
      families: ["claude"],
      env: {},
      home,
      usersRoot,
      stores: [],
      allowBrowser: false,
    });
    assert.equal(existsSync(lockDir), true, "default run must remain read-only and keep stale lock untouched");
    assert.ok(
      defaultReport.warnings.some((w) => /detected abandoned OAuth refresh lock.*PI_QUOTA_RECOVER_STALE_LOCK=1/.test(w)),
      "default run warns with opt-in recovery instruction",
    );

    const optInReport = await collectQuota({
      paths: [FIXTURE],
      now: NOW,
      fetchFn,
      families: ["claude"],
      env: { PI_QUOTA_RECOVER_STALE_LOCK: "1" },
      home,
      usersRoot,
      stores: [],
      allowBrowser: false,
    });
    assert.equal(existsSync(lockDir), false, "opt-in PI_QUOTA_RECOVER_STALE_LOCK=1 removes stale lock");
    assert.ok(
      optInReport.warnings.some((w) => /removed abandoned OAuth refresh lock/.test(w)),
      "opt-in recovery reports lock removal",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("writeCache and withCache never resurrect expired families or re-stamp stale entries as fresh", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-quota-cache-no-resurrect-"));
  const path = join(directory, "usage.json");
  try {
    const { fetchFn } = fullRoutes();
    const fullReport = await collectQuota({
      paths: [FIXTURE],
      claudeCodePaths: [],
      now: NOW,
      fetchFn,
      env: {},
      stores: [],
      allowBrowser: false,
    });
    assert.equal(writeCache(fullReport, { path, now: NOW }).ok, true);

    // 1. After the cache expires, a partial refresh must NOT resurrect expired families.
    const afterExpiry = NOW + 120_000;
    await withCache(
      { path, now: afterExpiry, ttlMs: 60_000, families: ["codex"] },
      async () =>
        collectQuota({
          paths: [FIXTURE],
          claudeCodePaths: [],
          families: ["codex"],
          now: afterExpiry,
          fetchFn,
          env: {},
          stores: [],
          allowBrowser: false,
        }),
    );
    const afterPartial = readCache({ path, now: afterExpiry, ttlMs: 60_000 });
    assert.ok(afterPartial);
    assert.deepEqual(Object.keys(afterPartial.report.byFamily), ["codex"], "expired families must not be resurrected");
    assert.equal(afterPartial.partial, true, "partial refresh after expired cache is marked partial");

    // 2. Merging into a still-fresh full cache preserves each untouched family's original timestamp.
    assert.equal(writeCache(fullReport, { path, now: NOW }).ok, true);
    await withCache(
      { path, now: NOW + 40_000, ttlMs: 60_000, force: true, families: ["codex"] },
      async () =>
        collectQuota({
          paths: [FIXTURE],
          claudeCodePaths: [],
          families: ["codex"],
          now: NOW + 40_000,
          fetchFn,
          env: {},
          stores: [],
          allowBrowser: false,
        }),
    );

    // At NOW + 50s, all 4 families are still within the 60s TTL.
    const at50s = readCache({ path, now: NOW + 50_000, ttlMs: 60_000 });
    assert.ok(at50s);
    assert.equal(at50s.partial, false);
    assert.equal(Object.keys(at50s.report.byFamily).length, 4);

    // At NOW + 70s, untouched families (saved at NOW) expired (> 60s), while codex (saved at NOW + 40s) is still fresh.
    const at70s = readCache({ path, now: NOW + 70_000, ttlMs: 60_000 });
    assert.ok(at70s);
    assert.deepEqual(Object.keys(at70s.report.byFamily), ["codex"], "stale families expire on their own schedule");
    assert.equal(at70s.partial, true, "dropping expired families marks the remaining cache partial");

    let claudeLoads = 0;
    const claudeMiss = await withCache(
      { path, now: NOW + 70_000, ttlMs: 60_000, families: ["claude"] },
      async () => {
        claudeLoads += 1;
        return collectQuota({
          paths: [FIXTURE],
          claudeCodePaths: [],
          families: ["claude"],
          now: NOW + 70_000,
          fetchFn,
          env: {},
          stores: [],
          allowBrowser: false,
        });
      },
    );
    assert.equal(claudeMiss.cached, false);
    assert.equal(claudeLoads, 1);

    let codexLoads = 0;
    const codexHit = await withCache(
      { path, now: NOW + 70_000, ttlMs: 60_000, families: ["codex"] },
      async () => {
        codexLoads += 1;
        return fullReport;
      },
    );
    assert.equal(codexHit.cached, true);
    assert.equal(codexLoads, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("withCache rejects partial-family and excluded-family caches for full and omarchy queries", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-quota-cache-partial-reject-"));
  const path = join(directory, "usage.json");
  try {
    const { fetchFn } = fullRoutes();
    const loadClaude = () =>
      collectQuota({
        paths: [FIXTURE],
        claudeCodePaths: [],
        families: ["claude"],
        now: NOW,
        fetchFn,
        env: {},
        stores: [],
        allowBrowser: false,
      });
    const loadFull = () =>
      collectQuota({
        paths: [FIXTURE],
        claudeCodePaths: [],
        now: NOW + 1000,
        fetchFn,
        env: {},
        stores: [],
        allowBrowser: false,
      });

    // Write a partial single-family cache (as `piquota claude` does).
    await withCache({ path, now: NOW, ttlMs: 60_000, families: ["claude"] }, loadClaude);
    const envelope = JSON.parse(readFileSync(path, "utf-8"));
    assert.equal(envelope.partial, true);

    // An omarchy query (with exclusions and requiredFamilies) must NOT treat the partial cache as a hit.
    let omarchyLoads = 0;
    const omarchyRes = await withCache(
      {
        path,
        now: NOW + 1000,
        ttlMs: 60_000,
        merge: true,
        excludeFamilies: new Set(["claude", "codex"]),
        requiredFamilies: ["antigravity", "opencode-go"],
      },
      async () => {
        omarchyLoads += 1;
        return collectQuota({
          paths: [FIXTURE],
          claudeCodePaths: [],
          excludeFamilies: new Set(["claude", "codex"]),
          now: NOW + 1000,
          fetchFn,
          env: {},
          stores: [],
          allowBrowser: false,
        });
      },
    );
    assert.equal(omarchyRes.cached, false);
    assert.equal(omarchyLoads, 1);

    // Merged cache keeps fresh claude from the earlier run, so only missing codex stays in excludedFamilies.
    const mergedEnvelope = JSON.parse(readFileSync(path, "utf-8"));
    assert.equal(mergedEnvelope.partial, false);
    assert.deepEqual(mergedEnvelope.excludedFamilies, ["codex"]);

    // A full query must reject a cache that still has excludedFamilies missing from the saved report.
    let fullLoads = 0;
    const fullRes = await withCache({ path, now: NOW + 2000, ttlMs: 60_000 }, async () => {
      fullLoads += 1;
      return loadFull();
    });
    assert.equal(fullRes.cached, false);
    assert.equal(fullLoads, 1);

    // Once a full cache is written (partial: false), an omarchy query with all required families hits the cache.
    let secondOmarchyLoads = 0;
    const omarchyHit = await withCache(
      {
        path,
        now: NOW + 3000,
        ttlMs: 60_000,
        merge: true,
        excludeFamilies: new Set(["claude"]),
        requiredFamilies: ["codex", "antigravity", "opencode-go"],
      },
      async () => {
        secondOmarchyLoads += 1;
        return loadFull();
      },
    );
    assert.equal(omarchyHit.cached, true);
    assert.equal(secondOmarchyLoads, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("claude runtime fallback updates claudeSource.mode and corrupt Claude Code store preserves error", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-rt-fallback-"));
  const usersRoot = join(home, "no-windows-profiles");
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: "sk-ant-oat01-FAKE-fresh-401", expiresAt: NOW + 3_600_000, subscriptionType: "max" },
      }),
    );

    const calls = [];
    const fetchFn = /** @type {typeof fetch} */ (async (_url, init) => {
      calls.push(init?.headers?.Authorization);
      if (init?.headers?.Authorization === "Bearer sk-ant-oat01-FAKE-fresh-401") {
        return jsonResponse({ error: { message: "unauthorized" } }, { status: 401 });
      }
      return jsonResponse(claudeUsageBody());
    });

    const report = await collectQuota({
      paths: [FIXTURE],
      now: NOW,
      fetchFn,
      families: ["claude"],
      env: {},
      home,
      usersRoot,
      stores: [],
      allowBrowser: false,
    });
    assert.equal(calls.length, 2, "fresh Claude Code is tried first, then Pi fallback on 401");
    assert.equal(report.byFamily.claude[0].ok, true);
    assert.equal(report.byFamily.claude[0].sourceKind, "pi");
    assert.equal(report.claudeSource.mode, "pi", "claudeSource.mode updates after runtime fallback");

    // Corrupt existing Claude Code store with empty Pi store preserves real parse error instead of generic notConfigured.
    const emptyPi = join(home, "empty-pi.json");
    writeFileSync(emptyPi, "{}");
    writeFileSync(join(home, ".claude", ".credentials.json"), "{ invalid json");

    const corruptReport = await collectQuota({
      paths: [emptyPi],
      now: NOW,
      fetchFn,
      families: ["claude"],
      env: {},
      home,
      usersRoot,
      stores: [],
      allowBrowser: false,
    });
    const claude = corruptReport.byFamily.claude[0];
    assert.equal(claude.ok, false);
    assert.equal(claude.notConfigured, false);
    assert.match(claude.error ?? "", /cannot parse/);
    assert.match(corruptReport.claudeSource.unavailable ?? "", /cannot parse/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("source-scoped per-key backoff isolates native CLIs from Pi 429s and guards corrupt non-finite entries", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-scoped-backoff-"));
  try {
    // 1. Per-key files avoid cross-family overwrites and support explicit single-file backoffPath.
    recordBackoff(backoffKey("claude", "pi"), { retryAfterSec: 360, now: NOW, home });
    recordBackoff(backoffKey("codex", "pi"), { retryAfterSec: 420, now: NOW, home });
    assert.equal(existsSync(resolveBackoffDir({ home })), true);
    assert.equal(backoffState(backoffKey("claude", "pi"), { now: NOW, home }).active, true);
    assert.equal(backoffState(backoffKey("codex", "pi"), { now: NOW, home }).active, true);
    const merged = readBackoff({ home });
    assert.ok(merged["claude:pi"] > NOW);
    assert.ok(merged["codex:pi"] > NOW);

    // Explicit backoffPath continues to use a single file cleanly.
    const customPath = join(home, "custom-backoff.json");
    recordBackoff("claude", { retryAfterSec: 360, now: NOW, backoffPath: customPath });
    assert.equal(backoffState("claude", { now: NOW, backoffPath: customPath }).active, true);
    assert.equal(clearBackoff("claude", { backoffPath: customPath }), true);
    assert.equal(clearBackoff("claude", { backoffPath: customPath }), false);

    // Non-finite corrupt values never permanently lock out a provider.
    const corruptPath = join(home, "corrupt-backoff.json");
    writeFileSync(corruptPath, JSON.stringify({ claude: "not-a-number", codex: null, antigravity: -5 }));
    assert.equal(backoffState("claude", { now: NOW, path: corruptPath }).active, false);
    assert.equal(backoffState("codex", { now: NOW, path: corruptPath }).active, false);
    assert.equal(backoffState("antigravity", { now: NOW, path: corruptPath }).active, false);

    // 2. A 429 on codex:pi must NOT block codex:codex-cli when switching sources.
    const piStore = join(home, "pi-auth.json");
    const codexStore = join(home, "codex-auth.json");
    writeFileSync(
      piStore,
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "pi-codex-token", expires: NOW + 3_600_000, accountId: "acc-pi" },
      }),
    );
    const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        exp: Math.floor(NOW / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "acc-cli", chatgpt_plan_type: "pro" },
      }),
    ).toString("base64url");
    writeFileSync(
      codexStore,
      JSON.stringify({ tokens: { access_token: `${header}.${payload}.sig`, account_id: "acc-cli" } }),
    );

    const rateLimitedPi = await collectQuota({
      paths: [piStore],
      codexAuthPath: codexStore,
      claudeCodePaths: [],
      families: ["codex"],
      now: NOW,
      home,
      env: { PI_QUOTA_CODEX_SOURCE: "pi" },
      fetchFn: async () => jsonResponse({}, { status: 429, headers: { "retry-after": "600" } }),
      stores: [],
      allowBrowser: false,
    });
    assert.equal(rateLimitedPi.byFamily.codex[0].ok, false);
    assert.equal(backoffState("codex:pi", { now: NOW, home }).active, true);
    assert.equal(backoffState("codex:codex-cli", { now: NOW, home }).active, false);

    // Switching to codex-cli succeeds immediately even while codex:pi is in backoff!
    const cliReport = await collectQuota({
      paths: [piStore],
      codexAuthPath: codexStore,
      claudeCodePaths: [],
      families: ["codex"],
      now: NOW,
      home,
      env: { PI_QUOTA_CODEX_SOURCE: "codex-cli" },
      fetchFn: async () => jsonResponse({ ...codexUsageBody(), plan_type: "pro" }),
      stores: [],
      allowBrowser: false,
    });
    assert.equal(cliReport.byFamily.codex[0].ok, true);
    assert.equal(cliReport.byFamily.codex[0].sourceKind, "codex-cli");
    assert.equal(backoffState("codex:pi", { now: NOW, home }).active, true, "codex:pi backoff stays intact");

    // 3. Legacy monolithic backoff.json is still honored read-only during upgrade.
    const legacyHome = mkdtempSync(join(tmpdir(), "pi-quota-legacy-backoff-"));
    try {
      const legacyPath = resolveBackoffPath({ home: legacyHome });
      mkdirSync(join(legacyHome, ".cache", "pi-quota"), { recursive: true });
      writeFileSync(legacyPath, JSON.stringify({ claude: NOW + 300_000 }));
      assert.equal(backoffState("claude", { now: NOW, home: legacyHome }).active, true);
      assert.equal(clearBackoff("claude", { home: legacyHome }), true);
      assert.equal(backoffState("claude", { now: NOW, home: legacyHome }).active, false);
    } finally {
      rmSync(legacyHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("enabledFamilies normalizes and deduplicates, CODEX_HOME appears in missing message, and refresh-only antigravity with refresh=false promotes agy", async () => {
  assert.deepEqual(
    enabledFamilies({ requested: [" Claude ", "claude", "CODEX", "", "codex"] }),
    ["claude", "codex"],
  );

  const dir = mkdtempSync(join(tmpdir(), "pi-quota-engine-edge-"));
  try {
    const emptyPi = join(dir, "empty.json");
    writeFileSync(emptyPi, "{}");
    const customCodexHome = join(dir, "my-codex-home");
    const missingCodex = await collectQuota({
      paths: [emptyPi],
      claudeCodePaths: [],
      families: ["codex"],
      now: NOW,
      home: dir,
      env: { PI_QUOTA_CODEX_SOURCE: "codex-cli", CODEX_HOME: customCodexHome },
      stores: [],
      allowBrowser: false,
    });
    assert.equal(missingCodex.byFamily.codex[0].ok, false);
    assert.equal(missingCodex.byFamily.codex[0].error?.includes(join(customCodexHome, "auth.json")), true);

    // Refresh-only antigravity credential (no access token) with refresh: false cannot run -> promotes agy.
    const refreshOnlyPi = join(dir, "refresh-only.json");
    writeFileSync(
      refreshOnlyPi,
      JSON.stringify({
        antigravity: { type: "oauth", refresh: "1//FAKE-only-refresh", projectId: "proj-1" },
      }),
    );
    let agyRuns = 0;
    const agyReport = await collectQuota({
      paths: [refreshOnlyPi],
      claudeCodePaths: [],
      families: ["antigravity"],
      now: NOW,
      home: dir,
      refresh: false,
      env: { PI_QUOTA_AGY_BIN: "/opt/agy" },
      runCommand: () => {
        agyRuns += 1;
        return { status: 0, stdout: JSON.stringify(agyUsageBody()), stderr: "", error: null };
      },
      fetchFn: async () => {
        throw new Error("Pi HTTP must not run when access is missing and refresh is disabled");
      },
      stores: [],
      allowBrowser: false,
    });
    assert.equal(agyRuns, 1);
    assert.equal(agyReport.byFamily.antigravity[0].ok, true);
    assert.equal(agyReport.byFamily.antigravity[0].sourceKind, "agy-cli");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fallback 429 records fallback backoff and surfaces failure reason, and async Keychain runs concurrently with sibling families", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-fallback-429-"));
  const usersRoot = join(home, "no-windows-profiles");
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: "sk-ant-oat01-FAKE-cc-401", expiresAt: NOW + 3_600_000, subscriptionType: "pro" },
      }),
    );

    const fetchFn = /** @type {typeof fetch} */ (async (_url, init) => {
      if (init?.headers?.Authorization === "Bearer sk-ant-oat01-FAKE-cc-401") {
        return jsonResponse({ error: { message: "unauthorized" } }, { status: 401 });
      }
      return jsonResponse({}, { status: 429, headers: { "retry-after": "360" } });
    });

    const report = await collectQuota({
      paths: [FIXTURE],
      now: NOW,
      fetchFn,
      families: ["claude"],
      env: {},
      home,
      usersRoot,
      stores: [],
      allowBrowser: false,
    });
    assert.equal(report.byFamily.claude[0].ok, false);
    assert.equal(backoffState("claude:pi", { now: NOW, home }).active, true, "fallback 429 must be recorded under claude:pi");
    assert.equal(backoffState("claude:claude-code", { now: NOW, home }).active, false);
    assert.ok(report.warnings.some((w) => /fallback .*throttled upstream/.test(w)));
    assert.ok(report.warnings.some((w) => /fallback failed/.test(w)));

    // Async Keychain resolution runs inside Promise.all without delaying sibling codex fetch.
    const macHome = mkdtempSync(join(tmpdir(), "pi-quota-mac-parallel-"));
    try {
      /** @type {string[]} */
      const events = [];
      const parallelReport = await collectQuota({
        paths: [FIXTURE],
        now: NOW,
        home: macHome,
        platform: "darwin",
        families: ["claude", "codex"],
        env: {},
        keychainReader: async () => {
          events.push("keychain-start");
          await new Promise((r) => setTimeout(r, 40));
          events.push("keychain-end");
          return JSON.stringify({
            claudeAiOauth: { accessToken: "sk-ant-keychain-ok", expiresAt: NOW + 3_600_000, subscriptionType: "max" },
          });
        },
        fetchFn: async (url) => {
          if (String(url).includes("chatgpt.com")) {
            events.push("codex-fetch");
            return jsonResponse(codexUsageBody());
          }
          events.push("claude-fetch");
          return jsonResponse(claudeUsageBody());
        },
        stores: [],
        allowBrowser: false,
      });
      assert.equal(parallelReport.byFamily.claude[0].ok, true);
      assert.equal(parallelReport.byFamily.codex[0].ok, true);
      assert.ok(
        events.indexOf("codex-fetch") < events.indexOf("keychain-end"),
        `codex should fetch concurrently before slow keychain resolves: ${events.join(", ")}`,
      );
    } finally {
      rmSync(macHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("multi-account credentials within a family run in parallel and dedup fallbacks by identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-multi-acct-"));
  try {
    const store1 = join(dir, "store1.json");
    const store2 = join(dir, "store2.json");
    const codexCliStore = join(dir, "codex-cli.json");

    writeFileSync(
      store1,
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "pi-token-a", expires: NOW + 3_600_000, accountId: "acct-a" },
      }),
    );
    writeFileSync(
      store2,
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "pi-token-b", expires: NOW + 3_600_000, accountId: "acct-b" },
      }),
    );
    // Codex CLI holds the same identity `acct-a` already present in store1 (with a different access token).
    const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        exp: Math.floor(NOW / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-a", chatgpt_plan_type: "plus" },
      }),
    ).toString("base64url");
    const cliAccess = `${header}.${payload}.sig`;
    writeFileSync(
      codexCliStore,
      JSON.stringify({ tokens: { access_token: cliAccess, account_id: "acct-a" } }),
    );

    let inFlight = 0;
    let maxInFlight = 0;
    const seenTokens = [];
    const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
      const urlStr = String(url);
      const isUsage = urlStr.includes("/wham/usage");
      const auth = String(init?.headers?.Authorization ?? "");
      if (isUsage) {
        seenTokens.push(auth);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
      }
      await new Promise((r) => setTimeout(r, 25));
      if (isUsage) inFlight -= 1;
      if (auth === "Bearer pi-token-b") {
        return jsonResponse({ detail: "unauthorized" }, { status: 401 });
      }
      return jsonResponse(codexUsageBody());
    });

    const report = await collectQuota({
      paths: [store1, store2],
      codexAuthPath: codexCliStore,
      claudeCodePaths: [],
      families: ["codex"],
      now: NOW,
      home: dir,
      env: {},
      fetchFn,
      stores: [],
      allowBrowser: false,
    });

    assert.equal(maxInFlight, 2, "multiple credentials in the same family must execute in parallel");
    assert.equal(report.byFamily.codex.length, 2);
    assert.equal(report.byFamily.codex[0].ok, true);
    assert.equal(report.byFamily.codex[1].ok, false);
    assert.equal(
      seenTokens.includes(`Bearer ${cliAccess}`),
      false,
      "fallback whose identity matches another primary credential must be skipped to prevent duplicate cards",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD2-I04: concurrent sibling 200 under force or expired backoff never clears another sibling's fresh 429 backoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-jd2-i04-"));
  try {
    const store1 = join(dir, "store1.json");
    const store2 = join(dir, "store2.json");
    writeFileSync(
      store1,
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "pi-token-a", expires: NOW + 3_600_000, accountId: "acct-a" },
      }),
    );
    writeFileSync(
      store2,
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "pi-token-b", expires: NOW + 3_600_000, accountId: "acct-b" },
      }),
    );

    const fetchFn = /** @type {typeof fetch} */ (async (_url, init) => {
      const auth = String(init?.headers?.Authorization ?? "");
      if (auth === "Bearer pi-token-a") {
        // Sibling A finishes first with HTTP 429.
        return jsonResponse({}, { status: 429, headers: { "retry-after": "360" } });
      }
      // Sibling B finishes later with HTTP 200.
      await new Promise((r) => setTimeout(r, 30));
      return jsonResponse(codexUsageBody());
    });

    // Case 1: force: true
    const forcedReport = await collectQuota({
      paths: [store1, store2],
      codexAuthPath: join(dir, "missing-codex.json"),
      claudeCodePaths: [],
      families: ["codex"],
      now: NOW,
      force: true,
      home: dir,
      env: {},
      fetchFn,
      stores: [],
      allowBrowser: false,
    });
    assert.equal(forcedReport.byFamily.codex.length, 2);
    assert.equal(forcedReport.byFamily.codex[0].ok, false);
    assert.equal(forcedReport.byFamily.codex[1].ok, true);
    const stateAfterForce = backoffState("codex:pi", { now: NOW, home: dir });
    assert.equal(stateAfterForce.active, true, "sibling 200 under force: true must not erase sibling 429 backoff");
    assert.equal(stateAfterForce.secondsLeft, 360);

    // Case 2: expired prior backoff (without force: true) — sibling B's clear must not erase sibling A's new 429 backoff.
    const laterNow = NOW + 10 * 60_000;
    assert.equal(backoffState("codex:pi", { now: laterNow, home: dir }).active, false);
    assert.notEqual(backoffState("codex:pi", { now: laterNow, home: dir }).untilMs, null);

    const expiredPriorReport = await collectQuota({
      paths: [store1, store2],
      codexAuthPath: join(dir, "missing-codex.json"),
      claudeCodePaths: [],
      families: ["codex"],
      now: laterNow,
      force: false,
      home: dir,
      env: {},
      fetchFn,
      stores: [],
      allowBrowser: false,
    });
    assert.equal(expiredPriorReport.byFamily.codex[0].ok, false);
    assert.equal(expiredPriorReport.byFamily.codex[1].ok, true);
    const stateAfterExpired = backoffState("codex:pi", { now: laterNow, home: dir });
    assert.equal(
      stateAfterExpired.active,
      true,
      "sibling 200 with expired prior backoff must not erase sibling 429 backoff",
    );
    assert.equal(stateAfterExpired.secondsLeft, 360);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectQuota short-circuits claude and antigravity from fresh statusline snapshots with zero HTTP/CLI calls and respects overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-engine-sl-"));
  const statuslineDir = join(dir, "statusline");
  try {
    const claudeSnap = parseClaudeStatusline(
      {
        subscription_type: "max_5x",
        rate_limits: {
          five_hour: { used_percentage: 33, resets_at: Math.floor((NOW + 7200_000) / 1000) },
          seven_day: { used_percentage: 12, resets_at: Math.floor((NOW + 4 * 86_400_000) / 1000) },
        },
      },
      NOW,
    );
    const agySnap = parseAgyStatusline(
      {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.91, resetTime: new Date(NOW + 9000_000).toISOString() },
            ],
          },
        ],
      },
      NOW,
    );
    assert.ok(claudeSnap && agySnap);
    assert.equal(writeStatuslineSnapshot("claude", claudeSnap, { statuslineDir, now: NOW }).ok, true);
    assert.equal(writeStatuslineSnapshot("antigravity", agySnap, { statuslineDir, now: NOW }).ok, true);

    // 1. Fresh statusline hits: zero HTTP calls, zero `agy` subprocess spawns
    const { fetchFn, calls } = fullRoutes();
    let spawnCount = 0;
    const runCommand = () => {
      spawnCount += 1;
      return { status: 0, stdout: JSON.stringify(agyUsageBody()), stderr: "", error: null };
    };
    const slReport = await collectQuota({
      paths: [FIXTURE],
      claudeCodePaths: [],
      families: ["claude", "antigravity"],
      statuslineDir,
      now: NOW + 30_000,
      fetchFn,
      runCommand,
      env: {},
      stores: [],
      allowBrowser: false,
    });
    assert.equal(calls.length, 0, "fresh statusline must make zero HTTP requests");
    assert.equal(spawnCount, 0, "fresh statusline must not spawn agy CLI");
    assert.equal(slReport.byFamily.claude[0].provenance, "statusline");
    assert.equal(slReport.byFamily.claude[0].windows[0].usedPercent, 33);
    assert.equal(slReport.byFamily.antigravity[0].provenance, "statusline");
    assert.equal(slReport.byFamily.antigravity[0].windows[0].remainingPercent, 91);

    // 2. force: true bypasses statusline and hits live API
    const forced = await collectQuota({
      paths: [FIXTURE],
      claudeCodePaths: [],
      families: ["claude"],
      statuslineDir,
      now: NOW + 30_000,
      force: true,
      fetchFn,
      env: {},
      stores: [],
      allowBrowser: false,
    });
    assert.equal(calls.length, 1);
    assert.equal(forced.byFamily.claude[0].provenance, "live-api");

    // 3. useStatusline: false bypasses statusline
    const disabled = await collectQuota({
      paths: [FIXTURE],
      claudeCodePaths: [],
      families: ["claude"],
      statuslineDir,
      useStatusline: false,
      now: NOW + 30_000,
      fetchFn,
      env: {},
      stores: [],
      allowBrowser: false,
    });
    assert.equal(calls.length, 2);
    assert.equal(disabled.byFamily.claude[0].provenance, "live-api");

    // 4. Source pins (`PI_QUOTA_CLAUDE_SOURCE=pi` and `PI_QUOTA_ANTIGRAVITY_SOURCE=pi`) bypass statusline
    const pinned = await collectQuota({
      paths: [FIXTURE],
      claudeCodePaths: [],
      families: ["claude", "antigravity"],
      statuslineDir,
      now: NOW + 30_000,
      fetchFn,
      env: { PI_QUOTA_CLAUDE_SOURCE: "pi", PI_QUOTA_ANTIGRAVITY_SOURCE: "pi" },
      stores: [],
      allowBrowser: false,
    });
    assert.equal(pinned.byFamily.claude[0].provenance, "live-api");
    assert.equal(pinned.byFamily.antigravity[0].provenance, "live-api");

    // 5. Hermetic guard: explicit `paths` without `home` or `statuslineDir` ignores ambient XDG_STATE_HOME
    const xdgState = join(dir, "xdg-state");
    writeStatuslineSnapshot("claude", claudeSnap, { env: { XDG_STATE_HOME: xdgState }, now: NOW });
    const hermetic = await collectQuota({
      paths: [FIXTURE],
      claudeCodePaths: [],
      families: ["claude"],
      now: NOW + 10_000,
      fetchFn,
      env: { XDG_STATE_HOME: xdgState },
      stores: [],
      allowBrowser: false,
    });
    assert.equal(hermetic.byFamily.claude[0].provenance, "live-api", "explicit paths without home/statuslineDir must remain hermetic");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectQuota lazily checks public statuspages only when checkIncidents: true and a provider fails transiently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-engine-incidents-"));
  const authPath = join(dir, "auth.json");
  try {
    writeFileSync(
      authPath,
      JSON.stringify({
        anthropic: { type: "oauth", access: "sk-ant-oat01-FAKE", expires: NOW + 3600_000 },
        "openai-codex": { type: "oauth", access: "eyJFAKE.eyJFAKE.SIG", expires: NOW + 3600_000 },
        "github-copilot": { type: "oauth", refresh: "ghu_FAKE", access: "tid=1" },
      }),
    );

    const makeRoutes = () =>
      routedFetch([
        ["api.anthropic.com", () => jsonResponse({ error: "down" }, { status: 503 })],
        ["chatgpt.com", () => jsonResponse({ error: "unauthorized" }, { status: 401 })],
        ["api.github.com/copilot_internal/user", () => jsonResponse({ error: "bad gateway" }, { status: 502 })],
        [
          "status.anthropic.com/api/v2/status.json",
          () => jsonResponse({ status: { indicator: "major", description: "Elevated Claude API errors" } }),
        ],
        [
          "www.githubstatus.com/api/v2/status.json",
          () => jsonResponse({ status: { indicator: "minor", description: "GitHub API Degraded" } }),
        ],
        [
          "status.openai.com/api/v2/status.json",
          () => jsonResponse({ status: { indicator: "critical", description: "Should not be queried for 401" } }),
        ],
      ]);

    const ghFailing = () => ({ status: null, timedOut: true, stdout: "", stderr: "", error: "ETIMEDOUT" });

    // 1. Without checkIncidents: zero statuspage requests even when providers fail transiently
    const r1 = makeRoutes();
    const withoutCheck = await collectQuota({
      paths: [authPath],
      claudeCodePaths: [],
      codexAuthPath: join(dir, "missing-codex.json"),
      families: ["claude", "codex", "copilot", "github-actions"],
      now: NOW,
      home: dir,
      fetchFn: r1.fetchFn,
      runCommand: ghFailing,
      env: { PI_QUOTA_GITHUB_ACTIONS: "1", PI_QUOTA_COPILOT: "1" },
      stores: [],
      allowBrowser: false,
    });
    assert.equal(r1.calls.some((c) => c.url.includes("status.json")), false);
    assert.equal(withoutCheck.byFamily.claude[0].providerIncident, undefined);

    // 2. With checkIncidents: true -> checks claude + deduped GitHub (copilot + github-actions), skips 401 codex!
    const r2 = makeRoutes();
    const withCheck = await collectQuota({
      paths: [authPath],
      claudeCodePaths: [],
      codexAuthPath: join(dir, "missing-codex.json"),
      families: ["claude", "codex", "copilot", "github-actions"],
      now: NOW,
      home: dir,
      checkIncidents: true,
      fetchFn: r2.fetchFn,
      runCommand: ghFailing,
      env: { PI_QUOTA_GITHUB_ACTIONS: "1", PI_QUOTA_COPILOT: "1" },
      stores: [],
      allowBrowser: false,
    });

    const statusCalls = r2.calls.filter((c) => c.url.includes("status.json")).map((c) => c.url);
    assert.deepEqual(
      statusCalls.sort(),
      ["https://status.anthropic.com/api/v2/status.json", "https://www.githubstatus.com/api/v2/status.json"],
      "must dedupe shared GitHub status URL and skip non-transient 401 codex",
    );
    assert.deepEqual(withCheck.byFamily.claude[0].providerIncident, {
      indicator: "major",
      description: "Elevated Claude API errors",
    });
    assert.deepEqual(withCheck.byFamily.copilot[0].providerIncident, {
      indicator: "minor",
      description: "GitHub API Degraded",
    });
    assert.deepEqual(withCheck.byFamily["github-actions"][0].providerIncident, {
      indicator: "minor",
      description: "GitHub API Degraded",
    });
    assert.equal(withCheck.byFamily.codex[0].providerIncident, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD4-002: collectQuota and fetchCodex honor options.env PI_QUOTA_PACE_WORKDAYS without ambient process.env leakage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-pace-env-"));
  const prevWorkdays = process.env.PI_QUOTA_PACE_WORKDAYS;
  try {
    // Wednesday 2026-10-14 12:00 UTC; weekly window resets Saturday 2026-10-17 12:00 UTC (3 days remaining).
    const testNow = Date.parse("2026-10-14T12:00:00.000Z");
    const weeklyResetSec = Math.floor(Date.parse("2026-10-17T12:00:00.000Z") / 1000);
    const shortResetSec = Math.floor((testNow + 3 * 3600 * 1000) / 1000);

    const authPath = join(dir, "auth.json");
    writeFileSync(
      authPath,
      JSON.stringify({
        anthropic: { type: "oauth", access: "sk-ant-oat01-FAKE-pace", expires: testNow + 3_600_000 },
        "openai-codex": { type: "oauth", access: "codex-access-FAKE-pace", expires: testNow + 3_600_000 },
      }),
    );

    const { fetchFn } = routedFetch([
      [
        "api.anthropic.com",
        () =>
          jsonResponse({
            five_hour: { utilization: 30, resets_at: new Date(shortResetSec * 1000).toISOString() },
            seven_day: { utilization: 45, resets_at: new Date(weeklyResetSec * 1000).toISOString() },
          }),
      ],
      [
        "wham/usage",
        () =>
          jsonResponse({
            plan_type: "plus",
            rate_limit: {
              primary_window: { used_percent: 30, limit_window_seconds: 18000, reset_at: shortResetSec },
              secondary_window: { used_percent: 45, limit_window_seconds: 604800, reset_at: weeklyResetSec },
            },
          }),
      ],
    ]);

    // 1. Ambient process.env unset, explicit options.env enables workdays -> live weekly pace uses workdays mode.
    delete process.env.PI_QUOTA_PACE_WORKDAYS;
    const workdaysReport = await collectQuota({
      paths: [authPath],
      claudeCodePaths: [],
      codexAuthPath: join(dir, "missing-codex.json"),
      families: ["claude", "codex"],
      now: testNow,
      home: dir,
      fetchFn,
      env: { PI_QUOTA_PACE_WORKDAYS: "1" },
      stores: [],
      allowBrowser: false,
    });
    const claudeWeeklyWork = workdaysReport.byFamily.claude[0].windows.find((w) => w.id === "weekly");
    const codexWeeklyWork = workdaysReport.byFamily.codex[0].windows.find((w) => w.id === "weekly");
    assert.equal(claudeWeeklyWork?.pace?.mode, "workdays");
    assert.equal(codexWeeklyWork?.pace?.mode, "workdays");

    // 2. Ambient process.env has PI_QUOTA_PACE_WORKDAYS=1, explicit env: {} must NOT leak ambient setting.
    process.env.PI_QUOTA_PACE_WORKDAYS = "1";
    const isolatedReport = await collectQuota({
      paths: [authPath],
      claudeCodePaths: [],
      codexAuthPath: join(dir, "missing-codex.json"),
      families: ["claude", "codex"],
      now: testNow,
      home: dir,
      fetchFn,
      env: {},
      stores: [],
      allowBrowser: false,
    });
    const claudeWeeklyCal = isolatedReport.byFamily.claude[0].windows.find((w) => w.id === "weekly");
    const codexWeeklyCal = isolatedReport.byFamily.codex[0].windows.find((w) => w.id === "weekly");
    assert.equal(claudeWeeklyCal?.pace?.mode, undefined);
    assert.equal(codexWeeklyCal?.pace?.mode, undefined);

    // 3. Direct fetchCodex(cred, { env }) also honors explicit env without ambient leakage.
    const directCred = {
      family: "codex",
      provider: "openai-codex",
      access: "codex-access-FAKE-pace",
      refresh: null,
      expires: testNow + 3_600_000,
      accountId: "acct_pace",
      planType: "plus",
      source: authPath,
    };
    const directWorkdays = await fetchCodex(directCred, {
      now: testNow,
      fetchFn,
      fetchResetCredits: false,
      env: { PI_QUOTA_PACE_WORKDAYS: "1" },
    });
    assert.equal(directWorkdays.windows.find((w) => w.id === "weekly")?.pace?.mode, "workdays");

    const directCalendar = await fetchCodex(directCred, {
      now: testNow,
      fetchFn,
      fetchResetCredits: false,
      env: {},
    });
    assert.equal(directCalendar.windows.find((w) => w.id === "weekly")?.pace?.mode, undefined);
  } finally {
    if (prevWorkdays === undefined) delete process.env.PI_QUOTA_PACE_WORKDAYS;
    else process.env.PI_QUOTA_PACE_WORKDAYS = prevWorkdays;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeReportForExport redacts email-bearing source, sources[], and claudeSource.{paths,unavailable}", async () => {
  const { sanitizeReportForExport } = await import("../src/model.js");
  const raw = {
    engine: "pi-quota",
    schemaVersion: 1,
    readOnly: true,
    generatedAt: new Date(NOW).toISOString(),
    sources: ["/Users/alice@corp.com/.pi/agent/auth.json"],
    claudeSource: {
      mode: "claude-code",
      paths: ["/Users/bob@corp.com/.claude/.credentials.json"],
      unavailable: "cannot read /Users/bob@corp.com/.claude/.credentials.json with Bearer secret-token-123",
    },
    warnings: ["warn for carol@corp.com"],
    providers: [
      {
        family: "claude",
        label: "Claude (Pi)",
        account: "alice@corp.com",
        plan: "pro",
        windows: [],
        error: null,
        ok: true,
        updatedAt: new Date(NOW).toISOString(),
        source: "/Users/alice@corp.com/.pi/agent/auth.json",
        expiresInMin: 60,
      },
    ],
    byFamily: {},
  };
  raw.byFamily.claude = [raw.providers[0]];

  const clean = sanitizeReportForExport(raw);
  const serialized = JSON.stringify(clean);
  assert.equal(serialized.includes("alice@corp.com"), false);
  assert.equal(serialized.includes("bob@corp.com"), false);
  assert.equal(serialized.includes("carol@corp.com"), false);
  assert.equal(serialized.includes("secret-token-123"), false);
  assert.equal(clean.sources[0], "/Users/<email>/.pi/agent/auth.json");
  assert.equal(clean.providers[0].source, "/Users/<email>/.pi/agent/auth.json");
  assert.equal(clean.claudeSource.paths[0], "/Users/<email>/.claude/.credentials.json");
  assert.match(clean.claudeSource.unavailable ?? "", /<email>/);
  assert.match(clean.claudeSource.unavailable ?? "", /Bearer <redacted>/);
});

test("collectQuota: agy-cli active backoff falls back to Pi OAuth in auto mode, and bypassBackoff: false preserves 429 backoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-agy-backoff-fb-"));
  const fakeAgy = join(dir, "agy");
  writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n");
  try {
    // 1. Active backoff on antigravity:agy-cli must still fall back to Pi OAuth in auto mode.
    recordBackoff(backoffKey("antigravity", "agy-cli"), { retryAfterSec: 300, now: NOW, home: dir });
    let agySpawned = 0;
    const { fetchFn } = routedFetch([["cloudcode", () => jsonResponse(antigravityUsageBody())]]);
    const report = await collectQuota({
      paths: [FIXTURE],
      claudeCodePaths: [],
      families: ["antigravity"],
      agyBin: fakeAgy,
      now: NOW + 1_000,
      home: dir,
      fetchFn,
      runCommand: async () => {
        agySpawned += 1;
        return { status: 1, stdout: "", stderr: "should not spawn backed-off agy", error: null };
      },
      env: {},
      stores: [],
      allowBrowser: false,
    });
    assert.equal(agySpawned, 0, "backed-off agy-cli must not be spawned");
    assert.equal(report.byFamily.antigravity[0].ok, true, "must fall back to Pi OAuth while agy-cli is backed off");
    assert.equal(report.byFamily.antigravity[0].sourceKind, "pi");
    assert.equal(backoffState(backoffKey("antigravity", "agy-cli"), { now: NOW + 1_000, home: dir }).active, true);

    // 2. force: true with bypassBackoff: false preserves active 429 backoff without calling upstream.
    recordBackoff(backoffKey("claude", "pi"), { retryAfterSec: 300, now: NOW, home: dir });
    let claudeCalls = 0;
    const preserved = await collectQuota({
      paths: [FIXTURE],
      claudeCodePaths: [],
      families: ["claude"],
      now: NOW + 1_000,
      home: dir,
      force: true,
      bypassBackoff: false,
      fetchFn: async () => {
        claudeCalls += 1;
        return jsonResponse(claudeUsageBody());
      },
      env: {},
      stores: [],
      allowBrowser: false,
    });
    assert.equal(claudeCalls, 0, "bypassBackoff: false must not call throttled upstream even when force: true");
    assert.equal(preserved.byFamily.claude[0].ok, false);
    assert.match(preserved.byFamily.claude[0].error ?? "", /backing off/);
    assert.equal(backoffState(backoffKey("claude", "pi"), { now: NOW + 1_000, home: dir }).active, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L2-1: collectQuota surfaces corrupt macOS Keychain Claude Code items instead of hiding them as notConfigured", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-l21-keychain-"));
  const emptyAuth = join(dir, "auth.json");
  writeFileSync(emptyAuth, "{}");
  try {
    // 1. Corrupt Keychain JSON -> surfaced as real error (notConfigured: false)
    const corrupt = await collectQuota({
      paths: [emptyAuth],
      families: ["claude"],
      home: dir,
      platform: "darwin",
      keychainReader: async () => "{corrupt-json",
      now: NOW,
      env: {},
      stores: [],
      allowBrowser: false,
      useStatusline: false,
    });
    assert.equal(corrupt.byFamily.claude[0].ok, false);
    assert.equal(corrupt.byFamily.claude[0].notConfigured, false);
    assert.match(corrupt.byFamily.claude[0].error ?? "", /not valid JSON/i);
    assert.equal(corrupt.claudeSource?.mode, "claude-code");

    // 2. Absent Keychain item (null) -> remains notConfigured: true
    const absent = await collectQuota({
      paths: [emptyAuth],
      families: ["claude"],
      home: dir,
      platform: "darwin",
      keychainReader: async () => null,
      now: NOW,
      env: {},
      stores: [],
      allowBrowser: false,
      useStatusline: false,
    });
    assert.equal(absent.byFamily.claude[0].ok, false);
    assert.equal(absent.byFamily.claude[0].notConfigured, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L2-8 & P2-2: backoffState never emits secondsLeft: 0 when active, and createBackoffSnapshot matches disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-l28-backoff-"));
  try {
    // Active backoff with only 200ms remaining must report secondsLeft >= 1, never 0.
    const recorded = recordBackoff("claude:pi", { retryAfterSec: 300, now: NOW, home: dir });
    const subSecond = backoffState("claude:pi", { now: recorded.untilMs - 200, home: dir });
    assert.equal(subSecond.active, true);
    assert.equal(subSecond.secondsLeft, 1);

    const snap = createBackoffSnapshot({ home: dir });
    const fromSnap = backoffState("claude:pi", { now: recorded.untilMs - 200, home: dir, snapshot: snap });
    assert.equal(fromSnap.active, true);
    assert.equal(fromSnap.secondsLeft, 1);

    const absentFromSnap = backoffState("codex:pi", { now: NOW, home: dir, snapshot: snap });
    assert.equal(absentFromSnap.active, false);
    assert.equal(absentFromSnap.untilMs, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P2-1: collectQuota overlaps --incidents Statuspage lookup for a fast failing family while slower siblings are in flight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-p21-overlap-"));
  const authPath = join(dir, "auth.json");
  try {
    writeFileSync(
      authPath,
      JSON.stringify({
        anthropic: { type: "oauth", access: "sk-ant-oat01-FAKE", expires: NOW + 3_600_000 },
        "openai-codex": { type: "oauth", access: "eyJFAKE.eyJFAKE.SIG", expires: NOW + 3_600_000 },
      }),
    );

    /** @type {() => void} */
    let releaseSlowCodex = () => {};
    const slowCodexGate = new Promise((resolve) => {
      releaseSlowCodex = () => resolve(undefined);
    });
    let incidentStartedBeforeCodexFinished = false;
    let codexFinished = false;

    const fetchFn = /** @type {typeof fetch} */ (async (url) => {
      const target = String(url);
      if (target.includes("api.anthropic.com")) {
        return jsonResponse({ error: "down" }, { status: 503 });
      }
      if (target.includes("status.anthropic.com")) {
        incidentStartedBeforeCodexFinished = !codexFinished;
        releaseSlowCodex();
        return jsonResponse({ status: { indicator: "major", description: "Overlapped Incident" } });
      }
      if (target.includes("chatgpt.com")) {
        // Fails if incident lookup waited for codex to finish first (would deadlock until safety timer).
        await Promise.race([slowCodexGate, new Promise((r) => setTimeout(r, 1_000))]);
        codexFinished = true;
        return jsonResponse(codexUsageBody());
      }
      throw new Error(`unexpected URL: ${target}`);
    });

    const report = await collectQuota({
      paths: [authPath],
      claudeCodePaths: [],
      codexAuthPath: join(dir, "missing-codex.json"),
      families: ["claude", "codex"],
      now: NOW,
      home: dir,
      checkIncidents: true,
      fetchFn,
      env: {},
      stores: [],
      allowBrowser: false,
      useStatusline: false,
    });

    assert.equal(
      incidentStartedBeforeCodexFinished,
      true,
      "Claude statuspage lookup must start while slower Codex fetch is still in flight",
    );
    assert.deepEqual(report.byFamily.claude[0].providerIncident, {
      indicator: "major",
      description: "Overlapped Incident",
    });
    assert.equal(report.byFamily.codex[0].ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L2-3, L2-6, L3-10 & L4-10: model math guards overflow dates, aligns resetsAt/now pace, fixes window inference/ranking and humanReset", () => {
  // L2-3: extreme timestamps never throw RangeError
  assert.deepEqual(parseReset(1e16, NOW), { resetsAt: null, resetsInSec: null });
  assert.deepEqual(parseResetSeconds(1e14, NOW), { resetsAt: null, resetsInSec: null });

  // L2-6: inferWindowSeconds checks daily/weekly/monthly before generic hour, and uses calendarMonthSeconds(now)
  const jan1 = Date.parse("2026-01-01T00:00:00.000Z");
  assert.equal(inferWindowSeconds({ id: "24-hour", label: "24-hour rolling", windowSeconds: null }), 86_400);
  assert.equal(inferWindowSeconds({ id: "1-hour", label: "1-hour burst", windowSeconds: null }), 3_600);
  assert.equal(inferWindowSeconds({ id: "5-hour", label: "5-hour session", windowSeconds: null }), 18_000);
  assert.equal(inferWindowSeconds({ id: "monthly", label: "Monthly window", windowSeconds: null }, jan1), 31 * 86_400);

  // L2-6: computeWindowPace derives resetsInSec from resetsAt + now consistently in calendar mode
  // (ignoring stale resetsInSec) and computes pace on day 1 of a 31-day month without explicit windowSeconds.
  const monthlyJan1 = computeWindowPace(
    {
      id: "monthly",
      label: "Monthly window",
      usedPercent: 10,
      remainingPercent: 90,
      resetsAt: "2026-02-01T00:00:00.000Z",
      resetsInSec: 31 * 86_400,
      windowSeconds: null,
      note: null,
    },
    jan1 + 15.5 * 86_400 * 1000,
  );
  assert.ok(monthlyJan1 !== null);
  assert.equal(monthlyJan1.elapsedPercent, 50);

  // L2-6: windowRank ranks 7-day / seven_day as weekly (2), 30-day as monthly (3), 24-hour as daily (1)
  assert.equal(windowRank({ id: "7-day", label: "7-day", windowSeconds: null }), 2);
  assert.equal(windowRank({ id: "seven_day", label: "Seven day", windowSeconds: null }), 2);
  assert.equal(windowRank({ id: "30-day", label: "30-day", windowSeconds: null }), 3);
  assert.equal(windowRank({ id: "24-hour", label: "24-hour", windowSeconds: null }), 1);

  // L3-10: windowFromSeconds daily tier and <= 0 guard
  assert.deepEqual(windowFromSeconds(86_400), { id: "daily", label: "Daily window" });
  assert.deepEqual(windowFromSeconds(18_000), { id: "5h", label: "5h window" });
  assert.deepEqual(windowFromSeconds(604_800), { id: "weekly", label: "Weekly window" });
  assert.deepEqual(windowFromSeconds(0), { id: "window", label: "Window" });

  // L4-10: humanReset handles undefined and NaN without rendering "reset in unknown"
  assert.equal(humanReset(undefined), "reset unknown");
  assert.equal(humanReset(Number.NaN), "reset unknown");
  assert.equal(humanReset(null), "reset unknown");
});

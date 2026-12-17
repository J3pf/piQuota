/**
 * Provider tests. Every response is a fixture; no network call is made and no
 * real credential is used.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fetchQuota as fetchClaude } from "../src/providers/claude.js";
import { fetchQuota as fetchCodex, parseResetCredits } from "../src/providers/codex.js";
import { fetchQuota as fetchAntigravity } from "../src/providers/antigravity.js";
import { fetchQuota as fetchOpenCodeGo } from "../src/providers/opencode-go.js";
import { fetchQuota as fetchCopilot } from "../src/providers/copilot.js";
import { fetchQuota as fetchOpenRouter } from "../src/providers/openrouter.js";
import { normalizeCredential } from "../src/auth/pi-auth.js";
import { runCommandAsync } from "../src/exec.js";
import { redact, requestJson } from "../src/http.js";
import {
  antigravityUsageBody,
  claudeUsageBody,
  codexUsageBody,
  jsonResponse,
  makeFakeJwt,
  routedFetch,
} from "./helpers.mjs";

const NOW = 1_800_000_000_000;

test("claude: reads five_hour and seven_day and formats the overage with its decimal scale", async () => {
  const { fetchFn, calls } = routedFetch([["api.anthropic.com", () => jsonResponse(claudeUsageBody())]]);
  const credential = normalizeCredential("anthropic", { type: "oauth", access: "sk-ant-oat01-FAKE" }, "/tmp/auth.json");
  assert.ok(credential);

  const result = await fetchClaude(credential, { now: NOW, fetchFn });
  assert.equal(result.ok, true);
  assert.equal(result.label, "Claude (Pi)");
  assert.deepEqual(result.windows.map((window) => window.id), ["5h", "weekly"]);
  assert.equal(result.windows[0].remainingPercent, 96);
  assert.match(result.windows[1].note ?? "", /29\.08 USD/);

  const headers = /** @type {Record<string, string>} */ (calls[0].init.headers);
  assert.equal(headers["anthropic-beta"], "oauth-2025-04-20");
  assert.equal(headers.Authorization, "Bearer sk-ant-oat01-FAKE");
});

test("claude: a 401 degrades with a re-login hint instead of throwing", async () => {
  const { fetchFn } = routedFetch([["api.anthropic.com", () => jsonResponse({}, { status: 401 })]]);
  const credential = normalizeCredential("anthropic", { type: "oauth", access: "sk-ant-oat01-FAKE" }, "/tmp/auth.json");
  assert.ok(credential);
  const result = await fetchClaude(credential, { now: NOW, fetchFn });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /use any Claude model in Pi/);
});

test("codex: maps primary/secondary windows by their real length and sends chatgpt-account-id", async () => {
  const access = makeFakeJwt({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_fixture", chatgpt_plan_type: "plus" },
    exp: 1_900_000_000,
  });
  const { fetchFn, calls } = routedFetch([["chatgpt.com", () => jsonResponse(codexUsageBody())]]);
  const credential = normalizeCredential("openai-codex", { type: "oauth", access, refresh: "rt.1.fake" }, "/tmp/auth.json");
  assert.ok(credential);

  const result = await fetchCodex(credential, { now: NOW, fetchFn });
  assert.equal(result.ok, true);
  assert.equal(result.plan, "plus");
  assert.deepEqual(result.windows.map((window) => window.id), ["5h", "weekly"]);
  assert.deepEqual(result.windows.map((window) => window.windowSeconds), [18000, 604800]);

  const headers = /** @type {Record<string, string>} */ (calls[0].init.headers);
  assert.equal(headers["chatgpt-account-id"], "acct_fixture");
  assert.equal(headers.originator, "codex_cli_rs");
});

test("codex: an unrecognized body degrades rather than reporting empty windows", async () => {
  const { fetchFn } = routedFetch([["chatgpt.com", () => jsonResponse({ plan_type: "plus" })]]);
  const credential = normalizeCredential("openai-codex", { type: "oauth", access: "a.b.c", refresh: "rt.1.fake" }, "/tmp/auth.json");
  assert.ok(credential);
  const result = await fetchCodex(credential, { now: NOW, fetchFn });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /no primary\/secondary window/);
});

test("antigravity: labels multi-group buckets and always sends the CLI user agent", async () => {
  const { fetchFn, calls } = routedFetch([["cloudcode", () => jsonResponse(antigravityUsageBody())]]);
  const credential = normalizeCredential("antigravity", {
    type: "oauth",
    access: "ya29.FAKE",
    refresh: "1//FAKE",
    projectId: "fixture-project",
    email: "fixture@example.com",
  }, "/tmp/auth.json");
  assert.ok(credential);

  const result = await fetchAntigravity(credential, { now: NOW, fetchFn, refresh: false });
  assert.equal(result.ok, true);
  const labels = result.windows.map((window) => window.label);
  assert.equal(labels.some((label) => label.startsWith("Gemini · ")), true);
  assert.equal(labels.some((label) => label.startsWith("Claude/GPT · ")), true);
  assert.equal(new Set(result.windows.map((window) => window.id)).size, result.windows.length);

  const window = result.windows.find((entry) => entry.label === "Gemini · weekly");
  assert.ok(window);
  assert.ok(Math.abs((window.usedPercent ?? 0) - 1.77) < 0.001, `usedPercent was ${window.usedPercent}`);
  assert.equal(window.resetsAt, new Date("2030-01-08T08:06:47Z").toISOString());

  const headers = /** @type {Record<string, string>} */ (calls[0].init.headers);
  assert.match(headers["User-Agent"], /^antigravity\/cli\//);
  assert.equal(JSON.parse(/** @type {string} */ (calls[0].init.body)).project, "fixture-project");
});

test("antigravity: the license 403 becomes an actionable message", async () => {
  const { fetchFn } = routedFetch([
    ["cloudcode", () => jsonResponse({ error: { code: 403, message: "You do not have a valid license" } }, { status: 403 })],
  ]);
  const credential = normalizeCredential("antigravity", {
    type: "oauth",
    access: "ya29.FAKE",
    refresh: "1//FAKE",
    projectId: "fixture-project",
  }, "/tmp/auth.json");
  assert.ok(credential);
  const result = await fetchAntigravity(credential, { now: NOW, fetchFn, refresh: false });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Antigravity token rejected|quota request failed/);
});

test("opencode-go: without dashboard credentials it degrades and explains the missing fields", async () => {
  const { fetchFn: directFetchFn } = routedFetch([
    [
      "opencode.ai/zen/go/v1/usage",
      () =>
        jsonResponse({
          usage: {
            rolling: { usagePercent: 18, resetInSec: 7200, usageDollars: 2.16, limitDollars: 12 },
            weekly: { usagePercent: 40, resetInSec: 345600 },
            monthly: { usagePercent: 25, resetInSec: 1200000 },
          },
        }),
    ],
  ]);
  const credential = normalizeCredential("opencode-go", { type: "api_key", key: "sk-FAKE-zen" }, "/tmp/auth.json");
  assert.ok(credential);

  const directResult = await fetchOpenCodeGo(credential, { now: NOW, fetchFn: directFetchFn, env: {}, stores: [], allowBrowser: false });
  assert.equal(directResult.ok, true, "reads Go quota directly from /zen/go/v1/usage with API key and zero cookies");
  assert.equal(directResult.windows.length, 3);
  assert.equal(directResult.windows[0].id, "5h");
  assert.equal(directResult.windows[0].usedPercent, 18);
  assert.equal(directResult.windows[0].note, "$2.16 / $12.00");

  const { fetchFn } = routedFetch([["opencode.ai/zen", () => jsonResponse({ object: "list", data: [{ id: "m1" }] })]]);
  const result = await fetchOpenCodeGo(credential, { now: NOW, fetchFn, env: {}, stores: [], allowBrowser: false });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Pi OpenCode key is valid \(1 Zen models visible\)/);
  assert.match(result.error ?? "", /no auth cookie/);
  assert.match(result.error ?? "", /piquota auth opencode/);
});

test("opencode-go: a rejected Zen key is reported as a credential problem", async () => {
  const { fetchFn } = routedFetch([["opencode.ai/zen", () => jsonResponse({}, { status: 401 })]]);
  const credential = normalizeCredential("opencode-go", { type: "api_key", key: "sk-FAKE-zen" }, "/tmp/auth.json");
  assert.ok(credential);
  const result = await fetchOpenCodeGo(credential, { now: NOW, fetchFn, env: {}, stores: [], allowBrowser: false });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /rejected by OpenCode Zen/);
});

test("redact removes credentials and e-mails from any leaked text", () => {
  const text = "Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature for user@example.com key sk-ant-oat01-abcdef token ya29.abcdef";
  const cleaned = redact(text);
  assert.equal(cleaned.includes("user@example.com"), false);
  assert.equal(cleaned.includes("abcdef"), false);
  assert.equal(cleaned.includes("<email>"), true);

  const cookieText = "Cookie: __Host-console_session=s%3Asecret123; auth=secret456; other=ok";
  const cleanedCookies = redact(cookieText);
  assert.equal(cleanedCookies.includes("secret123"), false);
  assert.equal(cleanedCookies.includes("secret456"), false);
  assert.equal(cleanedCookies.includes("__Host-console_session=<redacted>"), true);
  assert.equal(cleanedCookies.includes("auth=<redacted>"), true);
  assert.equal(cleanedCookies.includes("other=ok"), true);

  const bearerText = "Authorization: Bearer my-secret-token-12345";
  const cleanedBearer = redact(bearerText);
  assert.equal(cleanedBearer.includes("my-secret-token-12345"), false);
  assert.equal(cleanedBearer.includes("Bearer <redacted>"), true);
});

test("a throttled family is paused instead of hammered, and recovers", async () => {
  const { backoffState, clearBackoff, isThrottled, recordBackoff, retryAfterFromError, resolveBackoffPath } =
    await import("../src/providers/backoff.js");
  const { collectQuota } = await import("../src/engine.js");
  const { fileURLToPath } = await import("node:url");
  const FIXTURE = fileURLToPath(new URL("./fixtures/fake-auth.json", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-backoff-"));
  const NOW = 1_800_000_000_000;

  assert.equal(isThrottled("Claude usage request failed: rate limited (HTTP 429); retry in 12s"), true);
  assert.equal(isThrottled("Claude usage request failed: HTTP 500"), false);
  assert.equal(retryAfterFromError("rate limited (HTTP 429); retry in 212s"), 212);
  assert.equal(retryAfterFromError("no hint"), null);

  // A short retry-after is floored so we never retry immediately.
  const recorded = recordBackoff("claude", { retryAfterSec: 5, now: NOW, home: dir });
  assert.match(resolveBackoffPath({ home: dir }), /backoff\.json$/);
  assert.ok(recorded.seconds >= 300, `floor was not applied: ${recorded.seconds}`);
  assert.equal(backoffState("claude", { now: NOW, home: dir }).active, true);
  assert.equal(backoffState("claude", { now: NOW + 400_000, home: dir }).active, false);

  // While paused, the engine skips the network call entirely.
  const calls = [];
  const fetchFn = /** @type {typeof fetch} */ (async (url) => {
    calls.push(String(url));
    return jsonResponse({ five_hour: { utilization: 4 }, seven_day: { utilization: 11 } });
  });
  const paused = await collectQuota({
    paths: [FIXTURE], claudeCodePaths: [], families: ["claude"], now: NOW, fetchFn, env: {}, stores: [], allowBrowser: false,
    home: dir,
  });
  assert.equal(paused.providers[0].ok, false);
  assert.match(paused.providers[0].error ?? "", /backing off/);
  assert.equal(calls.length, 0, "the throttled family must not be called");

  const after = await collectQuota({
    paths: [FIXTURE], claudeCodePaths: [], families: ["claude"], now: NOW + 400_000, fetchFn, env: {}, stores: [], allowBrowser: false,
    home: dir,
  });
  assert.equal(after.providers[0].ok, true);
  assert.equal(calls.length, 1);
  // A successful fetch clears the backoff itself, so there is nothing left to clear.
  assert.equal(backoffState("claude", { now: NOW + 400_000, home: dir }).active, false);
  assert.equal(clearBackoff("claude", { home: dir }), false);
});

test("auth failures supersede throttling: isAuthFailure and backoff clearing", async () => {
  const { isAuthFailure, recordBackoff, backoffState } = await import("../src/providers/backoff.js");
  const { collectQuota } = await import("../src/engine.js");
  const { fileURLToPath } = await import("node:url");
  const FIXTURE = fileURLToPath(new URL("./fixtures/fake-auth.json", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-auth-priority-"));
  const NOW = 1_800_000_000_000;

  assert.equal(isAuthFailure("sign-in expired (HTTP 401)"), true);
  assert.equal(isAuthFailure("Claude Code token expired or rejected; run `claude` once to refresh it"), true);
  assert.equal(isAuthFailure("HTTP 403: Forbidden"), true);
  assert.equal(isAuthFailure("rate limited (HTTP 429)"), false);
  assert.equal(isAuthFailure("rate limited (HTTP 429); retry in 401s"), false);
  assert.equal(isAuthFailure("ECONNREFUSED 127.0.0.1:4010"), false);
  assert.equal(isAuthFailure("timed out after 15000ms"), false);
  assert.equal(isAuthFailure(null), false);

  // Set an active backoff for claude
  recordBackoff("claude", { retryAfterSec: 600, now: NOW, home: dir });
  assert.equal(backoffState("claude", { now: NOW, home: dir }).active, true);

  // When fetch encounters a 401 (auth failure), backoff must be cleared immediately
  const fetchFn = /** @type {typeof fetch} */ (async () => {
    return new Response(JSON.stringify({ error: { message: "OAuth token expired" } }), {
      status: 401,
      statusText: "Unauthorized",
      headers: { "content-type": "application/json" },
    });
  });

  // Call with now = 1_900_000_000_000 where the token in FIXTURE (expires 1_893_456_000_000) is expired:
  // it must clear the throttle upfront and run the check
  const EXPIRED_NOW = 1_900_000_000_000;
  recordBackoff("claude", { retryAfterSec: 600, now: EXPIRED_NOW, home: dir });
  assert.equal(backoffState("claude", { now: EXPIRED_NOW, home: dir }).active, true);

  const result = await collectQuota({
    paths: [FIXTURE],
    claudeCodePaths: [],
    families: ["claude"],
    now: EXPIRED_NOW,
    fetchFn,
    env: {},
    stores: [],
    allowBrowser: false,
    home: dir,
  });

  // Backoff must now be inactive because expired credential cleared it upfront
  assert.equal(backoffState("claude", { now: EXPIRED_NOW, home: dir }).active, false);
  assert.equal(result.providers[0].ok, false);
  assert.match(result.providers[0].error ?? "", /expired|rejected/i);
});

test("antigravity: refreshable expired on-disk token preserves backoff, updates expiresInMin on refresh, and short-circuits failed refresh", async () => {
  const { recordBackoff, backoffState } = await import("../src/providers/backoff.js");
  const { collectQuota } = await import("../src/engine.js");
  const { fileURLToPath } = await import("node:url");
  const FIXTURE = fileURLToPath(new URL("./fixtures/fake-auth.json", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-agy-refresh-"));
  const EXPIRED_NOW = 1_900_000_000_000;

  // 1. When Antigravity has a refresh token, an active 429 backoff is NOT cleared before refresh
  recordBackoff("antigravity", { retryAfterSec: 600, now: EXPIRED_NOW, home: dir });
  const throttled = await collectQuota({
    paths: [FIXTURE],
    claudeCodePaths: [],
    families: ["antigravity"],
    now: EXPIRED_NOW,
    fetchFn: async () => {
      throw new Error("must not be called while throttled");
    },
    env: {},
    stores: [],
    allowBrowser: false,
    home: dir,
  });
  assert.equal(backoffState("antigravity", { now: EXPIRED_NOW, home: dir }).active, true);
  assert.equal(throttled.providers[0].expiresInMin, null, "throttled refreshable credential must not stamp negative expiresInMin");

  // 2. When refresh succeeds, expiresInMin reflects the newly refreshed token and no expired warning is emitted
  const dir2 = mkdtempSync(join(tmpdir(), "pi-quota-agy-refresh-ok-"));
  const refreshed = await collectQuota({
    paths: [FIXTURE],
    claudeCodePaths: [],
    families: ["antigravity"],
    now: EXPIRED_NOW,
    env: {
      ANTIGRAVITY_CLIENT_ID: "custom-client-id",
      ANTIGRAVITY_CLIENT_SECRET: "custom-client-secret",
    },
    fetchFn: async (url, init) => {
      if (String(url).includes("oauth2.googleapis.com")) {
        assert.match(String(init?.body ?? ""), /custom-client-id/);
        return jsonResponse({ access_token: "ya29.fresh.token_part", expires_in: 3600 });
      }
      return jsonResponse({
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              {
                bucketId: "seven-day",
                displayName: "Weekly Limit Remaining",
                remainingFraction: 0.8,
                resetTime: "2030-01-02T00:00:00Z",
              },
            ],
          },
        ],
      });
    },
    stores: [],
    allowBrowser: false,
    home: dir2,
  });
  assert.equal(refreshed.providers[0].ok, true);
  assert.equal(refreshed.providers[0].expiresInMin, 60);
  assert.equal(refreshed.warnings.length, 0);
  assert.equal(refreshed.providers[0].windows[0].id, "weekly");

  // 3. When refresh fails on an already-expired token, Cloud Code is not called with the dead token
  let cloudCodeCalls = 0;
  const failedRefresh = await collectQuota({
    paths: [FIXTURE],
    claudeCodePaths: [],
    families: ["antigravity"],
    now: EXPIRED_NOW,
    fetchFn: async (url) => {
      if (String(url).includes("oauth2.googleapis.com")) {
        return new Response("upstream 503", { status: 503 });
      }
      cloudCodeCalls += 1;
      return new Response("unauthorized", { status: 401 });
    },
    env: {},
    stores: [],
    allowBrowser: false,
    home: dir2,
  });
  assert.equal(cloudCodeCalls, 0);
  assert.equal(failedRefresh.providers[0].ok, false);
  assert.match(failedRefresh.providers[0].error ?? "", /refresh failed/i);
});

test("claude: out-of-range decimal_places in extra_usage degrades gracefully without RangeError", async () => {
  const { fetchQuota } = await import("../src/providers/claude.js");
  const result = await fetchQuota(
    {
      provider: "anthropic",
      family: "claude",
      label: "Claude (Pi)",
      source: "/tmp/fake",
      identity: "user@example.com",
      access: "sk-ant-oat01-fake",
      kind: "oauth",
    },
    {
      now: 1_800_000_000_000,
      fetchFn: async () =>
        jsonResponse({
          five_hour: { utilization: 12, resets_at: "2030-01-01T05:00:00Z" },
          seven_day: { utilization: 15, resets_at: "2030-01-07T00:00:00Z" },
          extra_usage: { is_enabled: true, used_credits: 250, decimal_places: 999, currency: "USD" },
        }),
    },
  );
  assert.equal(result.ok, true);
  assert.match(result.windows[1].note ?? "", /extra usage 250 USD/);
});

test("opencode-go: skips redundant /zen/v1/models call when /zen/go/v1/usage already returned 401", async () => {
  const { fetchQuota } = await import("../src/providers/opencode-go.js");
  let modelsCalled = 0;
  const result = await fetchQuota(
    {
      provider: "opencode-go",
      family: "opencode-go",
      label: "OpenCode Go (Pi)",
      source: "/tmp/fake",
      identity: "opencode-user",
      key: "sk-opencode-expired",
      kind: "api_key",
    },
    {
      now: 1_800_000_000_000,
      stores: [],
      allowBrowser: false,
      env: {},
      home: mkdtempSync(join(tmpdir(), "pi-quota-oc-401-")),
      fetchFn: async (url) => {
        if (String(url).includes("/zen/v1/models")) {
          modelsCalled += 1;
        }
        return jsonResponse({ error: { code: "api_key_expired" } }, { status: 401 });
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(modelsCalled, 0, "must not call /zen/v1/models when /zen/go/v1/usage already returned 401");
  assert.match(result.error ?? "", /rejected by OpenCode Zen/);
});

test("antigravity: caches discovered projectId in state directory so subsequent calls skip loadCodeAssist", async () => {
  const { fetchQuota } = await import("../src/providers/antigravity.js");
  const home = mkdtempSync(join(tmpdir(), "pi-quota-agy-proj-"));
  let loadCodeAssistCalls = 0;
  let dailyCalls = 0;
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.startsWith("https://daily-cloudcode-pa.googleapis.com")) {
      dailyCalls += 1;
      return jsonResponse({}, { status: 503 });
    }
    if (u.includes("loadCodeAssist")) {
      loadCodeAssistCalls += 1;
      return jsonResponse({ cloudaicompanionProject: "cached-proj-12345678" });
    }
    return jsonResponse({
      paidTier: "google-ai-pro",
      groups: [
        {
          displayName: "Gemini",
          buckets: [{ bucketId: "five-hour", remainingFraction: 0.75, resetTime: "2030-01-01T05:00:00Z" }],
        },
      ],
    });
  };
  const credential = {
    provider: "antigravity",
    family: "antigravity",
    label: "Antigravity (Pi)",
    source: "/tmp/fake",
    identity: "agy-user@example.com",
    access: "ya29.valid",
    expiresAtMs: 1_800_003_600_000,
    projectId: null,
    kind: "oauth",
  };

  const first = await fetchQuota(credential, { now: 1_800_000_000_000, fetchFn, home, env: {} });
  assert.equal(first.ok, true);
  assert.equal(loadCodeAssistCalls, 1);
  assert.equal(dailyCalls, 1);

  const second = await fetchQuota(credential, { now: 1_800_000_000_000, fetchFn, home, env: {} });
  assert.equal(second.ok, true);
  assert.equal(loadCodeAssistCalls, 1, "second call must use cached projectId without calling loadCodeAssist");
  assert.equal(dailyCalls, 1, "second call must prioritize the cached working cloudBase without retrying the failing daily host");

  // Verify project cache hashes the email identity instead of persisting raw email on disk
  const cachePath = join(home, ".local", "state", "pi-quota", "antigravity-projects.json");
  const rawCache = readFileSync(cachePath, "utf-8");
  assert.equal(rawCache.includes("agy-user@example.com"), false, "raw email must not be persisted as cache key");
  assert.match(rawCache, /cached-proj-12345678/);
});

test("antigravity: loadCodeAssist 429 and 503 errors are preserved instead of overwritten as missing project id", async () => {
  const credential = {
    provider: "antigravity",
    family: "antigravity",
    label: "Antigravity (Pi)",
    source: "/tmp/fake",
    identity: "agy-err@example.com",
    access: "ya29.valid",
    expiresAtMs: NOW + 3_600_000,
    projectId: null,
    kind: "oauth",
  };

  const rateLimited = await fetchAntigravity(credential, {
    now: NOW,
    fetchFn: async () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }),
  });
  assert.equal(rateLimited.ok, false);
  assert.match(rateLimited.error ?? "", /HTTP 429|rate limited/i);
  assert.equal(rateLimited.updatedAt, new Date(NOW).toISOString());

  const unavailable = await fetchAntigravity(credential, {
    now: NOW,
    fetchFn: async () => new Response("backend down", { status: 503 }),
  });
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.error ?? "", /HTTP 503/);
  assert.equal((unavailable.error ?? "").includes("has no Cloud Code project id"), false);
});

test("antigravity: project cache reads legacy raw-email keys and prioritizes options.home over XDG_STATE_HOME", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-agy-legacy-"));
  const ignoredXdg = mkdtempSync(join(tmpdir(), "pi-quota-agy-xdg-"));
  const stateDir = join(home, ".local", "state", "pi-quota");
  mkdirSync(stateDir, { recursive: true });
  const cachePath = join(stateDir, "antigravity-projects.json");
  writeFileSync(
    cachePath,
    JSON.stringify({ "legacy@example.com": { projectId: "legacy-proj-99", base: "https://cloudcode-pa.googleapis.com" } }),
  );

  let loadCodeAssistCalls = 0;
  const fetchFn = async (url) => {
    if (String(url).includes("loadCodeAssist")) {
      loadCodeAssistCalls += 1;
      return jsonResponse({}, { status: 500 });
    }
    return jsonResponse({
      paidTier: "google-ai-pro",
      groups: [
        {
          displayName: "Gemini",
          buckets: [{ bucketId: "five-hour", remainingFraction: 0.9, resetTime: "2030-01-01T05:00:00Z" }],
        },
      ],
    });
  };
  const credential = {
    provider: "antigravity",
    family: "antigravity",
    label: "Antigravity (Pi)",
    source: "/tmp/fake",
    identity: "legacy@example.com",
    access: "ya29.valid",
    expiresAtMs: NOW + 3_600_000,
    projectId: null,
    kind: "oauth",
  };

  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = ignoredXdg;
  try {
    const result = await fetchAntigravity(credential, {
      now: NOW,
      fetchFn,
      home,
    });
    assert.equal(result.ok, true);
    assert.equal(loadCodeAssistCalls, 0, "must read legacy key from options.home, ignoring ambient XDG_STATE_HOME");
    assert.equal(readFileSync(cachePath, "utf-8").includes("legacy@example.com"), false, "migrates legacy raw key to hashed key");
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  }
});

test("copilot: reads snapshots, handles unlimited, 401, missing token, and malformed payloads", async () => {
  const credential = {
    provider: "github-copilot",
    family: "copilot",
    label: "GitHub Copilot (Pi)",
    source: "/tmp/auth.json",
    identity: "copilot-user",
    refresh: "ghu_FAKE_TOKEN_1234567890",
    access: "tid=short-lived",
    kind: "oauth",
  };

  const healthy = await fetchCopilot(credential, {
    now: NOW,
    fetchFn: async (_url, init) => {
      const headers = /** @type {Record<string, string>} */ (init?.headers);
      assert.equal(headers.Authorization, "token ghu_FAKE_TOKEN_1234567890");
      return jsonResponse({
        copilot_plan: "individual",
        quota_reset_date_utc: "2030-02-01T00:00:00Z",
        quota_snapshots: {
          premium_interactions: { entitlement: 300, remaining: 240, percent_remaining: 80, unlimited: false },
          chat: { unlimited: true },
        },
      });
    },
  });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.plan, "individual");
  assert.equal(healthy.windows.length, 1);
  assert.equal(healthy.windows[0].remainingPercent, 80);
  assert.equal(healthy.windows[0].note, "60/300 requests");

  const unlimited = await fetchCopilot(credential, {
    now: NOW,
    fetchFn: async () =>
      jsonResponse({
        copilot_plan: "enterprise",
        quota_snapshots: { premium_interactions: { unlimited: true } },
      }),
  });
  assert.equal(unlimited.ok, true);
  assert.equal(unlimited.windows[0].remainingPercent, 100);
  assert.equal(unlimited.windows[0].note, "unlimited");

  const rejected = await fetchCopilot(credential, {
    now: NOW,
    fetchFn: async () => jsonResponse({}, { status: 401 }),
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error ?? "", /expired or rejected/i);
  assert.equal(rejected.updatedAt, new Date(NOW).toISOString());

  const missing = await fetchCopilot({ ...credential, refresh: undefined, access: undefined, key: undefined }, { now: NOW });
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /no github-copilot token/);

  const malformed = await fetchCopilot(credential, {
    now: NOW,
    fetchFn: async () => jsonResponse({ copilot_plan: "individual", quota_snapshots: {} }),
  });
  assert.equal(malformed.ok, false);
  assert.match(malformed.error ?? "", /no recognizable quota_snapshots/);
});

test("openrouter: covers per-key limit, /credits fallback, spend-only, 401, missing key, and malformed payloads", async () => {
  const credential = {
    provider: "openrouter",
    family: "openrouter",
    label: "OpenRouter (Pi)",
    source: "/tmp/auth.json",
    identity: "or-user",
    key: "sk-or-v1-FAKE_KEY_12345",
    kind: "api_key",
  };

  const limited = await fetchOpenRouter(credential, {
    now: NOW,
    fetchFn: async () =>
      jsonResponse({
        data: { label: "prod-key", limit: 20, limit_remaining: 15, is_free_tier: false },
      }),
  });
  assert.equal(limited.ok, true);
  assert.equal(limited.account, "prod-key");
  assert.equal(limited.plan, "paid");
  assert.equal(limited.windows[0].usedPercent, 25);
  assert.equal(limited.windows[0].note, "$5.00 / $20.00");

  const creditsFallback = await fetchOpenRouter(credential, {
    now: NOW,
    fetchFn: async (url) => {
      if (String(url).endsWith("/credits")) {
        return jsonResponse({ data: { total_credits: 50, total_usage: 10 } });
      }
      return jsonResponse({ data: { limit: null, is_free_tier: false } });
    },
  });
  assert.equal(creditsFallback.ok, true);
  assert.equal(creditsFallback.windows[0].label, "Credits");
  assert.equal(creditsFallback.windows[0].usedPercent, 20);
  assert.equal(creditsFallback.windows[0].note, "$10.00 / $50.00");

  const spendOnly = await fetchOpenRouter(credential, {
    now: NOW,
    fetchFn: async (url) => {
      if (String(url).endsWith("/credits")) {
        return jsonResponse({}, { status: 403 });
      }
      return jsonResponse({ data: { limit: null, usage_daily: 1.25, usage_weekly: 4.5, usage_monthly: 9.75, is_free_tier: true } });
    },
  });
  assert.equal(spendOnly.ok, true);
  assert.equal(spendOnly.plan, "free");
  assert.equal(spendOnly.windows[0].label, "Spend (no cap)");
  assert.equal(spendOnly.windows[0].note, "today $1.25 · 7d $4.50 · 30d $9.75");

  const rejected = await fetchOpenRouter(credential, {
    now: NOW,
    fetchFn: async () => jsonResponse({}, { status: 401 }),
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error ?? "", /API key rejected/);
  assert.equal(rejected.updatedAt, new Date(NOW).toISOString());

  const missing = await fetchOpenRouter({ ...credential, key: undefined, access: undefined }, { now: NOW });
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /no openrouter API key/);

  const malformed = await fetchOpenRouter(credential, {
    now: NOW,
    fetchFn: async (url) => {
      if (String(url).endsWith("/credits")) return jsonResponse({}, { status: 404 });
      return jsonResponse({ data: {} });
    },
  });
  assert.equal(malformed.ok, false);
  assert.match(malformed.error ?? "", /no recognizable key limit or usage fields/);
});

test("http: requestJson covers timeout/AbortError, HTTP-date Retry-After, redact-before-slice JWT, st_ redaction, and invalid JSON", async () => {
  // st_ session token redaction
  const sessionText = "session token st_abc12345_secret_token_999 leaked";
  const redactedSession = redact(sessionText);
  assert.equal(redactedSession.includes("abc12345"), false);
  assert.match(redactedSession, /st_<redacted>/);

  // AbortError / timeout
  const timedOut = await requestJson("https://example.invalid/slow", {
    timeoutMs: 25,
    fetchFn: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.status, 0);
  assert.equal(timedOut.error, "timed out after 25ms");

  // HTTP-date Retry-After on 429
  const futureDate = new Date(Date.now() + 120_000).toUTCString();
  const throttled = await requestJson("https://example.invalid/429", {
    fetchFn: async () => new Response("rate limited", { status: 429, headers: { "retry-after": futureDate } }),
  });
  assert.equal(throttled.ok, false);
  assert.equal(throttled.status, 429);
  assert.match(throttled.error ?? "", /retry in \d+s/);

  // Redact BEFORE slicing on non-2xx so a JWT straddling byte 200 is never bisected
  const jwt = makeFakeJwt({ sub: "secret-user-payload-1234567890", scope: "admin" });
  const prefix = "x".repeat(185);
  const badStatus = await requestJson("https://example.invalid/500", {
    fetchFn: async () => new Response(`${prefix} ${jwt} trailing`, { status: 500 }),
  });
  assert.equal(badStatus.ok, false);
  assert.equal(badStatus.status, 500);
  assert.equal((badStatus.error ?? "").includes("eyJ"), false, "bisected JWT prefix must never leak");
  assert.match(badStatus.error ?? "", /<jwt>/);

  // Invalid JSON response redacts text
  const invalidJson = await requestJson("https://example.invalid/html", {
    fetchFn: async () => new Response("<html>user@example.com st_1234567890abcdef</html>", { status: 200 }),
  });
  assert.equal(invalidJson.ok, false);
  assert.equal(invalidJson.error, "response was not valid JSON");
  assert.equal((invalidJson.text ?? "").includes("user@example.com"), false);
  assert.equal((invalidJson.text ?? "").includes("1234567890abcdef"), false);
});

test("exec: runCommandAsync handles success, non-zero exit, timeout, and missing binary without rejecting", async () => {
  const ok = await runCommandAsync(process.execPath, ["-e", 'process.stdout.write("hello")'], { timeoutMs: 5_000 });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, "hello");
  assert.equal(ok.error, null);
  assert.equal(ok.timedOut, false);

  const nonZero = await runCommandAsync(process.execPath, ["-e", 'process.stderr.write("boom"); process.exit(2)'], { timeoutMs: 5_000 });
  assert.equal(nonZero.status, 2);
  assert.equal(nonZero.stderr, "boom");
  assert.equal(nonZero.error, null);
  assert.equal(nonZero.timedOut, false);

  const timedOut = await runCommandAsync(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 50 });
  assert.equal(timedOut.status, null);
  assert.equal(timedOut.timedOut, true);
  assert.match(timedOut.error ?? "", /ETIMEDOUT|timed out/i);

  const missing = await runCommandAsync("/nonexistent/pi-quota-binary-xyz", [], { timeoutMs: 5_000 });
  assert.equal(missing.status, null);
  assert.equal(missing.timedOut, false);
  assert.match(missing.error ?? "", /ENOENT/);
});

test("claude, codex, and antigravity stamp deterministic updatedAt from injected now on degraded results", async () => {
  const expectedIso = new Date(NOW).toISOString();

  const claudeMissing = await fetchClaude(
    { provider: "anthropic", family: "claude", label: "Claude (Pi)", source: "/tmp/auth.json", identity: "u", kind: "oauth" },
    { now: NOW },
  );
  assert.equal(claudeMissing.ok, false);
  assert.equal(claudeMissing.updatedAt, expectedIso);

  const claude401 = await fetchClaude(
    { provider: "anthropic", family: "claude", label: "Claude (Pi)", source: "/tmp/auth.json", identity: "u", access: "sk-ant-x", kind: "oauth" },
    { now: NOW, fetchFn: async () => jsonResponse({}, { status: 401 }) },
  );
  assert.equal(claude401.updatedAt, expectedIso);

  const codexMissing = await fetchCodex(
    { provider: "openai-codex", family: "codex", label: "Codex (Pi)", source: "/tmp/auth.json", identity: "u", kind: "oauth" },
    { now: NOW },
  );
  assert.equal(codexMissing.ok, false);
  assert.equal(codexMissing.updatedAt, expectedIso);

  const codex401 = await fetchCodex(
    { provider: "openai-codex", family: "codex", label: "Codex (Pi)", source: "/tmp/auth.json", identity: "u", access: "tok", kind: "oauth" },
    { now: NOW, fetchFn: async () => jsonResponse({}, { status: 401 }) },
  );
  assert.equal(codex401.updatedAt, expectedIso);

  const agyMissing = await fetchAntigravity(
    { provider: "antigravity", family: "antigravity", label: "Antigravity (Pi)", source: "/tmp/auth.json", identity: "u", kind: "oauth" },
    { now: NOW },
  );
  assert.equal(agyMissing.ok, false);
  assert.equal(agyMissing.updatedAt, expectedIso);
});

test("antigravity (P-H9 & L-M6): breaks host loop on 401, caches base only after quota succeeds, checks !access before !projectId, and disambiguates colliding shortGroup IDs", async () => {
  // 1. Breaks host loop immediately on HTTP 401 (does not retry second host)
  const hostsCalled401 = [];
  const cred401 = {
    provider: "antigravity",
    family: "antigravity",
    label: "Antigravity (Pi)",
    source: "/tmp/auth.json",
    identity: "agy401@example.com",
    access: "ya29.dead",
    expiresAtMs: NOW + 3_600_000,
    projectId: "proj-1",
    kind: "oauth",
  };
  const res401 = await fetchAntigravity(cred401, {
    now: NOW,
    fetchFn: async (url) => {
      hostsCalled401.push(String(url));
      return jsonResponse({}, { status: 401 });
    },
  });
  assert.equal(res401.ok, false);
  assert.equal(hostsCalled401.length, 1, "HTTP 401 must break host loop immediately");

  // 2. Persists cached `base` only after retrieveUserQuotaSummary succeeds (not when only loadCodeAssist succeeded)
  const home = mkdtempSync(join(tmpdir(), "pi-quota-agy-base-cache-"));
  const credBase = {
    provider: "antigravity",
    family: "antigravity",
    label: "Antigravity (Pi)",
    source: "/tmp/auth.json",
    identity: "agybase@example.com",
    access: "ya29.good",
    expiresAtMs: NOW + 3_600_000,
    projectId: null,
    kind: "oauth",
  };
  const resBase = await fetchAntigravity(credBase, {
    now: NOW,
    home,
    env: {},
    fetchFn: async (url) => {
      const u = String(url);
      if (u.startsWith("https://daily-cloudcode-pa.googleapis.com") && u.includes("loadCodeAssist")) {
        return jsonResponse({ cloudaicompanionProject: "proj-daily-found" });
      }
      if (u.startsWith("https://daily-cloudcode-pa.googleapis.com") && u.includes("retrieveUserQuotaSummary")) {
        return jsonResponse({}, { status: 503 });
      }
      return jsonResponse({
        groups: [
          {
            displayName: "Claude Models",
            buckets: [{ bucketId: "claude-5h", window: "5h", remainingFraction: 0.9 }],
          },
          {
            displayName: "GPT Models",
            buckets: [{ bucketId: "gpt-5h", window: "5h", remainingFraction: 0.8 }],
          },
        ],
      });
    },
  });
  assert.equal(resBase.ok, true);
  // Colliding shortGroup ("Claude/GPT" for both "Claude Models" and "GPT Models") produces unique IDs
  assert.equal(resBase.windows.length, 2);
  assert.equal(new Set(resBase.windows.map((w) => w.id)).size, 2, "colliding shortGroup IDs must be disambiguated");
  assert.deepEqual(resBase.windows.map((w) => w.id), ["claude-models-5h", "gpt-models-5h"]);

  // Verify persisted base is prod cloudcode-pa (where quota succeeded), NOT daily-cloudcode-pa
  const cachePath = join(home, ".local", "state", "pi-quota", "antigravity-projects.json");
  const cacheObj = JSON.parse(readFileSync(cachePath, "utf-8"));
  const entry = Object.values(cacheObj)[0];
  assert.equal(entry.projectId, "proj-daily-found");
  assert.equal(entry.base, "https://cloudcode-pa.googleapis.com");

  // 3. Checks !account.access before !projectId when refresh is disabled and no access token exists
  const noAccessCred = {
    provider: "antigravity",
    family: "antigravity",
    label: "Antigravity (Pi)",
    source: "/tmp/auth.json",
    identity: "noaccess@example.com",
    refresh: "1//only-refresh",
    projectId: null,
    kind: "oauth",
  };
  const noAccessRes = await fetchAntigravity(noAccessCred, { now: NOW, refresh: false });
  assert.equal(noAccessRes.ok, false);
  assert.match(noAccessRes.error ?? "", /access token/i);
  assert.equal((noAccessRes.error ?? "").includes("project id"), false);
});

test("openrouter (P-M4 & L-M5): parallel /key+/credits with 403 memoization, limit_reset semantics, semantic IDs, null % on uncapped/$0, and usage_weekly", async () => {
  const credential = {
    provider: "openrouter",
    family: "openrouter",
    label: "OpenRouter (Pi)",
    source: "/tmp/auth.json",
    identity: "or-user",
    key: "sk-or-v1-MEMO_TEST_KEY",
    kind: "api_key",
  };

  // 1. limit_reset ("daily", "weekly", "monthly") + semantic id "limit"
  const fixedNow = Date.parse("2026-10-07T12:00:00.000Z"); // Wednesday (October = 31 days)
  for (const [resetMode, expectedReset, expectedSec] of [
    ["daily", "2026-10-08T00:00:00.000Z", 86_400],
    ["weekly", "2026-10-12T00:00:00.000Z", 7 * 86_400],
    ["monthly", "2026-11-01T00:00:00.000Z", 31 * 86_400],
  ]) {
    const res = await fetchOpenRouter(credential, {
      now: fixedNow,
      fetchFn: async () => jsonResponse({
        data: { label: "k", limit: 10, limit_remaining: 7, limit_reset: resetMode, is_free_tier: false },
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.windows[0].id, "limit");
    assert.equal(res.windows[0].resetsAt, expectedReset);
    assert.equal(res.windows[0].windowSeconds, expectedSec);
  }

  // 2. Parallel /key + /credits on first call, and 403 memoization skips /credits on 2nd call
  let inFlight = 0;
  let maxInFlight = 0;
  let creditsCalls = 0;
  const sharedFetch = async (url) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight -= 1;
    if (String(url).endsWith("/credits")) {
      creditsCalls += 1;
      return jsonResponse({}, { status: 403 });
    }
    return jsonResponse({ data: { limit: null, usage_weekly: 3.25, is_free_tier: false } });
  };

  const first = await fetchOpenRouter(credential, { now: NOW, fetchFn: sharedFetch });
  assert.equal(first.ok, true);
  assert.equal(maxInFlight, 2, "/key and /credits must run in parallel on initial uncached call");
  assert.equal(creditsCalls, 1);
  assert.equal(first.windows[0].id, "spend");
  assert.equal(first.windows[0].usedPercent, null, "uncapped spend must have usedPercent: null");
  assert.equal(first.windows[0].remainingPercent, null, "uncapped spend must have remainingPercent: null");
  assert.equal(first.windows[0].note, "7d $3.25", "usage_weekly alone must be surfaced");

  const second = await fetchOpenRouter(credential, { now: NOW, fetchFn: sharedFetch });
  assert.equal(second.ok, true);
  assert.equal(creditsCalls, 1, "memoized 403 must skip /credits on subsequent polls");

  // 3. $0 funded credits balance emits semantic id "credits" with null percentages (not 100% remaining)
  const zeroCredits = await fetchOpenRouter(credential, {
    now: NOW,
    fetchFn: async (url) => {
      if (String(url).endsWith("/credits")) {
        return jsonResponse({ data: { total_credits: 0, total_usage: 0 } });
      }
      return jsonResponse({ data: { limit: null, is_free_tier: true } });
    },
  });
  assert.equal(zeroCredits.ok, true);
  assert.equal(zeroCredits.windows[0].id, "credits");
  assert.equal(zeroCredits.windows[0].usedPercent, null);
  assert.equal(zeroCredits.windows[0].remainingPercent, null);
  assert.equal(zeroCredits.windows[0].note, "$0.00 / $0.00");
});

test("codex & copilot (L-L1): codex skips reset_at:0; copilot rounds fractional usedCount and prefers quota_reset_date_utc", async () => {
  // Codex reset_at === 0 falls back to reset_after_seconds
  const codexRes = await fetchCodex(
    { provider: "openai-codex", family: "codex", label: "Codex (Pi)", source: "/tmp/auth.json", identity: "u", access: "a.b.c", kind: "oauth" },
    {
      now: NOW,
      fetchFn: async () => jsonResponse({
        plan_type: "plus",
        rate_limit: {
          primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 0, reset_after_seconds: 5400 },
        },
      }),
    },
  );
  assert.equal(codexRes.ok, true);
  assert.equal(codexRes.windows[0].resetsInSec, 5400);
  assert.equal(codexRes.windows[0].resetsAt, new Date(NOW + 5400 * 1000).toISOString());

  // Copilot fractional usedCount rounding + prefers quota_reset_date_utc over quota_reset_date
  const copilotRes = await fetchCopilot(
    { provider: "github-copilot", family: "copilot", label: "GitHub Copilot (Pi)", source: "/tmp/auth.json", identity: "u", refresh: "ghu_FAKE", kind: "oauth" },
    {
      now: NOW,
      fetchFn: async () => jsonResponse({
        copilot_plan: "individual",
        quota_reset_date: "2030-02-01",
        quota_reset_date_utc: "2030-02-01T15:30:00.000Z",
        quota_snapshots: {
          premium_interactions: { entitlement: 300, remaining: 299.7, percent_remaining: 99.9, unlimited: false },
        },
      }),
    },
  );
  assert.equal(copilotRes.ok, true);
  assert.equal(copilotRes.provenance, "live-api");
  assert.equal(copilotRes.windows[0].note, "0.3/300 requests");
  assert.equal(copilotRes.windows[0].resetsAt, "2030-02-01T15:30:00.000Z");
});

test("claude (S1): stamps live-api provenance, windowSeconds/pace, per-model weekly windows, and enriched extra_usage spend", async () => {
  const credential = normalizeCredential("anthropic", { type: "oauth", access: "sk-ant-oat01-FAKE" }, "/tmp/auth.json");
  assert.ok(credential);

  const result = await fetchClaude(credential, {
    now: NOW,
    fetchFn: async () =>
      jsonResponse({
        five_hour: { utilization: 55, resets_at: new Date(NOW + 4 * 3600 * 1000).toISOString() },
        seven_day: { utilization: 30, resets_at: new Date(NOW + 5 * 86_400 * 1000).toISOString() },
        seven_day_opus: { utilization: 42, resets_at: new Date(NOW + 5 * 86_400 * 1000).toISOString() },
        seven_day_sonnet: { utilization: 18, resets_at: new Date(NOW + 5 * 86_400 * 1000).toISOString() },
        seven_day_oauth_apps: { utilization: 5, resets_at: new Date(NOW + 5 * 86_400 * 1000).toISOString() },
        extra_usage: {
          is_enabled: true,
          used_credits: 2908,
          monthly_limit: 5000,
          decimal_places: 2,
          currency: "USD",
        },
      }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.provenance, "live-api");
  assert.deepEqual(
    result.windows.map((w) => [w.id, w.label, w.windowSeconds]),
    [
      ["5h", "5h window", 18_000],
      ["weekly", "Weekly window", 604_800],
      ["weekly-opus", "Opus · weekly", 604_800],
      ["weekly-sonnet", "Sonnet · weekly", 604_800],
      ["weekly-oauth", "OAuth · weekly", 604_800],
    ],
  );
  assert.equal(result.windows[0].pace?.status, "deficit");
  assert.equal(result.windows[0].pace?.lastsUntilReset, false);
  assert.equal(result.windows[1].note, "extra usage 29.08/50.00 USD (58%)");
  assert.deepEqual(result.spend, { amount: 29.08, cap: 50, currency: "USD" });
  assert.deepEqual(result.extraUsage, { used: 29.08, limit: 50, currency: "USD", utilization: 58.16 });
});

test("codex (S1): stamps live-api provenance and parses code_review_rate_limit and additional_rate_limits", async () => {
  const credential = normalizeCredential("openai-codex", { type: "oauth", access: "a.b.c", refresh: "rt.1.fake" }, "/tmp/auth.json");
  assert.ok(credential);

  const result = await fetchCodex(credential, {
    now: NOW,
    fetchFn: async () =>
      jsonResponse({
        plan_type: "pro",
        rate_limit: {
          primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_after_seconds: 10_800 },
          secondary_window: { used_percent: 12, limit_window_seconds: 604_800, reset_after_seconds: 400_000 },
        },
        code_review_rate_limit: {
          primary_window: { used_percent: 65, limit_window_seconds: 604_800, reset_after_seconds: 300_000 },
        },
        additional_rate_limits: [
          {
            limit_name: "GPT-5.3-Codex-Spark",
            rate_limit: {
              primary_window: { used_percent: 80, limit_window_seconds: 18_000, reset_after_seconds: 7200 },
              secondary_window: { used_percent: 45, limit_window_seconds: 604_800, reset_after_seconds: 250_000 },
            },
          },
        ],
      }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.provenance, "live-api");
  assert.deepEqual(
    result.windows.map((w) => [w.id, w.label]),
    [
      ["5h", "5h window"],
      ["weekly", "Weekly window"],
      ["code-review", "Code review"],
      ["extra-gpt-5-3-codex-spark-5h", "GPT-5.3-Codex-Spark · 5h"],
      ["extra-gpt-5-3-codex-spark-weekly", "GPT-5.3-Codex-Spark · weekly"],
    ],
  );
  assert.equal(result.windows[2].usedPercent, 65);
  assert.equal(result.windows[3].usedPercent, 80);
});

test("providers (S1): antigravity, openrouter, and opencode-go stamp provenance and openrouter exposes structured spend", async () => {
  const agyCred = normalizeCredential("antigravity", {
    type: "oauth",
    access: "ya29.FAKE",
    refresh: "1//FAKE",
    projectId: "fixture-project",
  }, "/tmp/auth.json");
  assert.ok(agyCred);
  const agyRes = await fetchAntigravity(agyCred, {
    now: NOW,
    refresh: false,
    fetchFn: async () => jsonResponse(antigravityUsageBody()),
  });
  assert.equal(agyRes.ok, true);
  assert.equal(agyRes.provenance, "live-api");

  const orCred = {
    provider: "openrouter",
    family: "openrouter",
    label: "OpenRouter (Pi)",
    source: "/tmp/auth.json",
    identity: "or-user",
    key: "sk-or-v1-SPEND_TEST_KEY",
    kind: "api_key",
  };
  const orLimited = await fetchOpenRouter(orCred, {
    now: NOW,
    fetchFn: async () => jsonResponse({ data: { label: "prod", limit: 25, limit_remaining: 18.5, is_free_tier: false } }),
  });
  assert.equal(orLimited.ok, true);
  assert.equal(orLimited.provenance, "live-api");
  assert.deepEqual(orLimited.spend, { amount: 6.5, cap: 25, currency: "USD" });

  const orUncapped = await fetchOpenRouter(orCred, {
    now: NOW,
    fetchFn: async (url) => {
      if (String(url).endsWith("/credits")) return jsonResponse({}, { status: 403 });
      return jsonResponse({ data: { limit: null, usage_monthly: 14.25, is_free_tier: false } });
    },
  });
  assert.equal(orUncapped.ok, true);
  assert.equal(orUncapped.provenance, "live-api");
  assert.deepEqual(orUncapped.spend, { amount: 14.25, cap: null, currency: "USD" });

  const ocCred = normalizeCredential("opencode-go", { type: "api_key", key: "sk-FAKE-zen" }, "/tmp/auth.json");
  assert.ok(ocCred);
  const ocRes = await fetchOpenCodeGo(ocCred, {
    now: NOW,
    env: {},
    stores: [],
    allowBrowser: false,
    fetchFn: async () => jsonResponse({ usage: { rolling: { usagePercent: 10, resetInSec: 7200 } } }),
  });
  assert.equal(ocRes.ok, true);
  assert.equal(ocRes.provenance, "live-api");
});

test("codex (v0.17 S1): fetches resetCredits non-fatally across shapes, omits on 0/404/error, and honors fetchResetCredits: false", async () => {
  const access = makeFakeJwt({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_rc", chatgpt_plan_type: "pro" },
    exp: 1_900_000_000,
  });
  const credential = normalizeCredential("openai-codex", { type: "oauth", access, refresh: "rt.1.fake" }, "/tmp/auth.json");
  assert.ok(credential);

  // 1. Happy path with { available, next_expires_at, expirations }
  const { fetchFn: okFetch, calls: okCalls } = routedFetch([
    [
      "rate-limit-reset-credits",
      () =>
        jsonResponse({
          available: 2,
          next_expires_at: "2030-01-10T00:00:00.000Z",
          expirations: ["2030-01-20T00:00:00.000Z", "2030-01-10T00:00:00.000Z"],
        }),
    ],
    ["wham/usage", () => jsonResponse(codexUsageBody({ planType: "pro" }))],
  ]);
  const withCredits = await fetchCodex(credential, { now: NOW, fetchFn: okFetch });
  assert.equal(withCredits.ok, true);
  assert.deepEqual(withCredits.resetCredits, {
    available: 2,
    nextExpiresAt: "2030-01-10T00:00:00.000Z",
    expirations: ["2030-01-10T00:00:00.000Z", "2030-01-20T00:00:00.000Z"],
  });
  assert.equal(okCalls.length, 2);
  assert.equal(okCalls[1].init.headers["chatgpt-account-id"], "acct_rc");
  assert.equal(okCalls[1].init.headers.originator, "codex_cli_rs");

  // 2. Items list filters consumed/expired credits
  const { fetchFn: itemsFetch } = routedFetch([
    [
      "rate-limit-reset-credits",
      () =>
        jsonResponse({
          items: [
            { expires_at: "2030-01-05T00:00:00.000Z", used: true },
            { expires_at: "2030-01-15T00:00:00.000Z", used: false },
            { expires_at: "2030-01-12T00:00:00.000Z", status: "available" },
          ],
        }),
    ],
    ["wham/usage", () => jsonResponse(codexUsageBody())],
  ]);
  const fromItems = await fetchCodex(credential, { now: NOW, fetchFn: itemsFetch });
  assert.deepEqual(fromItems.resetCredits, {
    available: 2,
    nextExpiresAt: "2030-01-12T00:00:00.000Z",
    expirations: ["2030-01-12T00:00:00.000Z", "2030-01-15T00:00:00.000Z"],
  });

  // 3. Zero credits omits resetCredits
  const { fetchFn: zeroFetch } = routedFetch([
    ["rate-limit-reset-credits", () => jsonResponse({ available: 0, expirations: [] })],
    ["wham/usage", () => jsonResponse(codexUsageBody())],
  ]);
  const zeroRes = await fetchCodex(credential, { now: NOW, fetchFn: zeroFetch });
  assert.equal(zeroRes.ok, true);
  assert.equal("resetCredits" in zeroRes, false);

  // 4. 404 or thrown error on reset-credits is silently ignored without degrading quota
  const strictThrowFetch = /** @type {typeof fetch} */ (async (url) => {
    if (String(url).includes("rate-limit-reset-credits")) {
      throw new Error("unmocked endpoint");
    }
    return jsonResponse(codexUsageBody());
  });
  const surviving = await fetchCodex(credential, { now: NOW, fetchFn: strictThrowFetch });
  assert.equal(surviving.ok, true);
  assert.equal(surviving.windows.length, 2);
  assert.equal("resetCredits" in surviving, false);

  // 5. fetchResetCredits: false skips the secondary request completely
  const { fetchFn: skipFetch, calls: skipCalls } = routedFetch([
    ["chatgpt.com", () => jsonResponse(codexUsageBody())],
  ]);
  const skipped = await fetchCodex(credential, { now: NOW, fetchFn: skipFetch, fetchResetCredits: false });
  assert.equal(skipped.ok, true);
  assert.equal(skipCalls.length, 1);
});

test("codex parallelizes reset-credits fetch, memoizes 404/403 only on healthy usage, and skips known-expired tokens", async () => {
  const credential = {
    family: "codex",
    provider: "openai-codex",
    access: "codex-memo-token-v1",
    refresh: null,
    expires: NOW + 3_600_000,
    accountId: "acct-memo",
    planType: "pro",
    source: "/tmp/auth.json",
  };

  let inFlight = 0;
  let maxInFlight = 0;
  let creditsCalls = 0;
  const fetch404 = /** @type {typeof fetch} */ (async (url) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight -= 1;
    if (String(url).includes("rate-limit-reset-credits")) {
      creditsCalls += 1;
      return jsonResponse({ detail: "not found" }, { status: 404 });
    }
    return jsonResponse(codexUsageBody());
  });

  // 1st call runs usage + reset-credits in parallel and memoizes the 404 for this (fetchFn, token).
  const first = await fetchCodex(credential, { now: NOW, fetchFn: fetch404 });
  assert.equal(first.ok, true);
  assert.equal(maxInFlight, 2, "usage and reset-credits should execute in parallel");
  assert.equal(creditsCalls, 1);

  // 2nd call skips reset-credits completely due to memoization.
  const second = await fetchCodex(credential, { now: NOW, fetchFn: fetch404 });
  assert.equal(second.ok, true);
  assert.equal(creditsCalls, 1, "memoized 404 must suppress repeat reset-credits requests");

  // Auth/WAF 403 on BOTH endpoints must NOT poison memoization for a later healthy call.
  let failBoth = true;
  let creditsCallsAfter403 = 0;
  const fetch403ThenOk = /** @type {typeof fetch} */ (async (url) => {
    const isCredits = String(url).includes("rate-limit-reset-credits");
    if (isCredits) creditsCallsAfter403 += 1;
    if (failBoth) return jsonResponse({ detail: "forbidden" }, { status: 403 });
    if (isCredits) return jsonResponse({ available: 1, expirations: ["2030-01-10T00:00:00.000Z"] });
    return jsonResponse(codexUsageBody());
  });
  const blocked = await fetchCodex(credential, { now: NOW, fetchFn: fetch403ThenOk });
  assert.equal(blocked.ok, false);
  failBoth = false;
  const recovered = await fetchCodex(credential, { now: NOW, fetchFn: fetch403ThenOk });
  assert.equal(recovered.ok, true);
  assert.equal(creditsCallsAfter403, 2);
  assert.equal(recovered.resetCredits?.available, 1);

  // Known-expired token (expiresInMin <= 0) skips speculative reset-credits fetch.
  let expiredCreditsCalls = 0;
  const fetchExpired = /** @type {typeof fetch} */ (async (url) => {
    if (String(url).includes("rate-limit-reset-credits")) expiredCreditsCalls += 1;
    return jsonResponse({ detail: "unauthorized" }, { status: 401 });
  });
  const expiredRes = await fetchCodex(credential, { now: NOW, fetchFn: fetchExpired, expiresInMin: -5 });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredCreditsCalls, 0);
});

test("JD4-I03: parseResetCredits handles boolean available flags and ignores invalid primitive items", () => {
  // 1. Boolean available: true must not shadow numeric count/items.
  assert.deepEqual(parseResetCredits({ available: true, count: 2 }), {
    available: 2,
    nextExpiresAt: null,
    expirations: [],
  });

  // 2. Boolean available: false returns null immediately even when items/count are present.
  assert.equal(
    parseResetCredits({
      available: false,
      count: 3,
      items: [{ expires_at: "2030-01-10T00:00:00.000Z", status: "available" }],
    }),
    null,
  );

  // 3. Primitive items without a valid expiration timestamp must not increment activeCount.
  assert.deepEqual(
    parseResetCredits({
      items: ["not-a-timestamp", 42, "2030-01-10T00:00:00.000Z", ""],
    }),
    {
      available: 1,
      nextExpiresAt: "2030-01-10T00:00:00.000Z",
      expirations: ["2030-01-10T00:00:00.000Z"],
    },
  );
  assert.equal(parseResetCredits({ items: ["garbage", 123] }), null);
});

test("http: requestJson redacts secrets straddling the 16KB non-JSON truncation boundary and clamps oversized timeoutMs", async () => {
  const jwt = makeFakeJwt({ sub: "straddle-secret" });
  // Place JWT so it straddles byte 16_384 (MAX_ERROR_BODY_BYTES).
  const prefixLen = 16_384 - 16;
  const payload = "A".repeat(prefixLen - 1) + " " + jwt + " " + "Z".repeat(64);

  const nonJson = await requestJson("https://example.invalid/non-json", {
    fetchFn: async () => new Response(payload, { status: 200 }),
  });
  assert.equal(nonJson.ok, false);
  assert.equal(nonJson.status, 200);
  assert.equal((nonJson.text ?? "").includes("eyJ"), false, "partial JWT must never leak across 16KB slice boundary");
  assert.equal((nonJson.text ?? "").includes("<jwt>"), true);

  // Oversized timeoutMs (> 32-bit signed max) must clamp without TimeoutOverflowWarning or 1ms abort.
  let warnings = 0;
  const onWarning = (w) => {
    if (w?.name === "TimeoutOverflowWarning") warnings += 1;
  };
  process.on("warning", onWarning);
  try {
    const res = await requestJson("https://example.invalid/huge-timeout", {
      timeoutMs: 3_000_000_000,
      fetchFn: async () => jsonResponse({ ok: true }),
    });
    assert.equal(res.ok, true);
    assert.equal(warnings, 0);
  } finally {
    process.off("warning", onWarning);
  }
});

test("calendarMonthSeconds returns exact UTC month durations for 31-day months and February (non-leap and leap)", async () => {
  const { calendarMonthSeconds, computeWindowPace } = await import("../src/model.js");

  const jan1 = Date.parse("2026-01-01T00:00:00.000Z");
  const feb1NonLeap = Date.parse("2026-02-01T00:00:00.000Z");
  const feb1Leap = Date.parse("2028-02-01T00:00:00.000Z");
  const apr1 = Date.parse("2026-04-01T00:00:00.000Z");

  assert.equal(calendarMonthSeconds(jan1), 31 * 86_400);
  assert.equal(calendarMonthSeconds(feb1NonLeap), 28 * 86_400);
  assert.equal(calendarMonthSeconds(feb1Leap), 29 * 86_400);
  assert.equal(calendarMonthSeconds(apr1), 30 * 86_400);

  // Pace on day 1 of a 31-day month must NOT return null (resetsInSec == 31d <= windowSeconds == 31d).
  const paceJan1 = computeWindowPace(
    {
      id: "monthly",
      label: "Monthly window",
      usedPercent: 10,
      remainingPercent: 90,
      resetsAt: "2026-02-01T00:00:00.000Z",
      resetsInSec: 31 * 86_400,
      windowSeconds: calendarMonthSeconds(jan1),
      note: null,
    },
    jan1,
  );
  assert.ok(paceJan1 !== null, "pace on day 1 of a 31-day month must be computed, not rejected as > 30d");
});

test("L3-4 & P3-2 & L3-5: antigravity evicts 401 OAuth cache, refreshes missing access, caps daily host timeout, and re-resolves stale projectId", async () => {
  const { ensureFreshAccessToken } = await import("../src/providers/antigravity-oauth.js");

  // 1. L3-4a: Missing access token with future expiresAtMs still triggers OAuth refresh.
  let refreshCalls = 0;
  const accountMissingAccess = { access: undefined, refresh: "1//refresh-missing-access", expiresAtMs: NOW + 3_600_000 };
  const refreshed = await ensureFreshAccessToken(accountMissingAccess, {
    now: NOW,
    client: { clientId: "cid", clientSecret: "csec" },
    fetchFn: async () => {
      refreshCalls += 1;
      return jsonResponse({ access_token: "ya29.recovered-token", expires_in: 3600 });
    },
  });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshCalls, 1);
  assert.equal(accountMissingAccess.access, "ya29.recovered-token");

  // 2. L3-4b: Cached refreshed token returning 401 from Cloud Code is evicted and refreshed once.
  let oauthCount = 0;
  let quotaCount = 0;
  const retry401Fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("oauth2.googleapis.com")) {
      oauthCount += 1;
      return jsonResponse({ access_token: oauthCount === 1 ? "ya29.stale-cached" : "ya29.brand-new", expires_in: 3600 });
    }
    quotaCount += 1;
    const auth = /** @type {Record<string, string>} */ (init?.headers)?.Authorization;
    if (auth === "Bearer ya29.stale-cached") {
      return jsonResponse({}, { status: 401 });
    }
    return jsonResponse(antigravityUsageBody());
  };
  const retryCred = {
    provider: "antigravity",
    family: "antigravity",
    label: "Antigravity (Pi)",
    source: "/tmp/auth.json",
    identity: "agy-401-retry@example.com",
    access: "ya29.old-disk",
    refresh: "1//retry-401-refresh",
    expiresAtMs: NOW - 60_000,
    projectId: "proj-ok",
    kind: "oauth",
  };
  const recovered = await fetchAntigravity(retryCred, { now: NOW, fetchFn: retry401Fetch });
  assert.equal(recovered.ok, true);
  assert.equal(oauthCount, 2, "must invalidate refresh cache and mint a fresh token after 401");
  assert.equal(quotaCount, 2, "must retry Cloud Code once with fresh token");

  // 3. P3-2: Stalled daily host is capped so fallback cloudcode-pa host still has budget and succeeds.
  const hostCalls = [];
  const capFetch = async (url, init) => {
    const u = String(url);
    hostCalls.push(u);
    if (u.startsWith("https://daily-cloudcode-pa.googleapis.com")) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
    return jsonResponse(antigravityUsageBody());
  };
  const capRes = await fetchAntigravity(
    {
      provider: "antigravity",
      family: "antigravity",
      label: "Antigravity (Pi)",
      source: "/tmp/auth.json",
      identity: "agy-cap@example.com",
      access: "ya29.valid",
      expiresAtMs: NOW + 3_600_000,
      projectId: "proj-cap",
      kind: "oauth",
    },
    { now: NOW, timeoutMs: 150, fetchFn: capFetch, refresh: false },
  );
  assert.equal(capRes.ok, true, "fallback cloudcode-pa must succeed after capped daily timeout");
  assert.equal(hostCalls.some((u) => u.startsWith("https://cloudcode-pa.googleapis.com")), true);

  // 4. L3-5: Stale cached projectId is cleared and re-resolved via loadCodeAssist on 404 or empty buckets.
  for (const mode of ["404", "empty"]) {
    const home = mkdtempSync(join(tmpdir(), `pi-quota-agy-stale-${mode}-`));
    const stateDir = join(home, ".local", "state", "pi-quota");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "antigravity-projects.json"),
      JSON.stringify({ "stale-proj@example.com": { projectId: "stale-proj-old", base: "https://cloudcode-pa.googleapis.com" } }),
    );
    let resolveCalls = 0;
    const staleFetch = async (url, init) => {
      const u = String(url);
      if (u.includes("loadCodeAssist")) {
        resolveCalls += 1;
        return jsonResponse({ cloudaicompanionProject: "fresh-proj-new" });
      }
      const parsedBody = JSON.parse(String(init?.body ?? "{}"));
      if (parsedBody.project === "stale-proj-old") {
        return mode === "404" ? jsonResponse({}, { status: 404 }) : jsonResponse({ groups: [] });
      }
      return jsonResponse(antigravityUsageBody());
    };
    const res = await fetchAntigravity(
      {
        provider: "antigravity",
        family: "antigravity",
        label: "Antigravity (Pi)",
        source: "/tmp/auth.json",
        identity: "stale-proj@example.com",
        access: "ya29.valid",
        expiresAtMs: NOW + 3_600_000,
        projectId: null,
        kind: "oauth",
      },
      { now: NOW, home, env: {}, fetchFn: staleFetch, refresh: false },
    );
    assert.equal(res.ok, true, `stale cached projectId recovery (${mode}) must succeed`);
    assert.equal(resolveCalls, 1, `loadCodeAssist must be re-run once (${mode})`);
    assert.match(res.account, /fresh-pr/);
  }
});

test("P3-4: codex and openrouter abort slow optional endpoints immediately on primary failure or inline data", async () => {
  // 1. Codex aborts slow reset-credits immediately when /wham/usage fails.
  let codexSecondaryAborted = false;
  const codexStart = Date.now();
  const codexFail = await fetchCodex(
    {
      provider: "openai-codex",
      family: "codex",
      label: "Codex (Pi)",
      source: "/tmp/auth.json",
      identity: "u",
      access: "codex-abort-fail-tok",
      kind: "oauth",
    },
    {
      now: NOW,
      timeoutMs: 3_000,
      fetchFn: (url, init) => {
        if (String(url).includes("rate-limit-reset-credits")) {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              codexSecondaryAborted = true;
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return Promise.resolve(jsonResponse({}, { status: 401 }));
      },
    },
  );
  assert.equal(codexFail.ok, false);
  assert.equal(codexSecondaryAborted, true, "slow reset-credits must be aborted immediately on usage failure");
  assert.ok(Date.now() - codexStart < 1_000, "codex failure must not stall waiting on slow reset-credits");

  // 2. Codex aborts slow reset-credits immediately when /wham/usage includes inline reset_credits.
  let codexInlineAborted = false;
  const codexInlineStart = Date.now();
  const codexInline = await fetchCodex(
    {
      provider: "openai-codex",
      family: "codex",
      label: "Codex (Pi)",
      source: "/tmp/auth.json",
      identity: "u",
      access: "codex-abort-inline-tok",
      kind: "oauth",
    },
    {
      now: NOW,
      timeoutMs: 3_000,
      fetchFn: (url, init) => {
        if (String(url).includes("rate-limit-reset-credits")) {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              codexInlineAborted = true;
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return Promise.resolve(
          jsonResponse({
            ...codexUsageBody(),
            reset_credits: { available: 1, next_expires_at: "2030-01-10T00:00:00.000Z" },
          }),
        );
      },
    },
  );
  assert.equal(codexInline.ok, true);
  assert.equal(codexInline.resetCredits?.available, 1);
  assert.equal(codexInlineAborted, true, "slow reset-credits must be aborted when inline reset_credits exist");
  assert.ok(Date.now() - codexInlineStart < 1_000);

  // 3. OpenRouter aborts slow /credits immediately when /key fails or already has limit > 0.
  for (const mode of ["fail", "limit"]) {
    let orAborted = false;
    const orStart = Date.now();
    const orRes = await fetchOpenRouter(
      {
        provider: "openrouter",
        family: "openrouter",
        label: "OpenRouter (Pi)",
        source: "/tmp/auth.json",
        identity: "or-user",
        key: `sk-or-abort-${mode}`,
        kind: "api_key",
      },
      {
        now: NOW,
        timeoutMs: 3_000,
        fetchFn: (url, init) => {
          if (String(url).endsWith("/credits")) {
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                orAborted = true;
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              });
            });
          }
          return mode === "fail"
            ? Promise.resolve(jsonResponse({}, { status: 401 }))
            : Promise.resolve(jsonResponse({ data: { label: "k", limit: 25, limit_remaining: 20 } }));
        },
      },
    );
    assert.equal(orRes.ok, mode === "limit");
    assert.equal(orAborted, true, `openrouter must abort slow /credits on ${mode}`);
    assert.ok(Date.now() - orStart < 1_000);
  }
});

test("L3-9, L3-10, L3-11: claude fractional extra_usage, codex 24h/0s windows & expired credits, copilot entitlement:0 & completions, openrouter period usage", async () => {
  // 1. L3-9: Claude fractional extra_usage without decimal_places preserves fractional precision.
  const claudeFrac = await fetchClaude(
    { provider: "anthropic", family: "claude", label: "Claude (Pi)", source: "/tmp/a", identity: "u", access: "sk-ant-ok", kind: "oauth" },
    {
      now: NOW,
      fetchFn: async () =>
        jsonResponse({
          five_hour: { utilization: 10, resets_at: "2030-01-01T05:00:00Z" },
          seven_day: { utilization: 20, resets_at: "2030-01-07T00:00:00Z" },
          extra_usage: { is_enabled: true, used_credits: 0.49, monthly_limit: 10, currency: "USD" },
        }),
    },
  );
  assert.equal(claudeFrac.ok, true);
  assert.equal(claudeFrac.extraUsage?.used, 0.49);
  assert.equal(claudeFrac.extraUsage?.limit, 10);
  assert.equal(claudeFrac.spend?.amount, 0.49);
  assert.match(claudeFrac.windows[1].note ?? "", /extra usage 0\.49\/10\.00 USD/);

  // 2. L3-10 & L3-11: Codex 24h primary -> "daily", 0s secondary -> "weekly", duplicate window IDs disambiguated, and expired reset credits filtered.
  const codexWin = await fetchCodex(
    { provider: "openai-codex", family: "codex", label: "Codex (Pi)", source: "/tmp/a", identity: "u", access: "tok-win", kind: "oauth" },
    {
      now: NOW,
      fetchResetCredits: false,
      fetchFn: async () =>
        jsonResponse({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 30, limit_window_seconds: 86_400, reset_after_seconds: 40_000 },
            secondary_window: { used_percent: 15, limit_window_seconds: 0, reset_after_seconds: 300_000 },
          },
          reset_credits: {
            items: [
              { expires_at: new Date(NOW - 10_000).toISOString(), status: "available" },
              { expires_at: new Date(NOW + 86_400_000).toISOString(), status: "available" },
            ],
          },
        }),
    },
  );
  assert.equal(codexWin.ok, true);
  assert.deepEqual(codexWin.windows.map((w) => w.id), ["daily", "weekly"]);
  assert.equal(codexWin.resetCredits?.available, 1, "past-expired reset credits must be filtered out");
  assert.equal(
    parseResetCredits({ items: [{ expires_at: new Date(NOW - 1000).toISOString(), status: "available" }] }, NOW),
    null,
  );

  // Duplicate primary/secondary window durations get unique IDs.
  const codexDup = await fetchCodex(
    { provider: "openai-codex", family: "codex", label: "Codex (Pi)", source: "/tmp/a", identity: "u", access: "tok-dup", kind: "oauth" },
    {
      now: NOW,
      fetchResetCredits: false,
      fetchFn: async () =>
        jsonResponse({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 10, limit_window_seconds: 86_400, reset_after_seconds: 1000 },
            secondary_window: { used_percent: 20, limit_window_seconds: 86_400, reset_after_seconds: 2000 },
          },
        }),
    },
  );
  assert.deepEqual(codexDup.windows.map((w) => w.id), ["daily", "daily-2"]);

  // 3. L3-11 (Copilot): skips entitlement: 0 non-unlimited snapshot, falls back to completions, and handles empty refresh string.
  const copilotZero = await fetchCopilot(
    { provider: "github-copilot", family: "copilot", label: "GitHub Copilot (Pi)", source: "/tmp/a", identity: "u", refresh: "", access: "gho_fallback_tok", kind: "oauth" },
    {
      now: NOW,
      fetchFn: async (_url, init) => {
        assert.equal(/** @type {Record<string, string>} */ (init?.headers).Authorization, "token gho_fallback_tok");
        return jsonResponse({
          copilot_plan: "free",
          quota_snapshots: {
            premium_interactions: { entitlement: 0, remaining: 0, percent_remaining: 0, unlimited: false },
            completions: { entitlement: 2000, remaining: 1500, percent_remaining: 75, unlimited: false },
          },
        });
      },
    },
  );
  assert.equal(copilotZero.ok, true);
  assert.deepEqual(copilotZero.windows.map((w) => w.id), ["completions"]);
  assert.equal(copilotZero.windows[0].remainingPercent, 75);

  // 4. L3-11 (OpenRouter): prefers period-matched usage when limit_remaining is null and handles empty key string.
  const orPeriod = await fetchOpenRouter(
    { provider: "openrouter", family: "openrouter", label: "OpenRouter (Pi)", source: "/tmp/a", identity: "u", key: "", access: "sk-or-access-fallback", kind: "api_key" },
    {
      now: NOW,
      fetchFn: async () =>
        jsonResponse({
          data: {
            label: "daily-key",
            limit: 10,
            limit_remaining: null,
            limit_reset: "daily",
            usage: 99,
            usage_daily: 2.5,
            is_free_tier: false,
          },
        }),
    },
  );
  assert.equal(orPeriod.ok, true);
  assert.equal(orPeriod.windows[0].usedPercent, 25);
  assert.equal(orPeriod.windows[0].note, "$2.50 / $10.00");
});

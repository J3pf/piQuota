/**
 * GitHub Actions quota tests. Every gh response is synthetic; the real gh CLI
 * is never invoked.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { collectQuota, FAMILIES } from "../src/engine.js";
import { resolveFamilies } from "../src/cli/explain.js";
import { fetchQuota } from "../src/providers/github-actions.js";
import { renderBoxWidget } from "../src/render/panel.js";
import { githubActionsSummaryBody, githubActionsUsageBody } from "./helpers.mjs";

const NOW = Date.parse("2026-10-04T12:00:00.000Z");
const FAKE_TOKEN = "ghp_FAKE_TOKEN_SHOULD_NEVER_LEAK_1234567890";

function fakeGh(options = {}) {
  const calls = [];
  const runCommand = (command, args, runOptions) => {
    calls.push({ command, args, options: runOptions });
    const path = args.at(-1);
    if (options.failure) return options.failure(path);
    if (path.startsWith("/orgs/")) {
      return {
        status: 0,
        stdout: JSON.stringify({ login: "KoralisSoft", plan: { name: options.plan ?? "free" } }),
        stderr: "",
        error: null,
      };
    }
    if (path.includes("/usage/summary")) {
      return {
        status: 0,
        stdout: JSON.stringify(options.summary ?? githubActionsSummaryBody()),
        stderr: "",
        error: null,
      };
    }
    if (path.includes("/usage?")) {
      return {
        status: 0,
        stdout: JSON.stringify(options.usage ?? githubActionsUsageBody()),
        stderr: "",
        error: null,
      };
    }
    return { status: 1, stdout: "", stderr: "unexpected gh path", error: null };
  };
  return { runCommand, calls };
}

test("GitHub Actions: derives org minutes, monthly reset and repo attribution from gh responses", async () => {
  const gh = fakeGh();
  const env = {
    GH_TOKEN: FAKE_TOKEN,
    PI_QUOTA_GITHUB_ORG: "KoralisSoft",
    PI_QUOTA_GITHUB_ACTIONS_REPOS: "easypets-registry-api,easypets-registry-app",
  };
  const result = await fetchQuota(null, {
    now: NOW,
    env,
    timeoutMs: 4321,
    runCommand: gh.runCommand,
  });

  assert.equal(result.ok, true);
  assert.equal(result.provenance, "cli-usage");
  assert.equal(result.family, "github-actions");
  // October 2026 has 31 days.
  assert.equal(result.windows[0].windowSeconds, 31 * 24 * 60 * 60);
  assert.equal(result.windows[0].usedPercent, 82.6);
  assert.equal(result.windows[0].remainingPercent, 17.4);
  assert.equal(result.windows[0].id, "monthly");
  assert.equal(result.windows[0].resetsAt, "2026-11-01T00:00:00.000Z");
  assert.equal(result.windows[0].resetsInSec, (Date.parse("2026-11-01T00:00:00.000Z") - NOW) / 1000);
  assert.equal(
    result.windows[0].note,
    "1652 of 2000 min used | 348 left · easypets-registry-api 52",
  );
  assert.deepEqual(gh.calls.map(({ args }) => args.at(-1)), [
    "/orgs/KoralisSoft",
    "/organizations/KoralisSoft/settings/billing/usage/summary?product=Actions",
    "/organizations/KoralisSoft/settings/billing/usage?year=2026&month=10",
  ]);
  assert.ok(gh.calls.every(({ command, args, options: runOptions }) =>
    command === "gh" &&
    args.slice(0, 3).join(" ") === "api -H Accept: application/vnd.github+json" &&
    runOptions.timeoutMs > 0 && runOptions.timeoutMs <= 4321 && runOptions.env === env));
});

test("GitHub Actions: plan mapping covers every supported org plan", async () => {
  for (const [plan, allowance] of [["free", 2000], ["pro", 3000], ["team", 3000], ["enterprise_cloud", 50000]]) {
    const gh = fakeGh({ plan });
    const result = await fetchQuota(null, { now: NOW, env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft" }, runCommand: gh.runCommand });
    assert.equal(result.ok, true, `plan ${plan}`);
    assert.match(result.windows[0].note ?? "", new RegExp(`1652 of ${allowance} min used`));
  }
});

test("GitHub Actions: a valid minutes override wins without resolving the plan", async () => {
  const gh = fakeGh({ plan: "unknown" });
  const result = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "3000" },
    runCommand: gh.runCommand,
  });
  assert.equal(result.ok, true);
  assert.equal(result.windows[0].usedPercent, 55.07);
  assert.equal(result.windows[0].remainingPercent, 44.93);
  assert.match(result.windows[0].note ?? "", /1652 of 3000 min used \| 1348 left/);
  assert.equal(gh.calls.some(({ args }) => args.at(-1).startsWith("/orgs/")), false);
});

test("GitHub Actions: an unknown plan degrades with the override setting named", async () => {
  const gh = fakeGh({ plan: "starter" });
  const result = await fetchQuota(null, { now: NOW, env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft" }, runCommand: gh.runCommand });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /PI_QUOTA_GITHUB_ACTIONS_MINUTES/);
});

test("GitHub Actions: non-positive, fractional and malformed overrides degrade instead of guessing", async () => {
  for (const override of ["0", "-1", "3.14", "not-a-number"]) {
    const gh = fakeGh();
    const result = await fetchQuota(null, {
      now: NOW,
      env: { PI_QUOTA_GITHUB_ACTIONS_MINUTES: override },
      runCommand: gh.runCommand,
    });
    assert.equal(result.ok, false, `override ${override} should degrade`);
    assert.match(result.error ?? "", /PI_QUOTA_GITHUB_ACTIONS_MINUTES/);
    assert.equal(gh.calls.length, 0);
  }
});

test("GitHub Actions: default runs omit it, while the flag and explicit family selection include it", async () => {
  const common = {
    paths: [],
    claudeCodePaths: [],
    now: NOW,
    env: {},
    stores: [],
    allowBrowser: false,
  };
  const disabledGh = fakeGh();
  const disabled = await collectQuota({ ...common, families: FAMILIES, runCommand: disabledGh.runCommand });
  const legacy = await collectQuota({ ...common, families: FAMILIES.filter((family) => family !== "github-actions") });
  assert.equal(disabled.providers.some((provider) => provider.family === "github-actions"), false);
  assert.deepEqual(disabled.providers, legacy.providers, "default provider results remain byte-equivalent to the previous family set");
  assert.equal(disabledGh.calls.length, 0);

  const flagGh = fakeGh();
  const enabled = await collectQuota({
    ...common,
    families: FAMILIES,
    env: { PI_QUOTA_GITHUB_ACTIONS: "yes", PI_QUOTA_GITHUB_ORG: "KoralisSoft", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand: flagGh.runCommand,
  });
  assert.equal(enabled.providers.some((provider) => provider.family === "github-actions"), true);

  const selected = resolveFamilies(["github-actions"]);
  assert.deepEqual(selected, { families: ["github-actions"], unknown: [], explicit: true });
  const explicitGh = fakeGh();
  const copiedFamilies = [...selected.families];
  const explicit = await collectQuota({
    ...common,
    families: copiedFamilies,
    explicit: selected.explicit,
    env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand: explicitGh.runCommand,
  });
  assert.equal(explicit.providers.some((provider) => provider.family === "github-actions"), true);
});

test("GitHub Actions: a missing gh executable explains how to install it", async () => {
  const gh = fakeGh({ failure: () => ({ status: null, stdout: "", stderr: "", error: "ENOENT" }) });
  const result = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand: gh.runCommand,
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /gh CLI/);
  assert.match(result.error ?? "", /https:\/\/cli\.github\.com/);
});

test("GitHub Actions: missing gh authentication gives a login hint", async () => {
  const gh = fakeGh({
    failure: () => ({ status: 1, stdout: "", stderr: "gh: not logged in", error: null }),
  });
  const result = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand: gh.runCommand,
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /gh auth login/);
});

test("GitHub Actions: an unknown or inaccessible organization is actionable", async () => {
  const gh = fakeGh({
    failure: (path) => path.startsWith("/orgs/") || path.startsWith("/users/")
      ? { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)", error: null }
      : { status: 1, stdout: "", stderr: "unexpected request", error: null },
  });
  const result = await fetchQuota(null, { now: NOW, env: { PI_QUOTA_GITHUB_ORG: "MissingOrg" }, runCommand: gh.runCommand });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /not found|access/i);
  assert.match(result.error ?? "", /PI_QUOTA_GITHUB_ORG/);
});

test("GitHub Actions: billing access denial explains the required permissions", async () => {
  const gh = fakeGh({
    failure: (path) => path.startsWith("/orgs/")
      ? { status: 0, stdout: JSON.stringify({ plan: { name: "free" } }), stderr: "", error: null }
      : { status: 1, stdout: "", stderr: "HTTP 403: Resource not accessible", error: null },
  });
  const result = await fetchQuota(null, { now: NOW, env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft" }, runCommand: gh.runCommand });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /403/);
  assert.match(result.error ?? "", /read:org|billing access/i);
});

test("GitHub Actions: zero Linux minutes is a healthy full allowance for empty and storage-only summaries", async () => {
  for (const usageItems of [
    [],
    [{ product: "Actions", sku: "actions_storage", grossQuantity: 999, unitType: "gigabyte-hours" }],
  ]) {
    const gh = fakeGh({ summary: { usageItems } });
    const result = await fetchQuota(null, { now: NOW, env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft" }, runCommand: gh.runCommand });

    assert.equal(result.ok, true);
    assert.equal(result.windows[0].usedPercent, 0);
    assert.equal(result.windows[0].remainingPercent, 100);
    assert.equal(result.windows[0].note, "0 of 2000 min used | 2000 left");
  }
});

test("GitHub Actions: malformed usage payload shapes degrade with an API-shape hint", async () => {
  for (const stdout of ["not json", "", "[]", "null", "{}", JSON.stringify({ usageItems: null })]) { 
    const gh = fakeGh({
      failure: (path) => {
        if (path.startsWith("/orgs/")) {
          return { status: 0, stdout: JSON.stringify({ plan: { name: "free" } }), stderr: "", error: null };
        }
        if (path.includes("/usage/summary")) return { status: 0, stdout, stderr: "", error: null };
        return { status: 0, stdout: JSON.stringify(githubActionsUsageBody()), stderr: "", error: null };
      },
    });
    const result = await fetchQuota(null, { now: NOW, env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft" }, runCommand: gh.runCommand });
    assert.equal(result.ok, false, `payload ${JSON.stringify(stdout)} should degrade`);
    assert.match(result.error ?? "", /usage|payload|response/i);
  }
});

test("GitHub Actions: multiple repo attributions are ranked and capped at three", async () => {
  const usage = githubActionsUsageBody([
    { product: "actions", sku: "actions_linux", quantity: 10, unitType: "minutes", repositoryName: "repo-a" },
    { product: "actions", sku: "actions_linux", quantity: 25, unitType: "minutes", repositoryName: "repo-b" },
    { product: "actions", sku: "actions_linux", quantity: 15, unitType: "minutes", repositoryName: "repo-c" },
    { product: "actions", sku: "actions_linux", quantity: 7, unitType: "minutes", repositoryName: "repo-d" },
    { product: "actions", sku: "actions_linux", quantity: 5, unitType: "minutes", repositoryName: "repo-b" },
  ]);
  const gh = fakeGh({ usage });
  const result = await fetchQuota(null, { now: NOW, env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft" }, runCommand: gh.runCommand });
  assert.equal(result.ok, true);
  assert.match(result.windows[0].note ?? "", /repo-b 30 · repo-c 15 · repo-a 10/);
  assert.equal(result.windows[0].note?.includes("repo-d"), false);
});

test("GitHub Actions: repo attribution is filtered client-side and names are sanitized", async () => {
  const usage = githubActionsUsageBody([
    { product: "actions", sku: "actions_linux", quantity: 52, unitType: "minutes", repositoryName: "easypets-registry-api" },
    { product: "actions", sku: "actions_linux", quantity: 900, unitType: "minutes", repositoryName: "another-repo" },
    { product: "actions", sku: "actions_linux", quantity: 12, unitType: "minutes", repositoryName: FAKE_TOKEN },
  ]);
  const gh = fakeGh({ usage });
  const serialized = JSON.stringify(await fetchQuota(null, {
    now: NOW,
    env: {
      GH_TOKEN: FAKE_TOKEN,
      PI_QUOTA_GITHUB_ORG: "KoralisSoft",
      PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000",
      PI_QUOTA_GITHUB_ACTIONS_REPOS: "easypets-registry-api",
    },
    runCommand: gh.runCommand,
  }));
  assert.equal(serialized.includes(FAKE_TOKEN), false);
  assert.equal(serialized.includes("another-repo"), false);
  assert.ok(gh.calls.every(({ args }) => !args.at(-1).includes("repository=")));
});

test("GitHub Actions: terminal box exposes the family only when present", () => {
  const paint = (_key, text) => text;
  const absent = renderBoxWidget([], paint, 100).join("\\n");
  assert.equal(absent.includes("GH Actions"), false);
  const provider = {
    family: "github-actions",
    label: "GitHub Actions",
    account: "KoralisSoft",
    plan: "free",
    windows: [{
      id: "monthly",
      label: "Monthly window",
      usedPercent: 2.6,
      remainingPercent: 97.4,
      resetsAt: "2026-11-01T00:00:00.000Z",
      resetsInSec: 2_376_000,
      windowSeconds: null,
      note: "52 of 2000 min used | 1948 left",
    }],
    ok: true,
    error: null,
    notConfigured: false,
    primaryWindowId: "monthly",
  };
  const box = renderBoxWidget([provider], paint, 100).join("\\n");
  assert.match(box, /GH Actions/);
});

test("GitHub Actions: thrown runners and failed commands never throw from the provider", async () => {
  const result = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand: () => { throw new Error(`runner failed ${FAKE_TOKEN}`); },
  });
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(result).includes(FAKE_TOKEN), false);
  assert.match(result.error ?? "", /runner|command|gh/i);
});

test("GitHub Actions: supports multiple comma-separated organizations in PI_QUOTA_GITHUB_ORG", async () => {
  const calls = [];
  const runCommand = (command, args, runOptions) => {
    calls.push({ command, args, options: runOptions });
    const path = args.at(-1);
    if (path.startsWith("/orgs/KoralisFut")) {
      return { status: 0, stdout: JSON.stringify({ login: "KoralisFut", plan: { name: "pro" } }), stderr: "", error: null };
    }
    if (path.startsWith("/orgs/J3pf")) {
      return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)", error: null };
    }
    if (path === "/users/J3pf") {
      return { status: 0, stdout: JSON.stringify({ login: "J3pf", plan: { name: "free" } }), stderr: "", error: null };
    }
    if (path.includes("/organizations/KoralisFut/settings/billing/usage/summary")) {
      return {
        status: 0,
        stdout: JSON.stringify(githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 300, unitType: "minutes" }])),
        stderr: "",
        error: null,
      };
    }
    if (path.includes("/users/J3pf/settings/billing/usage/summary")) {
      return {
        status: 0,
        stdout: JSON.stringify(githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 100, unitType: "minutes" }])),
        stderr: "",
        error: null,
      };
    }
    if (path.includes("/usage?")) {
      return { status: 0, stdout: JSON.stringify(githubActionsUsageBody([])), stderr: "", error: null };
    }
    return { status: 1, stdout: "", stderr: "unexpected path", error: null };
  };

  const result = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "KoralisFut, J3pf" },
    runCommand,
  });

  assert.equal(result.ok, true);
  assert.equal(result.provenance, "cli-usage");
  assert.equal(result.account, "KoralisFut, J3pf");
  assert.equal(result.windows.length, 2);
  assert.equal(result.windows[0].id, "monthly");
  assert.equal(result.windows[0].label, "KoralisFut monthly");
  assert.match(result.windows[0].note, /300 of 3000 min used/);
  assert.equal(result.windows[1].id, "monthly-j3pf");
  assert.equal(result.windows[1].label, "J3pf monthly");
  assert.match(result.windows[1].note, /100 of 2000 min used/);
});

test("GitHub Actions: gh ETIMEDOUT returns a transient timeout error, not a missing-CLI error", async () => {
  const { errorKind } = await import("../src/providers/error-kind.js");

  for (const failureResult of [
    { status: null, stdout: "", stderr: "", error: "Command timed out after 4000ms (ETIMEDOUT)", timedOut: true },
    { status: null, stdout: "", stderr: "", error: "spawnSync gh ETIMEDOUT", timedOut: false },
  ]) {
    const gh = fakeGh({ failure: () => failureResult });
    const result = await fetchQuota(null, {
      now: NOW,
      timeoutMs: 4000,
      env: { PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
      runCommand: gh.runCommand,
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /timed out after 4000ms/i);
    assert.equal((result.error ?? "").includes("not installed"), false);
    assert.equal(errorKind(result.error), "transient");
  }
});

test("GitHub Actions: optional /settings/billing/usage failure still returns healthy summary quota", async () => {
  const gh = fakeGh({
    failure: (path) => {
      if (path.startsWith("/orgs/")) {
        return { status: 0, stdout: JSON.stringify({ login: "KoralisSoft", plan: { name: "free" } }), stderr: "", error: null };
      }
      if (path.includes("/usage/summary")) {
        return { status: 0, stdout: JSON.stringify(githubActionsSummaryBody()), stderr: "", error: null };
      }
      return { status: 1, stdout: "", stderr: "HTTP 502 Bad Gateway", error: null };
    },
  });
  const result = await fetchQuota(null, { now: NOW, env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft" }, runCommand: gh.runCommand });
  assert.equal(result.ok, true);
  assert.equal(result.windows[0].usedPercent, 82.6);
  assert.equal(result.windows[0].note, "1652 of 2000 min used | 348 left");
});

test("GitHub Actions: personal user account works with PI_QUOTA_GITHUB_ACTIONS_MINUTES via /users/ fallback", async () => {
  const calls = [];
  const runCommand = async (_cmd, args) => {
    const path = args.at(-1);
    calls.push(path);
    if (path.startsWith("/organizations/J3pf/")) {
      return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)", error: null, timedOut: false };
    }
    if (path.includes("/users/J3pf/settings/billing/usage/summary")) {
      return {
        status: 0,
        stdout: JSON.stringify(githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 250, unitType: "minutes" }])),
        stderr: "",
        error: null,
        timedOut: false,
      };
    }
    if (path.includes("/users/J3pf/settings/billing/usage?")) {
      return { status: 0, stdout: JSON.stringify(githubActionsUsageBody([])), stderr: "", error: null, timedOut: false };
    }
    return { status: 1, stdout: "", stderr: "unexpected path", error: null, timedOut: false };
  };

  const result = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "J3pf", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand,
  });
  assert.equal(result.ok, true);
  assert.equal(result.account, "J3pf");
  assert.equal(result.windows[0].usedPercent, 12.5);
  assert.match(result.windows[0].note ?? "", /250 of 2000 min used \| 1750 left/);
  assert.equal(calls.some((path) => path.startsWith("/orgs/")), false);
});

test("GitHub Actions: multi-org partial failure surfaces failed orgs in result and window notes", async () => {
  const runCommand = async (_cmd, args) => {
    const path = args.at(-1);
    if (path === "/orgs/BrokenOrg" || path === "/users/BrokenOrg") {
      return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)", error: null, timedOut: false };
    }
    if (path === "/orgs/HealthyOrg") {
      return { status: 0, stdout: JSON.stringify({ login: "HealthyOrg", plan: { name: "free" } }), stderr: "", error: null, timedOut: false };
    }
    if (path.includes("/organizations/HealthyOrg/settings/billing/usage/summary")) {
      return {
        status: 0,
        stdout: JSON.stringify(githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 100, unitType: "minutes" }])),
        stderr: "",
        error: null,
        timedOut: false,
      };
    }
    if (path.includes("/organizations/HealthyOrg/settings/billing/usage?")) {
      return { status: 0, stdout: JSON.stringify(githubActionsUsageBody([])), stderr: "", error: null, timedOut: false };
    }
    return { status: 1, stdout: "", stderr: "unexpected path", error: null, timedOut: false };
  };

  const result = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "BrokenOrg, HealthyOrg" },
    runCommand,
  });
  assert.equal(result.ok, true);
  assert.equal(result.windows.length, 1);
  assert.equal(result.windows[0].id, "monthly-healthyorg");
  assert.match(result.windows[0].note ?? "", /failed: BrokenOrg/);
  assert.match(/** @type {{ note?: string }} */ (result).note ?? "", /partial failure:.*BrokenOrg/);
});

test("GitHub Actions (P-M3): non-404 /orgs/ errors never fall back to /users/ and healthy orgs run /orgs + billing in parallel", async () => {
  const errorCalls = [];
  const authErrorResult = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "Acme" },
    runCommand: async (_cmd, args) => {
      const path = args.at(-1);
      errorCalls.push(path);
      return { status: 1, stdout: "", stderr: "gh: HTTP 401 Unauthorized", error: null, timedOut: false };
    },
  });
  assert.equal(authErrorResult.ok, false);
  assert.equal(errorCalls.some((p) => p.startsWith("/users/")), false, "401 on /orgs/ must not trigger /users/ fallback");

  let inFlight = 0;
  let maxInFlight = 0;
  const parallelResult = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "Acme" },
    runCommand: async (_cmd, args) => {
      const path = args.at(-1);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      if (path === "/orgs/Acme") {
        return { status: 0, stdout: JSON.stringify({ login: "Acme", plan: { name: "free" } }), stderr: "", error: null };
      }
      if (path.includes("/usage/summary")) {
        return {
          status: 0,
          stdout: JSON.stringify(githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 20, unitType: "minutes" }])),
          stderr: "",
          error: null,
        };
      }
      return { status: 0, stdout: JSON.stringify(githubActionsUsageBody([])), stderr: "", error: null };
    },
  });
  assert.equal(parallelResult.ok, true);
  assert.equal(maxInFlight, 3, "/orgs and both billing endpoints must run in parallel");
});

test("GitHub Actions (L-H8): applies Linux 1x, Windows 2x, macOS 10x multipliers, excludes larger runners, matches case-insensitively, and rounds remainingPercent", async () => {
  const summary = githubActionsSummaryBody([
    { product: "ACTIONS", sku: "actions_linux", grossQuantity: 10, unitType: "MINUTES" },        // 10 * 1 = 10
    { product: "actions", sku: "actions_windows", grossQuantity: 15, unitType: "Minutes" },      // 15 * 2 = 30
    { product: "Actions", sku: "actions_macos", grossQuantity: 5, unitType: "minutes" },         // 5 * 10 = 50
    // Billed larger runners must be excluded from included-minute quota:
    { product: "Actions", sku: "actions_linux_4_core", grossQuantity: 500, unitType: "minutes" },
    { product: "Actions", sku: "actions_linux_8_core", grossQuantity: 400, unitType: "minutes" },
    { product: "Actions", sku: "actions_windows_4_core", grossQuantity: 300, unitType: "minutes" },
    { product: "Actions", sku: "actions_macos_xlarge", grossQuantity: 200, unitType: "minutes" },
    { product: "Actions", sku: "actions_linux_gpu", grossQuantity: 100, unitType: "minutes" },
  ]);
  const usage = githubActionsUsageBody([
    { product: "ACTIONS", sku: "actions_macos", quantity: 5, unitType: "MINUTES", repositoryName: "ios-app" },
    { product: "actions", sku: "actions_linux_8_core", quantity: 400, unitType: "minutes", repositoryName: "big-build" },
  ]);
  const gh = fakeGh({ summary, usage });
  const result = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "3000", PI_QUOTA_GITHUB_ACTIONS_REPOS: "ios-app,big-build" },
    runCommand: gh.runCommand,
  });
  assert.equal(result.ok, true);
  // 10 + 30 + 50 = 90 of 3000 = 3%
  assert.equal(result.windows[0].usedPercent, 3);
  assert.equal(result.windows[0].remainingPercent, 97);
  assert.equal(result.windows[0].note, "90 of 3000 min used | 2910 left · ios-app 50");

  // IEEE-754 rounding check: 52 / 3000 * 100 = 1.7333... -> usedPercent 1.73, remainingPercent 98.27 (not 98.27000000000001)
  const driftGh = fakeGh({
    summary: githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 52, unitType: "minutes" }]),
    usage: githubActionsUsageBody([]),
  });
  const drift = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "KoralisSoft", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "3000" },
    runCommand: driftGh.runCommand,
  });
  assert.equal(drift.windows[0].usedPercent, 1.73);
  assert.equal(drift.windows[0].remainingPercent, 98.27);
});

test("GitHub Actions: unset PI_QUOTA_GITHUB_ORG resolves authenticated gh user or degrades as notConfigured", async () => {
  const calls = [];
  const runUser = async (_cmd, args) => {
    const path = args.at(-1);
    calls.push(path);
    if (path === "/user") {
      return { status: 0, stdout: JSON.stringify({ login: "octocat", plan: { name: "pro" } }), stderr: "", error: null };
    }
    if (path.includes("/users/octocat/settings/billing/usage/summary")) {
      return {
        status: 0,
        stdout: JSON.stringify(githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 150, unitType: "minutes" }])),
        stderr: "",
        error: null,
      };
    }
    if (path.includes("/users/octocat/settings/billing/usage?")) {
      return { status: 0, stdout: JSON.stringify(githubActionsUsageBody([])), stderr: "", error: null };
    }
    return { status: 1, stdout: "", stderr: "unexpected path", error: null };
  };

  const okRes = await fetchQuota(null, { now: NOW, env: {}, runCommand: runUser });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.account, "octocat");
  assert.equal(okRes.plan, "pro");
  assert.equal(calls[0], "/user");
  assert.equal(calls.some((p) => p.includes("KoralisSoft")), false);

  const missingUser = await fetchQuota(null, {
    now: NOW,
    env: {},
    runCommand: async () => ({ status: 0, stdout: JSON.stringify({}), stderr: "", error: null }),
  });
  assert.equal(missingUser.ok, false);
  assert.equal(missingUser.notConfigured, true);
  assert.match(missingUser.error ?? "", /PI_QUOTA_GITHUB_ORG/);
});

test("GitHub Actions: 403 rate limit classifies as throttle, multi-org concurrency caps at 3, and deadlineMs caps calls", async () => {
  const { errorKind } = await import("../src/providers/error-kind.js");
  const { isThrottled, isAuthFailure } = await import("../src/providers/backoff.js");

  const rateLimited = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "Acme", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand: async () => ({
      status: 1,
      stdout: "",
      stderr: "gh: API rate limit exceeded for user (HTTP 403)",
      error: null,
    }),
  });
  assert.equal(rateLimited.ok, false);
  assert.match(rateLimited.error ?? "", /GitHub API rate limit exceeded \(403\)/);
  assert.equal(errorKind(rateLimited.error), "throttle");
  assert.equal(isThrottled(rateLimited.error), true);
  assert.equal(isAuthFailure(rateLimited.error), false);

  // Concurrency cap: 6 orgs with overrideAllowance -> at most 3 orgs in flight concurrently (2 billing calls per org => <= 6 total, <= 3 distinct orgs active at once).
  const activeOrgs = new Set();
  let maxConcurrentOrgs = 0;
  const multiRes = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "Org1,Org2,Org3,Org4,Org5,Org6", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand: async (_cmd, args) => {
      const path = args.at(-1);
      const org = path.match(/\/organizations\/([^/]+)\//)?.[1] ?? "unknown";
      activeOrgs.add(org);
      maxConcurrentOrgs = Math.max(maxConcurrentOrgs, activeOrgs.size);
      await new Promise((r) => setTimeout(r, 15));
      activeOrgs.delete(org);
      if (path.includes("/usage/summary")) {
        return {
          status: 0,
          stdout: JSON.stringify(githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 10, unitType: "minutes" }])),
          stderr: "",
          error: null,
        };
      }
      return { status: 0, stdout: JSON.stringify(githubActionsUsageBody([])), stderr: "", error: null };
    },
  });
  assert.equal(multiRes.ok, true);
  assert.equal(multiRes.windows.length, 6);
  assert.ok(maxConcurrentOrgs <= 3, `expected <= 3 concurrent orgs, observed ${maxConcurrentOrgs}`);

  // Already-expired deadlineMs aborts without spawning gh.
  let spawned = 0;
  const expiredDeadline = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "Acme", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    timeoutMs: 2_000,
    deadlineMs: Date.now() - 10,
    runCommand: async () => {
      spawned += 1;
      return { status: 0, stdout: "{}", stderr: "", error: null };
    },
  });
  assert.equal(expiredDeadline.ok, false);
  assert.equal(spawned, 0);
  assert.match(expiredDeadline.error ?? "", /timed out/i);
});

test("GitHub Actions (P3-6, L3-6, L3-7): non-ENOENT kill is not missingCli, /users fallback parallelizes & preserves errors, and multi-org IDs stay deterministic", async () => {
  // 1. L3-6: maxBuffer / signal termination with status:null must NOT be classified as missingCli / notConfigured.
  const maxBufRes = await fetchQuota(null, {
    now: NOW,
    env: {},
    runCommand: async () => ({
      status: null,
      stdout: "",
      stderr: "",
      error: "stdout maxBuffer length exceeded",
      timedOut: false,
    }),
  });
  assert.equal(maxBufRes.ok, false);
  assert.equal((maxBufRes.error ?? "").includes("not installed"), false);
  assert.match(maxBufRes.error ?? "", /maxBuffer/);

  // 2. L3-6: 404 on /orgs/<org> falling back to /users/<org> preserves 401/403/429 errors instead of masking them with 404.
  const user401 = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "PersonalAcct" },
    runCommand: async (_cmd, args) => {
      const path = args.at(-1);
      if (path.startsWith("/orgs/") || path.startsWith("/organizations/")) {
        return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)", error: null, timedOut: false };
      }
      return { status: 1, stdout: "", stderr: "gh: HTTP 401 Unauthorized", error: null, timedOut: false };
    },
  });
  assert.equal(user401.ok, false);
  assert.match(user401.error ?? "", /not authenticated|401/i);

  // Override path also preserves non-404 errors on /users/<org> billing fallback.
  const override403 = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "PersonalAcct", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand: async (_cmd, args) => {
      const path = args.at(-1);
      if (path.startsWith("/organizations/")) {
        return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)", error: null, timedOut: false };
      }
      return { status: 1, stdout: "", stderr: "gh: API rate limit exceeded (HTTP 403)", error: null, timedOut: false };
    },
  });
  assert.equal(override403.ok, false);
  assert.match(override403.error ?? "", /rate limit/i);

  // 3. P3-6: 404 on /orgs/<org> runs /users/<org> + both user billing calls in parallel (3 concurrent calls).
  let userInFlight = 0;
  let userMaxInFlight = 0;
  const userParallel = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "PersonalAcct" },
    runCommand: async (_cmd, args) => {
      const path = args.at(-1);
      if (path.startsWith("/orgs/") || path.startsWith("/organizations/")) {
        return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)", error: null, timedOut: false };
      }
      userInFlight += 1;
      userMaxInFlight = Math.max(userMaxInFlight, userInFlight);
      await new Promise((r) => setTimeout(r, 15));
      userInFlight -= 1;
      if (path === "/users/PersonalAcct") {
        return { status: 0, stdout: JSON.stringify({ login: "PersonalAcct", plan: { name: "free" } }), stderr: "", error: null };
      }
      if (path.includes("/usage/summary")) {
        return {
          status: 0,
          stdout: JSON.stringify(githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 40, unitType: "minutes" }])),
          stderr: "",
          error: null,
        };
      }
      return { status: 0, stdout: JSON.stringify(githubActionsUsageBody([])), stderr: "", error: null };
    },
  });
  assert.equal(userParallel.ok, true);
  assert.equal(userMaxInFlight, 3, "/users/<org> and its billing calls must run in parallel on 404 fallback");

  // 4. L3-7: Case-insensitive deduplication of explicitOrgs + deterministic org-indexed window IDs.
  const seenOrgRequests = [];
  const dedupRes = await fetchQuota(null, {
    now: NOW,
    env: { PI_QUOTA_GITHUB_ORG: "AlphaOrg, alphaorg, BetaOrg, BETAORG", PI_QUOTA_GITHUB_ACTIONS_MINUTES: "2000" },
    runCommand: async (_cmd, args) => {
      const path = args.at(-1);
      seenOrgRequests.push(path);
      if (path.includes("/AlphaOrg/")) {
        return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)", error: null, timedOut: false };
      }
      if (path.includes("/usage/summary")) {
        return {
          status: 0,
          stdout: JSON.stringify(githubActionsSummaryBody([{ product: "Actions", sku: "actions_linux", grossQuantity: 50, unitType: "minutes" }])),
          stderr: "",
          error: null,
        };
      }
      return { status: 0, stdout: JSON.stringify(githubActionsUsageBody([])), stderr: "", error: null };
    },
  });
  assert.equal(dedupRes.ok, true);
  assert.equal(dedupRes.account, "AlphaOrg, BetaOrg");
  assert.equal(dedupRes.windows.length, 1);
  assert.equal(dedupRes.windows[0].id, "monthly-betaorg", "failed org 0 must not shift org 1 onto 'monthly'");
  assert.equal(seenOrgRequests.some((p) => p.includes("alphaorg") || p.includes("BETAORG")), false);
});


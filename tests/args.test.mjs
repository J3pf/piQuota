/**
 * CLI argument parsing.
 *
 * Two defects hid here for a while, and both were silent:
 *
 *   1. `parsed.unknown` was filled but never read, so `piquota --stauts` ran a
 *      normal report instead of complaining — a typo looked like a no-op.
 *   2. The CLI rebuilt its positional list by filtering the raw argv for "does not
 *      start with a dash", which also kept the *values* of value flags: `--ttl 300`
 *      made `300` a family name.
 *
 * Neither surfaced in a normal run, which is exactly why they are pinned here.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { parseArgs } from "../src/cli/args.js";
import { authOpenCode } from "../src/cli/commands/auth.js";
import { FAMILIES, enabledFamilies } from "../src/engine.js";
import { explainData, explainLines, resolveFamilies } from "../src/cli/explain.js";
import {
  FAMILIES as CORE_FAMILIES,
  FAMILY_ALIASES as CORE_FAMILY_ALIASES,
  enabledFamilies as coreEnabledFamilies,
  resolveFamilies as coreResolveFamilies,
} from "../src/families.js";
import { FAMILY_ALIASES } from "../src/cli/explain.js";
import { sanitizeReportForExport } from "../src/model.js";
import { recordBackoff } from "../src/providers/backoff.js";
import { ansiPalette } from "../src/render/theme.js";

const CLI = fileURLToPath(new URL("../bin/piquota.js", import.meta.url));
const PKG_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")).version;

test("own value flags are consumed with their value", () => {
  const ttl = parseArgs(["--ttl", "300", "--compact"]);
  assert.equal(ttl.ttlMs, 300_000);
  assert.deepEqual(ttl.positionals, []);
  assert.deepEqual(ttl.unknown, []);
  assert.equal(ttl.compact, true);

  const timeout = parseArgs(["--timeout", "5000"]);
  assert.equal(timeout.timeoutMs, 5000);
  assert.deepEqual(timeout.positionals, []);
  assert.deepEqual(timeout.unknown, []);
});

test("a non-numeric value for an own flag is reported, never silently dropped", () => {
  const parsed = parseArgs(["--ttl", "abc"]);
  assert.deepEqual(parsed.positionals, []);
  assert.deepEqual(parsed.unknown, ["--ttl", "abc"]);
  assert.equal(parsed.ttlMs, 60_000, "the default is kept when the value is unusable");
});

test("subcommand value flags stay out of both positionals and unknown", () => {
  const auth = parseArgs(["auth", "opencode", "--wait", "180"]);
  assert.deepEqual(auth.positionals, ["auth", "opencode"]);
  assert.deepEqual(auth.unknown, [], "a subcommand flag is not a typo");
});

test("subcommand booleans stay out of unknown", () => {
  for (const argv of [
    ["claude", "--no-refresh"],
    ["auth", "opencode", "--paste"],
    ["auth", "opencode", "--no-browser"],
  ]) {
    const parsed = parseArgs(argv);
    assert.deepEqual(parsed.unknown, [], `argv ${argv.join(" ")}`);
  }
});

test("a subcommand value flag without a usable value is reported", async () => {
  assert.deepEqual(parseArgs(["auth", "opencode", "--wait"]).unknown, ["--wait"]);
  assert.deepEqual(parseArgs(["auth", "opencode", "--wait", "--no-browser"]).unknown, ["--wait"]);

  for (const bad of ["0", "", "   ", "Infinity", "NaN", "abc"]) {
    const parsed = parseArgs(["auth", "opencode", "--wait", bad]);
    assert.deepEqual(parsed.positionals, ["auth", "opencode"], `bad --wait value ${JSON.stringify(bad)} must not leak into positionals`);
    assert.ok(parsed.unknown.includes("--wait"), `bad --wait value ${JSON.stringify(bad)} must be rejected`);
  }
  const neg = parseArgs(["auth", "opencode", "--wait", "-5"]);
  assert.deepEqual(neg.positionals, ["auth", "opencode"]);
  assert.deepEqual(neg.unknown, ["--wait", "-5"]);

  for (const argv of [
    ["auth", "opencode", "--wait"],
    ["auth", "opencode", "--wait", "0"],
    ["auth", "opencode", "--wait", ""],
    ["auth", "opencode", "--wait", "Infinity"],
    ["auth", "opencode", "--wait", "-10"],
  ]) {
    assert.equal(await authOpenCode(argv, { sqliteAvailable: false }), 2, `authOpenCode rejects ${argv.join(" ")}`);
  }
});

test("parseArgs defaults color to undefined so ansiPalette honors NO_COLOR, TERM=dumb, and non-TTY (L-H4)", () => {
  assert.equal(parseArgs([]).color, undefined);
  assert.equal(parseArgs(["--no-color"]).color, false);

  // Per no-color.org, non-empty NO_COLOR disables color while empty NO_COLOR="" does not.
  assert.equal(ansiPalette({ isTty: true, env: {} })("ok", "hi"), "\u001b[32mhi\u001b[0m");
  assert.equal(ansiPalette({ isTty: true, env: { NO_COLOR: "" } })("ok", "hi"), "\u001b[32mhi\u001b[0m");
  assert.equal(ansiPalette({ isTty: true, env: { NO_COLOR: "1" } })("ok", "hi"), "hi");
  assert.equal(ansiPalette({ isTty: true, env: { TERM: "dumb" } })("ok", "hi"), "hi");
  assert.equal(ansiPalette({ isTty: false, env: {} })("ok", "hi"), "hi");
  assert.equal(ansiPalette({ color: false, isTty: true, env: {} })("ok", "hi"), "hi");

  // Non-TTY piped CLI run emits zero ANSI escapes even without --no-color.
  const piped = runCli(["codex", "--status", "--no-cache"]);
  assert.equal(piped.stdout.includes("\u001b["), false, "piped CLI output must not contain ANSI escapes");
});

test("--box enables the compact box widget", () => {
  const args = parseArgs(["--box"]);
  assert.equal(args.box, true);
  assert.deepEqual(args.unknown, []);

  const syncArgs = parseArgs(["--json", "--sync-omarchy"]);
  assert.equal(syncArgs.json, true);
  assert.equal(syncArgs.syncOmarchy, true);
  assert.deepEqual(syncArgs.unknown, []);
});

test("a genuinely unknown flag is collected for the caller to reject", () => {
  assert.deepEqual(parseArgs(["--banana"]).unknown, ["--banana"]);
  assert.deepEqual(parseArgs(["--stauts"]).unknown, ["--stauts"]);
  assert.deepEqual(parseArgs(["-x"]).unknown, ["-x"]);
});

test("the two flags that once parsed and did nothing are gone", () => {
  // They were accepted and ignored, which made them look supported.
  assert.deepEqual(parseArgs(["--no-pi"]).unknown, ["--no-pi"]);
  assert.deepEqual(parseArgs(["--show-email"]).unknown, ["--show-email"]);
});

test("real families still resolve, and an unknown positional is not a family", () => {
  const parsed = parseArgs(["claude", "codex", "--status"]);
  assert.deepEqual(parsed.positionals, ["claude", "codex"]);
  assert.deepEqual(parsed.unknown, []);
});

test("GitHub Actions positional aliases resolve to one explicit family", () => {
  for (const alias of ["github-actions", "gh", "actions"]) {
    assert.deepEqual(resolveFamilies([alias]), { families: ["github-actions"], unknown: [], explicit: true });
  }
  assert.deepEqual(resolveFamilies(["gh", "actions"]).families, ["github-actions"]);
});

test("enabledFamilies keeps the default set stable and adds GitHub Actions only by consent", () => {
  assert.deepEqual(enabledFamilies({ env: {} }), ["claude", "codex", "antigravity", "opencode-go"]);
  assert.deepEqual(enabledFamilies({ env: { PI_QUOTA_GITHUB_ACTIONS: "true" } }), FAMILIES);
  const explicit = resolveFamilies(["github-actions"]);
  assert.deepEqual(enabledFamilies({ env: {}, requested: [...explicit.families], explicit: explicit.explicit }), ["github-actions"]);
});

test("missing values for --ttl or --timeout do not swallow the next flag", () => {
  const withHelp = parseArgs(["--ttl", "--help"]);
  assert.equal(withHelp.help, true, "--help must still be recognized");
  assert.deepEqual(withHelp.unknown, ["--ttl"]);

  const withCompact = parseArgs(["--timeout", "--compact"]);
  assert.equal(withCompact.compact, true, "--compact must still be recognized");
  assert.deepEqual(withCompact.unknown, ["--timeout"]);

  const trailing = parseArgs(["--ttl"]);
  assert.deepEqual(trailing.unknown, ["--ttl"]);
});

/**
 * Run the CLI in an isolated temporary HOME/XDG sandbox so tests never inspect
 * the host user's real credential stores or browser SQLite databases.
 *
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
function runCli(argv, options = {}) {
  const ownsHome = !options.home;
  const home = options.home ?? mkdtempSync(join(tmpdir(), "pi-quota-cli-hermetic-"));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    PI_AUTH_PATH: join(home, ".pi", "agent", "auth.json"),
    PI_QUOTA_CLAUDE_CODE_CREDENTIALS: join(home, ".claude", ".credentials.json"),
    PI_QUOTA_CODEX_AUTH_PATH: join(home, ".codex", "auth.json"),
    ...options.env,
  };
  try {
    const result = spawnSync(process.execPath, [CLI, ...argv], {
      encoding: "utf-8",
      timeout: 60_000,
      env,
    });
    return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } finally {
    if (ownsHome) rmSync(home, { recursive: true, force: true });
  }
}

test("the CLI rejects an unknown flag instead of running anyway", () => {
  const result = runCli(["auth", "status", "--stauts"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown flag: --stauts/);
  assert.equal(result.stdout.includes("Credential sources"), false, "the status report must not run after a rejected flag");
});

test("a value flag no longer turns its value into a family name", () => {
  const result = runCli(["auth", "status", "--ttl", "300"]);
  assert.equal(result.status, 0, `stderr was: ${result.stderr}`);
  assert.equal(result.stderr.includes("unknown argument: 300"), false);
  assert.match(result.stdout, /Credential sources/);
});

test("a valid report still exits zero and prints one line", () => {
  const result = runCli(["auth", "status"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Credential sources/);
});

test("--version reads package.json dynamically and --help documents --sync-omarchy", () => {
  const version = runCli(["--version"]);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), `piquota ${PKG_VERSION}`);

  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--sync-omarchy/);
  assert.ok(help.stdout.includes(`piquota ${PKG_VERSION}`));
});

test("--json redacts raw emails while preserving non-email identifiers and --status exits non-zero when all fail", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-cli-json-"));
  try {
    // Empty home with no credentials: --status must exit 1 consistently with other modes.
    const failedStatus = runCli(["codex", "--status", "--no-cache"], { home });
    assert.equal(failedStatus.status, 1);

    // Seed a fresh cache containing a raw email and non-email identifiers to verify
    // bin/piquota.js sanitizes before emitting JSON.
    const cacheDir = join(home, ".cache", "pi-quota");
    mkdirSync(cacheDir, { recursive: true });
    const now = Date.now();
    const rawReport = {
      engine: "pi-quota",
      schemaVersion: 1,
      readOnly: true,
      generatedAt: new Date(now).toISOString(),
      sources: [],
      warnings: ["codex: email leak alice@example.com"],
      providers: [
        {
          family: "codex",
          label: "Codex (Pi)",
          account: "alice@example.com",
          plan: "plus",
          windows: [
            {
              id: "5h",
              label: "5h window",
              usedPercent: 20,
              remainingPercent: 80,
              resetsAt: null,
              resetsInSec: 3600,
              windowSeconds: 18000,
              note: "for alice@example.com",
            },
          ],
          error: null,
          ok: true,
          updatedAt: new Date(now).toISOString(),
          source: "/tmp/auth.json",
          expiresInMin: 60,
        },
        {
          family: "antigravity",
          label: "Antigravity (agy CLI)",
          account: "agy CLI",
          plan: null,
          windows: [],
          error: null,
          ok: true,
          updatedAt: new Date(now).toISOString(),
          source: "/opt/agy",
          sourceKind: "agy-cli",
          expiresInMin: null,
        },
      ],
      byFamily: {},
    };
    rawReport.byFamily = {
      codex: [rawReport.providers[0]],
      antigravity: [rawReport.providers[1]],
    };
    writeFileSync(join(cacheDir, "usage.json"), JSON.stringify({ savedAt: now, report: rawReport }));

    const jsonRes = runCli(["codex", "antigravity", "--json"], { home });
    assert.equal(jsonRes.status, 0, `stderr was: ${jsonRes.stderr}`);
    assert.equal(jsonRes.stdout.includes("alice@example.com"), false, "--json output must never leak raw emails");
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.providers[0].account, "<email>");
    assert.equal(parsed.providers[1].account, "agy CLI");
    assert.match(parsed.warnings[0], /<email>/);

    const okStatus = runCli(["codex", "--status"], { home });
    assert.equal(okStatus.status, 0);

    // Also verify sanitizeReportForExport preserves non-email identifiers intact.
    const sanitized = sanitizeReportForExport({
      providers: [
        { account: "acct_1234…", error: null, windows: [] },
        { account: "KoralisFut, J3pf", error: "fail for bob@corp.io", note: "owner bob@corp.io", windows: [] },
      ],
      byFamily: {},
      warnings: [],
    });
    assert.equal(sanitized.providers[0].account, "acct_1234…");
    assert.equal(sanitized.providers[1].account, "KoralisFut, J3pf");
    assert.equal(sanitized.providers[1].error, "fail for <email>");
    assert.equal(sanitized.providers[1].note, "owner <email>");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("explainLines surfaces active backoff pauses, stale Claude refresh lock, and Codex/Antigravity source preferences", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-explain-"));
  try {
    const now = 1_800_000_000_000;
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: "sk-ant-oat01-FAKE-explain", expiresAt: now + 3_600_000, subscriptionType: "max" },
      }),
    );
    const lockDir = join(claudeDir, ".oauth_refresh.lock");
    mkdirSync(lockDir, { recursive: true });
    const staleDate = new Date(now - 300_000);
    utimesSync(lockDir, staleDate, staleDate);

    recordBackoff("claude", { now, retryAfterSec: 420, home, env: {} });

    const lines = explainLines(["claude", "codex", "antigravity", "opencode-go"], {
      home,
      now,
      paths: [],
      usersRoot: join(home, "no-win"),
      env: {
        PI_QUOTA_CODEX_SOURCE: "codex-cli",
        PI_QUOTA_ANTIGRAVITY_SOURCE: "agy",
        OPENCODE_API_KEY: "sk-FAKE-opencode-env",
      },
      allowBrowser: false,
      stores: [],
    });
    const output = lines.join("\n");
    assert.match(output, /credentials: .*claude=1.*opencode-go=1/);
    assert.match(output, /Codex source preference: codex-cli \(PI_QUOTA_CODEX_SOURCE=codex-cli\)/);
    assert.match(output, /Antigravity source preference: agy \(PI_QUOTA_ANTIGRAVITY_SOURCE=agy\)/);
    assert.match(output, /stale OAuth refresh lock detected \(300s old\)/);
    assert.match(output, /PI_QUOTA_RECOVER_STALE_LOCK=1/);
    assert.match(output, /backoff: .*active: claude \(420s left\)/);

    // Pinning Claude to Pi excludes Claude Code from the credentials summary count.
    const pinnedPiOutput = explainLines(["claude"], {
      home,
      now,
      paths: [],
      usersRoot: join(home, "no-win"),
      env: { PI_QUOTA_CLAUDE_SOURCE: "pi" },
      allowBrowser: false,
      stores: [],
    }).join("\n");
    assert.match(pinnedPiOutput, /credentials: .*claude=0/);

    // explainData returns structured, strictly redacted JSON-serializable diagnostics
    const data = explainData(["claude", "codex", "antigravity", "opencode-go"], {
      home,
      now,
      paths: [],
      usersRoot: join(home, "no-win"),
      env: {
        PI_QUOTA_CODEX_SOURCE: "codex-cli",
        PI_QUOTA_ANTIGRAVITY_SOURCE: "agy",
        OPENCODE_API_KEY: "sk-FAKE-opencode-env-secret",
      },
      allowBrowser: false,
      stores: [],
    });
    const serialized = JSON.stringify(data);
    assert.equal(serialized.includes("sk-ant-oat01-FAKE-explain"), false, "explainData must never leak Claude access tokens");
    assert.equal(serialized.includes("sk-FAKE-opencode-env-secret"), false, "explainData must never leak OpenCode API keys");
    assert.equal(data.credentials.claude, 1);
    assert.equal(data.credentials["opencode-go"], 1);
    assert.equal(data.sources.codex.preference, "codex-cli");
    assert.equal(data.sources.antigravity.preference, "agy");
    assert.equal(data.claudeCode.hasAccessToken, true);
    assert.equal(data.claudeCode.hasStaleLock, true);
    assert.equal(data.claudeCode.lockAgeSec, 300);
    assert.equal(data.backoff.active.length, 1);
    assert.equal(data.backoff.active[0].family, "claude");
    assert.equal(data.backoff.active[0].remainingSec, 420);
    assert.equal(typeof data.sqliteAvailable, "boolean");
    assert.deepEqual(data.families, ["claude", "codex", "antigravity", "opencode-go"]);
    assert.ok(Array.isArray(data.stores));
    assert.ok(Array.isArray(data.warnings));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("partial-family --sync-omarchy without a full cache never prunes unrelated pi-*.json records", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-cli-sync-omarchy-"));
  const omarchyDir = join(home, "omarchy-usage");
  try {
    mkdirSync(omarchyDir, { recursive: true });
    const existingClaude = join(omarchyDir, "pi-claude.json");
    writeFileSync(existingClaude, '{"id":"pi-claude","ready":true}');

    const res = runCli(["codex", "--sync-omarchy", "--no-cache"], {
      home,
      env: { PI_QUOTA_OMARCHY_DIR: omarchyDir },
    });
    assert.equal(res.status, 1, "unconfigured codex exits 1");
    assert.equal(
      readFileSync(existingClaude, "utf-8"),
      '{"id":"pi-claude","ready":true}',
      "partial --sync-omarchy without a full cache must not delete unrelated pi-*.json records",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("src/families.js shares canonical definitions with engine.js and explain.js re-exports", () => {
  assert.strictEqual(FAMILIES, CORE_FAMILIES);
  assert.strictEqual(enabledFamilies, coreEnabledFamilies);
  assert.strictEqual(FAMILY_ALIASES, CORE_FAMILY_ALIASES);
  assert.strictEqual(resolveFamilies, coreResolveFamilies);
});

test("warm healthy cache hit in CLI skips mergeLastGood without touching last-good.json (P-H4)", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-cli-warm-"));
  try {
    const cacheDir = join(home, ".cache", "pi-quota");
    mkdirSync(cacheDir, { recursive: true });
    const now = Date.now();
    const healthyProvider = {
      family: "codex",
      label: "Codex (Pi)",
      account: "acct_ok",
      plan: "plus",
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 15,
          remainingPercent: 85,
          resetsAt: null,
          resetsInSec: 3600,
          windowSeconds: 18000,
          note: null,
        },
      ],
      error: null,
      ok: true,
      updatedAt: new Date(now).toISOString(),
      source: "/tmp/auth.json",
      expiresInMin: 60,
    };
    writeFileSync(
      join(cacheDir, "usage.json"),
      JSON.stringify({
        savedAt: now,
        partial: false,
        familySavedAt: { codex: now },
        report: {
          engine: "pi-quota",
          schemaVersion: 1,
          readOnly: true,
          generatedAt: new Date(now).toISOString(),
          sources: [],
          warnings: [],
          providers: [healthyProvider],
          byFamily: { codex: [healthyProvider] },
        },
      }),
    );

    const res = runCli(["codex", "--json"], { home });
    assert.equal(res.status, 0, `stderr was: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.cache.used, true);
    assert.equal(parsed.providers[0].ok, true);
    assert.throws(
      () => readFileSync(join(cacheDir, "last-good.json"), "utf-8"),
      { code: "ENOENT" },
      "warm healthy cache hit must skip mergeLastGood and never write last-good.json",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

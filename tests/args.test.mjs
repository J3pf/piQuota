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
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { runWatchLoop, tickReportCountdowns } from "../bin/piquota.js";
import { MAX_TIMER_MS, MAX_WATCH_INTERVAL_SEC, parseArgs, validateArgs } from "../src/cli/args.js";
import { authOpenCode, openLogin } from "../src/cli/commands/auth.js";
import { FAMILIES, enabledFamilies } from "../src/engine.js";
import { explainData, explainLines, resolveFamilies } from "../src/cli/explain.js";
import {
  FAMILIES as CORE_FAMILIES,
  FAMILY_ALIASES as CORE_FAMILY_ALIASES,
  enabledFamilies as coreEnabledFamilies,
  resolveFamilies as coreResolveFamilies,
} from "../src/families.js";
import { FAMILY_ALIASES } from "../src/cli/explain.js";
import { computeWindowPace, sanitizeReportForExport } from "../src/model.js";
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

test("v0.16 flags parse cleanly and --watch never swallows positional families or accepts invalid numbers", () => {
  const flags = parseArgs(["--waybar", "--notify", "--incidents", "--all"]);
  assert.equal(flags.waybar, true);
  assert.equal(flags.notify, true);
  assert.equal(flags.incidents, true);
  assert.equal(flags.all, true);
  assert.deepEqual(flags.unknown, []);

  // Subcommand --quiet and -q are accepted for `piquota ingest`.
  assert.deepEqual(parseArgs(["ingest", "claude-statusline", "--quiet"]).unknown, []);
  assert.deepEqual(parseArgs(["ingest", "claude-statusline", "-q"]).unknown, []);

  // --watch bare and followed by a family name (does NOT swallow `claude`).
  const watchBare = parseArgs(["--watch"]);
  assert.equal(watchBare.watch, true);
  assert.equal(watchBare.watchIntervalSec, 30);
  assert.deepEqual(watchBare.unknown, []);

  const watchFamily = parseArgs(["--watch", "claude"]);
  assert.equal(watchFamily.watch, true);
  assert.equal(watchFamily.watchIntervalSec, 30);
  assert.deepEqual(watchFamily.positionals, ["claude"]);
  assert.deepEqual(watchFamily.unknown, []);

  const watchNumeric = parseArgs(["--watch", "15", "codex"]);
  assert.equal(watchNumeric.watch, true);
  assert.equal(watchNumeric.watchIntervalSec, 15);
  assert.deepEqual(watchNumeric.positionals, ["codex"]);
  assert.deepEqual(watchNumeric.unknown, []);

  const watchThenShortFlag = parseArgs(["--watch", "-c"]);
  assert.equal(watchThenShortFlag.watch, true);
  assert.equal(watchThenShortFlag.compact, true);
  assert.deepEqual(watchThenShortFlag.unknown, []);

  // Invalid numeric values for --watch are rejected with exit 2.
  for (const bad of ["0", "-5", "Infinity", "-Infinity", "NaN"]) {
    const parsed = parseArgs(["--watch", bad]);
    assert.equal(parsed.watch, false, `bad --watch value ${bad} must not enable watch`);
    assert.deepEqual(parsed.positionals, [], `bad --watch value ${bad} must not leak into positionals`);
    assert.deepEqual(parsed.unknown, ["--watch", bad]);
  }
  const badCli = runCli(["--watch", "0"]);
  assert.equal(badCli.status, 2);
  assert.match(badCli.stderr, /unknown flag: --watch 0/);
});

test("CLI supports --explain --json offline, piquota ingest, and --waybar from warm cache", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-cli-v16-"));
  try {
    // 1. --explain --json runs completely offline and exits 0.
    const explainRes = runCli(["claude", "--explain", "--json"], { home });
    assert.equal(explainRes.status, 0, `stderr was: ${explainRes.stderr}`);
    const explainJson = JSON.parse(explainRes.stdout);
    assert.deepEqual(explainJson.families, ["claude"]);
    assert.equal(typeof explainJson.sqliteAvailable, "boolean");
    assert.ok(Array.isArray(explainJson.stores));

    // 2. `piquota ingest claude-statusline --quiet` writes statusline snapshot atomically.
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".local", "state"),
    };
    const ingestRes = spawnSync(process.execPath, [CLI, "ingest", "claude-statusline", "--quiet"], {
      encoding: "utf-8",
      env,
      input: JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 27, resets_at: Math.floor((Date.now() + 7200_000) / 1000) },
          seven_day: { used_percentage: 42, resets_at: Math.floor((Date.now() + 300_000_000) / 1000) },
        },
      }),
    });
    assert.equal(ingestRes.status, 0, `ingest stderr: ${ingestRes.stderr}`);
    const snapshotPath = join(home, ".local", "state", "pi-quota", "statusline", "claude.json");
    assert.equal(existsSync(snapshotPath), true, "ingest must persist claude statusline snapshot");

    // 3. --waybar emits valid Waybar JSON from warm cache.
    const cacheDir = join(home, ".cache", "pi-quota");
    mkdirSync(cacheDir, { recursive: true });
    const now = Date.now();
    const codex = {
      family: "codex",
      label: "Codex (Pi)",
      account: "alice@example.com",
      plan: "plus",
      primaryWindowId: "5h",
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 75,
          remainingPercent: 25,
          resetsAt: new Date(now + 3600_000).toISOString(),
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
          providers: [codex],
          byFamily: { codex: [codex] },
        },
      }),
    );

    const waybarRes = runCli(["codex", "--waybar"], { home });
    assert.equal(waybarRes.status, 0, `waybar stderr: ${waybarRes.stderr}`);
    const waybarJson = JSON.parse(waybarRes.stdout);
    assert.equal(waybarJson.text, "X 75%");
    assert.equal(waybarJson.class, "warning");
    assert.equal(waybarJson.percentage, 75);
    assert.equal(waybarJson.tooltip.includes("alice@example.com"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("runWatchLoop respects maxTicks and CLI --watch exits 0 cleanly on SIGINT", async () => {
  const frames = [];
  let cycles = 0;
  const code = await runWatchLoop({
    intervalSec: 0.02,
    maxTicks: 2,
    isTty: false,
    handleSignals: false,
    write: (chunk) => frames.push(chunk),
    fetchCycle: async (tick) => {
      cycles += 1;
      return { report: { tick }, cached: false, ageMs: 0 };
    },
    renderFrame: (report) => `frame:${report.tick}`,
  });
  assert.equal(code, 0);
  assert.equal(cycles, 2);
  assert.deepEqual(frames, ["frame:0\n", "frame:1\n"]);

  // Spawn real CLI with --watch 60 --waybar on warm cache and send SIGINT after first frame.
  const home = mkdtempSync(join(tmpdir(), "pi-quota-cli-watch-"));
  try {
    const cacheDir = join(home, ".cache", "pi-quota");
    mkdirSync(cacheDir, { recursive: true });
    const now = Date.now();
    const codex = {
      family: "codex",
      label: "Codex (Pi)",
      account: "acct_1",
      plan: "plus",
      primaryWindowId: "5h",
      windows: [{ id: "5h", label: "5h window", usedPercent: 20, remainingPercent: 80, resetsAt: null, resetsInSec: 3600, windowSeconds: 18000, note: null }],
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
          providers: [codex],
          byFamily: { codex: [codex] },
        },
      }),
    );

    const exitCode = await new Promise((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, [CLI, "codex", "--watch", "60", "--waybar"], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_STATE_HOME: join(home, ".local", "state"),
          PI_AUTH_PATH: join(home, ".pi", "agent", "auth.json"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let signaled = false;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectExit(new Error("watch CLI did not exit after SIGINT"));
      }, 10_000);
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf-8");
        if (!signaled && stdout.includes("\n")) {
          signaled = true;
          assert.equal(JSON.parse(stdout.trim()).text, "X 20%");
          child.kill("SIGINT");
        }
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        resolveExit(status);
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        rejectExit(error);
      });
    });
    assert.equal(exitCode, 0, "--watch must exit 0 cleanly on SIGINT");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("JD3-I03 & JD3-I04: runWatchLoop catches countdown render errors (stopping cleanly on EPIPE) and recomputes window pace on ticks", async () => {
  // 1. EPIPE inside countdown interval emitFrame stops cleanly with exit code 0 and no unhandled rejection.
  let unhandled = null;
  const onUnhandled = (reason) => {
    unhandled = reason;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    let renderCount = 0;
    const epipeCode = await runWatchLoop({
      intervalSec: 10,
      tickMs: 15,
      maxTicks: 5,
      isTty: true,
      handleSignals: false,
      write: () => {},
      fetchCycle: async () => ({
        report: {
          providers: [
            {
              family: "claude",
              windows: [{ id: "5h", label: "5h window", usedPercent: 50, remainingPercent: 50, resetsInSec: 9000, windowSeconds: 18_000 }],
            },
          ],
        },
        cached: false,
        ageMs: 0,
      }),
      renderFrame: async () => {
        renderCount += 1;
        if (renderCount >= 2) {
          const e = /** @type {Error & { code?: string }} */ (new Error("write EPIPE"));
          e.code = "EPIPE";
          throw e;
        }
        return "frame";
      },
    });
    assert.equal(epipeCode, 0, "EPIPE during countdown tick must stop cleanly with exit code 0");
    assert.ok(renderCount >= 2);
    assert.equal(unhandled, null, "countdown tick rejection must never surface as unhandledRejection");

    // 2. Countdown ticks recompute win.pace as nowFn advances.
    const baseNow = 1_800_000_000_000;
    let fakeNow = baseNow;
    /** @type {any[]} */
    const seenPaces = [];
    const paceCode = await runWatchLoop({
      intervalSec: 0.08,
      tickMs: 15,
      maxTicks: 2,
      isTty: true,
      handleSignals: false,
      nowFn: () => fakeNow,
      write: () => {},
      fetchCycle: async () => ({
        report: {
          providers: [
            {
              family: "claude",
              windows: [
                {
                  id: "5h",
                  label: "5h window",
                  usedPercent: 55,
                  remainingPercent: 45,
                  resetsAt: new Date(baseNow + 4 * 3600_000).toISOString(),
                  resetsInSec: 4 * 3600,
                  windowSeconds: 5 * 3600,
                  pace: { elapsedPercent: 20, deltaPercent: 35, status: "deficit", runsOutInSec: 2945, lastsUntilReset: false },
                },
              ],
            },
          ],
        },
        cached: false,
        ageMs: 0,
      }),
      renderFrame: (report) => {
        seenPaces.push(report.providers[0].windows[0].pace);
        // Advance clock by 30 minutes after initial render so countdown tick recomputes pace!
        fakeNow = baseNow + 1800_000;
        return "ok";
      },
    });
    assert.equal(paceCode, 0);
    assert.equal(seenPaces[0]?.elapsedPercent, 20);
    assert.ok(
      seenPaces.some((p) => p?.elapsedPercent === 30 && p?.deltaPercent === 25),
      "countdown tick must recompute win.pace against advancing clock",
    );
    assert.equal(unhandled, null);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("JD3-I09: leading flags before `ingest` are forwarded to runIngestCommand", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-cli-ingest-lead-"));
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".local", "state"),
    };
    // `-q` BEFORE `ingest` must suppress stdout/stderr and persist the snapshot.
    const quietLead = spawnSync(process.execPath, [CLI, "-q", "ingest", "claude-statusline"], {
      encoding: "utf-8",
      env,
      input: JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 33, resets_at: Math.floor((Date.now() + 7200_000) / 1000) },
        },
      }),
    });
    assert.equal(quietLead.status, 0, `stderr was: ${quietLead.stderr}`);
    assert.equal(quietLead.stdout, "", "leading -q before ingest must silence stdout");
    assert.equal(quietLead.stderr, "", "leading -q before ingest must silence stderr");
    const snapPath = join(home, ".local", "state", "pi-quota", "statusline", "claude.json");
    assert.equal(existsSync(snapPath), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("v0.17 flags and subcommands: --no-history, mcp, and recommend parse cleanly and --help documents them", () => {
  assert.equal(parseArgs([]).noHistory, false);
  const noHistory = parseArgs(["--no-history"]);
  assert.equal(noHistory.noHistory, true);
  assert.deepEqual(noHistory.unknown, []);

  const mcpArgs = parseArgs(["mcp"]);
  assert.deepEqual(mcpArgs.positionals, ["mcp"]);
  assert.deepEqual(mcpArgs.unknown, []);

  const recArgs = parseArgs(["recommend", "claude", "codex", "--json", "--no-history"]);
  assert.deepEqual(recArgs.positionals, ["recommend", "claude", "codex"]);
  assert.equal(recArgs.json, true);
  assert.equal(recArgs.noHistory, true);
  assert.deepEqual(recArgs.unknown, []);

  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--no-history/);
  assert.match(help.stdout, /piquota recommend/);
  assert.match(help.stdout, /piquota mcp/);

  const mcpHelp = runCli(["mcp", "--help"]);
  assert.equal(mcpHelp.status, 0);
  assert.match(mcpHelp.stdout, /mcpServers/);
  assert.match(mcpHelp.stdout, /get_quota/);
  assert.match(mcpHelp.stdout, /recommend_provider/);
  assert.match(mcpHelp.stdout, /explain_diagnostics/);
  assert.match(mcpHelp.stdout, /check_incidents/);
});

test("CLI piquota mcp speaks strict newline-delimited JSON-RPC 2.0 over stdio", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-cli-mcp-"));
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      PI_QUOTA_AUTH_PATH: join(home, ".pi", "agent", "auth.json"),
      PI_AUTH_PATH: join(home, ".pi", "agent", "auth.json"),
      PI_QUOTA_CLAUDE_CODE_CREDENTIALS: join(home, ".claude", ".credentials.json"),
      PI_QUOTA_CODEX_AUTH_PATH: join(home, ".codex", "auth.json"),
    };

    const result = await new Promise((resolveDone, rejectDone) => {
      const child = spawn(process.execPath, [CLI, "mcp"], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectDone(new Error("piquota mcp did not exit on stdin EOF"));
      }, 15_000);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf-8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf-8");
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        resolveDone({ status, stdout, stderr });
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        rejectDone(error);
      });

      const frames = [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
        }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      ];
      child.stdin.end(`${frames.join("\n")}\n`);
    });

    assert.equal(result.status, 0, `mcp exited ${result.status}, stderr: ${result.stderr}`);
    const lines = result.stdout.split("\n").filter((line) => line.trim() !== "");
    assert.equal(lines.length, 3, `expected exactly 3 JSON-RPC responses on stdout, got: ${result.stdout}`);
    const parsed = lines.map((line) => JSON.parse(line));

    assert.equal(parsed[0].jsonrpc, "2.0");
    assert.equal(parsed[0].id, 1);
    assert.equal(parsed[0].result.protocolVersion, "2024-11-05");
    assert.equal(parsed[0].result.serverInfo.name, "piquota");
    assert.equal(parsed[0].result.serverInfo.version, PKG_VERSION);

    assert.equal(parsed[1].jsonrpc, "2.0");
    assert.equal(parsed[1].id, 2);
    assert.deepEqual(parsed[1].result, {});

    assert.equal(parsed[2].jsonrpc, "2.0");
    assert.equal(parsed[2].id, 3);
    const toolNames = parsed[2].result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ["get_quota", "recommend_provider", "explain_diagnostics", "check_incidents"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI piquota recommend [--json] ranks providers, --json attaches recommended, and --no-history skips history.json", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-cli-rec-"));
  const emptyHome = mkdtempSync(join(tmpdir(), "pi-quota-cli-rec-empty-"));
  try {
    const cacheDir = join(home, ".cache", "pi-quota");
    mkdirSync(cacheDir, { recursive: true });
    const now = Date.now();
    const claude = {
      family: "claude",
      label: "Claude (Pi)",
      account: "alice@example.com",
      plan: "max",
      primaryWindowId: "5h",
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 20,
          remainingPercent: 80,
          resetsAt: new Date(now + 10_800_000).toISOString(),
          resetsInSec: 10_800,
          windowSeconds: 18_000,
          note: null,
        },
      ],
      error: null,
      ok: true,
      updatedAt: new Date(now).toISOString(),
      source: "/tmp/auth.json",
      sourceKind: "pi",
      expiresInMin: 120,
    };
    const codex = {
      family: "codex",
      label: "Codex (Pi)",
      account: "alice@example.com",
      plan: "plus",
      primaryWindowId: "5h",
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 85,
          remainingPercent: 15,
          resetsAt: new Date(now + 10_800_000).toISOString(),
          resetsInSec: 10_800,
          windowSeconds: 18_000,
          note: null,
        },
      ],
      error: null,
      ok: true,
      updatedAt: new Date(now).toISOString(),
      source: "/tmp/auth.json",
      sourceKind: "pi",
      expiresInMin: 120,
    };
    writeFileSync(
      join(cacheDir, "usage.json"),
      JSON.stringify({
        savedAt: now,
        partial: false,
        familySavedAt: { claude: now, codex: now },
        report: {
          engine: "pi-quota",
          schemaVersion: 1,
          readOnly: true,
          generatedAt: new Date(now).toISOString(),
          sources: [],
          warnings: [],
          providers: [claude, codex],
          byFamily: { claude: [claude], codex: [codex] },
        },
      }),
    );

    const historyPath = join(home, ".local", "state", "pi-quota", "history.json");

    // 1. piquota --json attaches `recommended` and respects --no-history (no history.json written).
    const jsonRes = runCli(["claude", "codex", "--json", "--no-history"], { home });
    assert.equal(jsonRes.status, 0, `stderr was: ${jsonRes.stderr}`);
    assert.equal(jsonRes.stdout.includes("alice@example.com"), false, "--json must redact emails");
    const jsonReport = JSON.parse(jsonRes.stdout);
    assert.ok(jsonReport.recommended, "--json output must include recommended");
    assert.equal(jsonReport.recommended.best?.family, "claude");
    assert.equal(jsonReport.recommended.ranked.length, 2);
    assert.equal(existsSync(historyPath), false, "--no-history must not create history.json");

    // 2. piquota recommend --json ranks providers and keeps cache hits read-only for history.json.
    const recJsonRes = runCli(["recommend", "claude", "codex", "--json"], { home });
    assert.equal(recJsonRes.status, 0, `stderr was: ${recJsonRes.stderr}`);
    assert.equal(recJsonRes.stdout.includes("alice@example.com"), false, "recommend --json must redact emails");
    const recJson = JSON.parse(recJsonRes.stdout);
    assert.equal(recJson.best?.family, "claude");
    assert.equal(recJson.ranked.length, 2);
    assert.equal(recJson.ranked[1].family, "codex");
    assert.equal(typeof recJson.generatedAt, "string");
    assert.equal(recJson.cache.used, true);
    assert.equal(existsSync(historyPath), false, "cache hit must not write duplicate samples into history.json");

    // 2b. When history.json already has samples, a cache hit still enriches sparklines read-only.
    mkdirSync(join(home, ".local", "state", "pi-quota"), { recursive: true });
    const seedHistory = {
      version: 1,
      series: {
        "claude:pi:5h": [
          { ts: now - 30 * 60_000, used: 10 },
          { ts: now - 5 * 60_000, used: 20 },
        ],
      },
    };
    writeFileSync(historyPath, JSON.stringify(seedHistory));
    const cachedEnrichedRes = runCli(["claude", "codex", "--json"], { home });
    assert.equal(cachedEnrichedRes.status, 0, `stderr was: ${cachedEnrichedRes.stderr}`);
    const cachedEnriched = JSON.parse(cachedEnrichedRes.stdout);
    assert.equal(typeof cachedEnriched.byFamily.claude[0].windows[0].sparkline, "string");
    assert.equal(cachedEnriched.byFamily.claude[0].windows[0].recentBurnPctPerHour, 24);
    assert.deepEqual(JSON.parse(readFileSync(historyPath, "utf8")).series["claude:pi:5h"].length, 2);

    // 3. piquota recommend text output renders cleanly with --no-color.
    const recTextRes = runCli(["recommend", "claude", "codex", "--no-color"], { home });
    assert.equal(recTextRes.status, 0, `stderr was: ${recTextRes.stderr}`);
    assert.match(recTextRes.stdout, /Recommended:/);
    assert.match(recTextRes.stdout, /Claude/);
    assert.equal(recTextRes.stdout.includes("\u001b["), false);

    // 4. piquota recommend exits 1 when no healthy provider has remaining headroom.
    const emptyRes = runCli(["recommend", "codex", "--no-cache", "--json"], { home: emptyHome });
    assert.equal(emptyRes.status, 1);
    const emptyJson = JSON.parse(emptyRes.stdout);
    assert.equal(emptyJson.best, null);
    assert.deepEqual(emptyJson.ranked, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(emptyHome, { recursive: true, force: true });
  }
});

test("parseArgs clamps 32-bit timer flags and parses --no-refresh cleanly (RES-012, READ-011)", () => {
  const huge = parseArgs(["--ttl", "9999999999", "--timeout", "9999999999", "--watch", "9999999999", "--no-refresh"]);
  assert.deepEqual(huge.unknown, []);
  assert.equal(huge.ttlMs, MAX_TIMER_MS);
  assert.equal(huge.timeoutMs, MAX_TIMER_MS);
  assert.equal(huge.watch, true);
  assert.equal(huge.watchIntervalSec, MAX_WATCH_INTERVAL_SEC);
  assert.equal(huge.watchIntervalSec * 1000 <= MAX_TIMER_MS, true);
  assert.equal(huge.noRefresh, true);
  assert.equal(parseArgs([]).noRefresh, false);
});

test("CLI rejects extra positionals on mcp/omarchy, rejects recommend --watch, and documents mcp --no-history (REL-011, READ-007)", () => {
  const mcpExtra = runCli(["mcp", "extra"]);
  assert.equal(mcpExtra.status, 2);
  assert.match(mcpExtra.stderr, /unexpected argument for mcp: extra/);

  const omarchyExtra = runCli(["omarchy", "extra"]);
  assert.equal(omarchyExtra.status, 2);
  assert.match(omarchyExtra.stderr, /unexpected argument for omarchy: extra/);

  const recWatch = runCli(["recommend", "--watch"]);
  assert.equal(recWatch.status, 2);
  assert.match(recWatch.stderr, /--watch is not supported with `piquota recommend`/);

  const mcpHelp = runCli(["mcp", "--help"]);
  assert.equal(mcpHelp.status, 0);
  assert.match(mcpHelp.stdout, /--no-history/);

  const mainHelp = runCli(["--help"]);
  assert.equal(mainHelp.status, 0);
  assert.match(mainHelp.stdout, /piquota mcp .*--no-history/);
});

test("runWatchLoop exits 0 on stdout EPIPE and detaches its stdout error listener on stop (P1-03, RES-003)", async () => {
  // 1. Default process.stdout listener is attached during runWatchLoop and detached cleanly on stop.
  const beforeDefaultCount = process.stdout.listenerCount("error");
  let sawAttached = false;
  const normalCode = await runWatchLoop({
    intervalSec: 0.02,
    maxTicks: 1,
    isTty: false,
    handleSignals: false,
    write: () => {
      sawAttached = process.stdout.listenerCount("error") === beforeDefaultCount + 1;
    },
    fetchCycle: async () => ({ report: { providers: [] }, cached: false, ageMs: 0 }),
    renderFrame: () => "frame",
  });
  assert.equal(normalCode, 0);
  assert.equal(sawAttached, true, "runWatchLoop must attach an error listener to process.stdout while active");
  assert.equal(
    process.stdout.listenerCount("error"),
    beforeDefaultCount,
    "runWatchLoop must detach its process.stdout error listener on stop",
  );

  // 2. Emitting EPIPE on the stdout stream stops runWatchLoop cleanly with exit 0 and detaches the listener.
  const fakeStdout = new EventEmitter();
  const code = await runWatchLoop({
    intervalSec: 60,
    maxTicks: 10,
    isTty: false,
    handleSignals: false,
    stdout: fakeStdout,
    write: () => {
      const epipe = /** @type {Error & { code?: string }} */ (new Error("write EPIPE"));
      epipe.code = "EPIPE";
      fakeStdout.emit("error", epipe);
    },
    fetchCycle: async () => ({ report: { providers: [] }, cached: false, ageMs: 0 }),
    renderFrame: () => "frame",
  });
  assert.equal(code, 0, "stdout EPIPE event must stop runWatchLoop cleanly with exit 0");
  assert.equal(fakeStdout.listenerCount("error"), 0, "EPIPE stop must detach stdout error listener");
});

test("explainData deeply redacts paths/env values and defaults allowBrowser to false (P1-06, P1-08)", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-explain-redact-"));
  try {
    const emailDir = join(home, "alice@corp.example");
    mkdirSync(emailDir, { recursive: true });
    const storePath = join(emailDir, "auth.json");
    writeFileSync(storePath, JSON.stringify({}), "utf-8");

    let fakeBrowserRead = false;
    const fakeStore = {
      browser: "firefox",
      profile: "default",
      dbPath: join(home, "nonexistent-cookies.sqlite"),
      readability: "plaintext",
      get path() {
        fakeBrowserRead = true;
        return join(home, "nonexistent-cookies.sqlite");
      },
    };

    const data = explainData(["opencode-go"], {
      home,
      paths: [storePath],
      usersRoot: join(home, "no-win"),
      stores: [/** @type {any} */ (fakeStore)],
      env: {
        PI_QUOTA_CLAUDE_SOURCE: "alice@corp.example",
        PI_QUOTA_CODEX_SOURCE: "Bearer supersecretvalue12345",
        PI_QUOTA_ANTIGRAVITY_SOURCE: "sk-ant-oat01-secretvalue99999",
      },
    });
    const serialized = JSON.stringify(data);
    assert.equal(serialized.includes("alice@corp.example"), false, "explainData must redact email addresses in paths and env values");
    assert.equal(serialized.includes("supersecretvalue12345"), false, "explainData must redact Bearer tokens in env values");
    assert.equal(serialized.includes("secretvalue99999"), false, "explainData must redact sk- tokens in env values");
    assert.match(data.stores[0].path, /<email>/);
    assert.equal(
      data.openCode.primaryEndpoint,
      "GET https://opencode.ai/zen/go/v1/usage (Bearer API key)",
      "static primaryEndpoint label must stay intact",
    );
    assert.equal(fakeBrowserRead, false, "explainData must default allowBrowser to false and avoid touching browser stores");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("openLogin validates URL scheme/metacharacters and authOpenCode --paste enforces 16 KB cap and single-line cookie (P2-02, RISK-011)", async () => {
  for (const badUrl of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://opencode.ai/auth&calc.exe",
    "https://opencode.ai/auth|whoami",
    "https://opencode.ai/auth^cmd",
    "https://opencode.ai/auth%PATH%",
    "https://opencode.ai/auth<in",
    "https://opencode.ai/auth>out",
    'https://opencode.ai/auth"x',
    "https://opencode.ai/auth!var!",
    "https://opencode.ai/auth\r\nEvil: 1",
    "not-a-url",
  ]) {
    const res = openLogin(badUrl, { platform: "win32" });
    assert.equal(res.launched, false, `openLogin must reject ${JSON.stringify(badUrl)}`);
    assert.equal(res.via, "none");
    assert.match(res.error ?? "", /invalid login URL/);
  }

  const home = mkdtempSync(join(tmpdir(), "pi-quota-auth-paste-"));
  try {
    const tooLarge = Readable.from([Buffer.alloc(16 * 1024 + 1, "a")]);
    const bigCode = await authOpenCode(["auth", "opencode", "--paste"], { stdin: tooLarge, home, env: {} });
    assert.equal(bigCode, 2, "authOpenCode --paste must reject stdin larger than 16 KB");

    const multiLine = Readable.from(["session_part_1\nX-Injected: yes\n"]);
    const newlineCode = await authOpenCode(["auth", "opencode", "--paste"], { stdin: multiLine, home, env: {} });
    assert.equal(newlineCode, 2, "authOpenCode --paste must reject embedded LF in cookie");

    const crCookie = Readable.from(["session_part_1\rX-Injected: yes"]);
    const crCode = await authOpenCode(["auth", "opencode", "--paste"], { stdin: crCookie, home, env: {} });
    assert.equal(crCode, 2, "authOpenCode --paste must reject embedded CR in cookie");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("L1-7 & P1-3: tickReportCountdowns updates byFamily, runWatchLoop advances ageMs, guards slow ticks, and honors clearScreen: false", async () => {
  const baseNow = 1_800_000_000_000;
  const provider = {
    family: "claude",
    windows: [
      {
        id: "5h",
        label: "5h window",
        usedPercent: 40,
        remainingPercent: 60,
        resetsAt: new Date(baseNow + 3600_000).toISOString(),
        resetsInSec: 3600,
        windowSeconds: 18_000,
      },
    ],
  };
  const initialReport = {
    providers: [provider],
    byFamily: { claude: [provider] },
  };
  const ticked = tickReportCountdowns(initialReport, baseNow, baseNow + 60_000, computeWindowPace);
  assert.equal(ticked.providers[0].windows[0].resetsInSec, 3540);
  assert.equal(ticked.byFamily.claude[0].windows[0].resetsInSec, 3540, "byFamily must be rebuilt from ticked providers");
  assert.strictEqual(ticked.byFamily.claude[0], ticked.providers[0]);

  // runWatchLoop advances ageMs on countdown ticks and prevents overlapping slow renders.
  let fakeNow = baseNow;
  /** @type {number[]} */
  const seenAges = [];
  let inFlight = 0;
  let maxOverlap = 0;
  /** @type {string[]} */
  const written = [];
  const code = await runWatchLoop({
    intervalSec: 0.12,
    tickMs: 15,
    maxTicks: 2,
    isTty: true,
    clearScreen: false,
    handleSignals: false,
    nowFn: () => fakeNow,
    write: (chunk) => written.push(chunk),
    fetchCycle: async () => ({ report: initialReport, cached: true, ageMs: 5_000 }),
    renderFrame: async (_report, meta) => {
      inFlight += 1;
      maxOverlap = Math.max(maxOverlap, inFlight);
      seenAges.push(meta.ageMs);
      fakeNow += 2_000;
      await new Promise((resolve) => setTimeout(resolve, 30));
      inFlight -= 1;
      return "ok";
    },
  });
  assert.equal(code, 0);
  assert.equal(maxOverlap, 1, "countdown renders must never overlap");
  assert.ok(seenAges.some((age) => age > 5_000), `countdown tick must advance ageMs (saw ${seenAges.join(",")})`);
  assert.equal(
    written.some((chunk) => chunk.includes("\u001b[2J")),
    false,
    "clearScreen: false must suppress ANSI screen clear escapes",
  );
});

test("L1-10 & L1-9: case-insensitive ALL, incompatible flag combination rejection (exit 2), and authStatus path redaction", async () => {
  assert.deepEqual(resolveFamilies(["ALL"]), { families: [], unknown: [], explicit: false });
  assert.deepEqual(resolveFamilies(["All", "claude"]), { families: ["claude"], unknown: [], explicit: true });

  // Unit-check validateArgs on clearly incompatible combinations.
  for (const argv of [
    ["mcp", "--watch"],
    ["mcp", "--json"],
    ["mcp", "--waybar"],
    ["omarchy", "--watch"],
    ["omarchy", "--json"],
    ["omarchy", "--waybar"],
    ["recommend", "--notify"],
    ["recommend", "--sync-omarchy"],
    ["auth", "status", "extra"],
    ["gentle-pi", "status", "extra"],
    ["claude", "--paste"],
    ["claude", "--no-browser"],
    ["claude", "--wait", "10"],
    ["claude", "--quiet"],
    ["claude", "-q"],
  ]) {
    const errMsg = validateArgs(parseArgs(argv));
    assert.ok(errMsg, `expected validateArgs to reject ${argv.join(" ")}`);
  }

  // Spot-check CLI exit 2 enforcement.
  for (const argv of [
    ["mcp", "--json"],
    ["omarchy", "--waybar"],
    ["recommend", "--notify"],
    ["auth", "status", "extra"],
    ["claude", "--paste"],
    ["claude", "--quiet"],
  ]) {
    const res = runCli(argv);
    assert.equal(res.status, 2, `CLI must exit 2 for ${argv.join(" ")}, got ${res.status}`);
  }

  // L1-9: authStatus redacts email-bearing store paths.
  const home = mkdtempSync(join(tmpdir(), "pi-quota-auth-status-"));
  try {
    const emailHome = join(home, "alice@corp.example");
    const piDir = join(emailHome, ".pi", "agent");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, "auth.json"), JSON.stringify({}), "utf-8");

    const statusRes = runCli(["auth", "status"], { home: emailHome });
    assert.equal(statusRes.status, 0, `stderr was: ${statusRes.stderr}`);
    assert.equal(
      statusRes.stdout.includes("alice@corp.example"),
      false,
      "auth status must redact email-bearing paths",
    );
    assert.match(statusRes.stdout, /<email>/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI forwards explicit families into recommendProvider so explicit github-actions requests rank cleanly", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-rec-gha-cli-"));
  try {
    const cacheDir = join(home, ".cache", "pi-quota");
    mkdirSync(cacheDir, { recursive: true });
    const now = Date.now();
    const gha = {
      family: "github-actions",
      label: "GitHub Actions",
      primaryWindowId: "monthly",
      account: "my-org",
      plan: "team",
      ok: true,
      error: null,
      updatedAt: new Date(now).toISOString(),
      expiresInMin: null,
      windows: [
        {
          id: "monthly",
          label: "Monthly minutes",
          usedPercent: 10,
          remainingPercent: 90,
          resetsAt: new Date(now + 10 * 86_400_000).toISOString(),
          resetsInSec: 10 * 86_400,
          windowSeconds: 30 * 86_400,
          note: null,
        },
      ],
    };
    const claude = {
      family: "claude",
      label: "Claude (Pi)",
      primaryWindowId: "5h",
      account: "acct",
      plan: "pro",
      ok: true,
      error: null,
      updatedAt: new Date(now).toISOString(),
      expiresInMin: 60,
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 40,
          remainingPercent: 60,
          resetsAt: new Date(now + 10_800_000).toISOString(),
          resetsInSec: 10_800,
          windowSeconds: 18_000,
          note: null,
        },
      ],
    };
    const makeNc = (family) => ({
      family,
      label: family,
      account: "unknown",
      plan: null,
      ok: false,
      notConfigured: true,
      error: `no ${family} credential`,
      updatedAt: new Date(now).toISOString(),
      expiresInMin: null,
      windows: [],
    });
    const codexNc = makeNc("codex");
    const agyNc = makeNc("antigravity");
    const goNc = makeNc("opencode-go");

    writeFileSync(
      join(cacheDir, "usage.json"),
      JSON.stringify({
        savedAt: now,
        partial: false,
        familySavedAt: {
          claude: now,
          codex: now,
          antigravity: now,
          "opencode-go": now,
          "github-actions": now,
        },
        report: {
          engine: "pi-quota",
          schemaVersion: 1,
          readOnly: true,
          generatedAt: new Date(now).toISOString(),
          sources: [],
          warnings: [],
          providers: [claude, codexNc, agyNc, goNc, gha],
          byFamily: {
            claude: [claude],
            codex: [codexNc],
            antigravity: [agyNc],
            "opencode-go": [goNc],
            "github-actions": [gha],
          },
        },
      }),
    );

    // Explicit `piquota recommend github-actions --json` ranks github-actions and exits 0.
    const recGha = runCli(["recommend", "github-actions", "--json", "--no-history"], { home });
    assert.equal(recGha.status, 0, `stderr was: ${recGha.stderr}`);
    const recGhaJson = JSON.parse(recGha.stdout);
    assert.equal(recGhaJson.best?.family, "github-actions");

    // Explicit `piquota github-actions --json` also includes github-actions in `recommended`.
    const jsonGha = runCli(["github-actions", "--json", "--no-history"], { home });
    assert.equal(jsonGha.status, 0, `stderr was: ${jsonGha.stderr}`);
    const jsonGhaData = JSON.parse(jsonGha.stdout);
    assert.equal(jsonGhaData.recommended?.best?.family, "github-actions");

    // Default `piquota recommend --json` (no explicit families) still excludes non-LLM github-actions.
    const recDefault = runCli(["recommend", "--json", "--no-history"], {
      home,
      env: { PI_QUOTA_GITHUB_ACTIONS: "1" },
    });
    assert.equal(recDefault.status, 0, `stderr was: ${recDefault.stderr}`);
    const recDefaultJson = JSON.parse(recDefault.stdout);
    assert.equal(recDefaultJson.best?.family, "claude");
    assert.equal(recDefaultJson.ranked.some((item) => item.family === "github-actions"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("JD5-I02: authStatus recognizes legacy ~/.config/pi-quota/opencode-workspace cache", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-legacy-ws-"));
  try {
    const legacyDir = join(home, ".config", "pi-quota");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "opencode-workspace"), "wrk_legacy_123\n");

    const res = runCli(["auth", "status"], { home });
    assert.equal(res.status, 0, `stderr was: ${res.stderr}`);
    assert.match(res.stdout, /workspace\s+cached/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

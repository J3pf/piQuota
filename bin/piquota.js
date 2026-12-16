#!/usr/bin/env node
/**
 * piquota — independent, read-only quota for the credentials Pi already owns.
 *
 *   piquota                      panel for Claude, Codex, Antigravity, OpenCode Go
 *   piquota --json               normalized report (used by rp-host / tools)
 *   piquota --waybar             Waybar custom-module JSON ({ text, tooltip, class, percentage })
 *   piquota --watch [seconds]    live in-process refresh loop with ticking countdowns
 *   piquota --compact | --status | --explain [--json]
 *   piquota recommend [families...] [--json]
 *                                rank active providers by real remaining headroom
 *   piquota mcp                  zero-dependency stdio MCP server (JSON-RPC 2.0)
 *   piquota auth opencode        open the OpenCode login and capture the session
 *   piquota auth status          show which credential sources are reachable
 *   piquota ingest <target>      passive statusline collector (claude-statusline | agy-statusline)
 *   piquota omarchy [--all]      publish pi-*.json records for Omarchy's Agents bar panel
 *   piquota gentle-pi <status|apply|revert>
 *                                the rail slot gentle-pi needs to paint the quota card
 */

import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { clearCache, withCache } from "../src/cache.js";
import { parseArgs } from "../src/cli/args.js";
import { err, out } from "../src/cli/output.js";
import { enabledFamilies, resolveFamilies } from "../src/families.js";
import { redact } from "../src/http.js";
import { computeWindowPace, sanitizeReportForExport } from "../src/model.js";

/** @type {string | null} */
let cachedVersion = null;

function readVersion() {
  if (cachedVersion === null) {
    cachedVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")).version;
  }
  return cachedVersion;
}

function buildHelp() {
  const version = readVersion();
  return `piquota ${version} — read-only quota from Pi's provider credentials

Usage:
  piquota [families...] [flags]
  piquota recommend [families...] [--json] [flags]
  piquota mcp [--no-cache] [--ttl <seconds>] [--timeout <ms>]
  piquota auth <opencode|status> [flags]
  piquota ingest <claude-statusline|agy-statusline> [--quiet]
  piquota gentle-pi <status|apply|revert>
  piquota omarchy [--all] [--notify]

Quota:
  --json             Emit the normalized report as JSON (with \`recommended\`, for rp-host and automations)
  --waybar           Emit Waybar custom-module JSON ({ text, tooltip, class, percentage })
  --watch [seconds]  Refresh continuously in-process (default 30s; Ctrl-C exits 0)
  --compact, -c      One line per provider
  --status           Single line with rings
  --box              Compact right-aligned 5-row box widget
  --sync-omarchy     Also publish Omarchy pi-*.json records in the same run
  --notify           Send desktop alerts on threshold crossings and reset recovery
  --incidents        Check public vendor Statuspage endpoints on transient failures
  --all              With \`omarchy\` / \`--sync-omarchy\`, bypass native Omarchy 4 dedup
  --no-color         Disable ANSI colors
  --no-cache         Skip the local cache
  --no-history       Skip rolling history recording and sparkline/burn enrichment
  --force            Ignore a still-fresh cache entry
  --ttl <seconds>    Cache TTL (default 60)
  --timeout <ms>     Per-request timeout (default 15000)
  --no-refresh       Never refresh Antigravity's token in memory
  --explain          Show which stores/fields are read (names only; add --json for offline JSON)
  --clear-cache      Delete the local cache and exit
  --version          Print the version and exit

Routing & MCP:
  piquota recommend [families...] [--json]
                                   rank active providers by remaining headroom, pace & velocity
  piquota mcp                      run the read-only stdio MCP server (JSON-RPC 2.0)
  piquota mcp --help               print MCP usage and client configuration snippet

Auth (OpenCode Go session, the only credential Pi does not store):
  piquota auth opencode            open the login and capture the browser cookie
  piquota auth opencode --paste    read the cookie from stdin instead
  piquota auth opencode --no-browser
                                   print the URL without launching a browser
  piquota auth opencode --wait <s> how long to wait for the login (default 180)
  piquota auth status              report every credential source

Statusline ingestion (passive, opt-in, zero credential reads):
  piquota ingest claude-statusline Read Claude Code v2.1.80+ statusLine JSON from stdin
  piquota ingest agy-statusline    Read Antigravity CLI statusLine JSON from stdin

Omarchy:
  piquota omarchy                  write pi-<family>.json records for Omarchy's Agents bar panel
                                   (dir: $PI_QUOTA_OMARCHY_DIR or $XDG_STATE_HOME/omarchy/agents/usage)
                                   run it on a timer: ./install.sh --omarchy-timer

Guarantees:
  * ~/.pi/agent/auth.json is opened read-only. Never written, synced or refreshed.
  * Antigravity's access token may be refreshed in memory; it is never persisted.
  * Browser cookie databases are copied and opened read-only; values are never logged.
  * Only percentages, window labels, reset times and plan names leave this machine.
  * \`omarchy\` (opt-in) writes only pi-*.json records, atomically, into Omarchy's usage dir;
    records hold plan names, percentages, window labels, reset times and balances/spend, never accounts.
  * \`gentle-pi\` is the one file this tool edits outside its own state: it appends
    piQuota's part to gentle-pi's rail allowlist so the card can be painted there.
    The edit is one array literal, it is reversible with \`piquota gentle-pi revert\`,
    and the previous revision is kept next to the file as a \`.pi-quota-backup\`.
`;
}

function buildMcpHelp() {
  const version = readVersion();
  return `piquota mcp (${version}) — zero-dependency read-only stdio MCP server

Usage:
  piquota mcp [--no-cache] [--ttl <seconds>] [--timeout <ms>]

Transport:
  Newline-delimited JSON-RPC 2.0 on stdin/stdout (protocol 2024-11-05).
  Diagnostics go strictly to stderr; stdout emits only JSON-RPC frames.

Tools (read-only, strictly redacted):
  get_quota            Read quota windows, burn pace, sparklines, and status
  recommend_provider   Rank active providers by real remaining headroom
  explain_diagnostics  Offline credential-store, cache, and backoff diagnostics
  check_incidents      Query public vendor Statuspage endpoints

Resources:
  piquota://quota/current
  piquota://diagnostics

Client config snippet (Claude Code / Codex / Cursor / Pi):
  {
    "mcpServers": {
      "piquota": {
        "command": "piquota",
        "args": ["mcp"]
      }
    }
  }
`;
}

/**
 * True when every provider in a warm cached report already succeeded with at
 * least one rate-limit window, so `mergeLastGood` cannot restore or update anything.
 *
 * @param {{ providers?: Array<{ ok?: boolean, windows?: unknown[] }> }} report
 * @returns {boolean}
 */
function isWarmHealthyReport(report) {
  return Array.isArray(report?.providers) && report.providers.every((p) => p.ok && (p.windows?.length ?? 0) > 0);
}

/**
 * Return a shallow-cloned report whose window `resetsInSec` values reflect
 * `nowMs` (using `resetsAt` when available, or decrementing by `elapsedSec`).
 *
 * @param {any} report
 * @param {number} fetchedAtMs
 * @param {number} nowMs
 */
function tickReportCountdowns(report, fetchedAtMs, nowMs) {
  if (!report || !Array.isArray(report.providers)) return report;
  const elapsedSec = Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
  return {
    ...report,
    providers: report.providers.map((provider) => {
      if (!provider || !Array.isArray(provider.windows)) return provider;
      return {
        ...provider,
        windows: provider.windows.map((win) => {
          if (!win || typeof win !== "object") return win;
          if (typeof win.resetsAt === "string" && win.resetsAt) {
            const target = Date.parse(win.resetsAt);
            if (Number.isFinite(target)) {
              const updated = { ...win, resetsInSec: Math.max(0, Math.round((target - nowMs) / 1000)) };
              return { ...updated, pace: computeWindowPace(updated, nowMs) };
            }
          }
          if (typeof win.resetsInSec === "number" && Number.isFinite(win.resetsInSec)) {
            const updated = { ...win, resetsInSec: Math.max(0, win.resetsInSec - elapsedSec) };
            return { ...updated, pace: computeWindowPace(updated, nowMs) };
          }
          return win;
        }),
      };
    }),
  };
}

/**
 * In-process `--watch` refresh loop.
 *
 * Re-queries quota on `intervalSec`, optionally ticks live countdowns between
 * fetches on TTYs, and handles `SIGINT` / `SIGTERM` cleanly to exit `0` with no
 * lingering timers. Supports `maxTicks` for deterministic testing.
 *
 * @param {{
 *   intervalSec: number,
 *   fetchCycle: (tickIndex: number) => Promise<{ report: any, cached: boolean, ageMs: number }>,
 *   renderFrame: (report: any, meta: { cached: boolean, ageMs: number }) => Promise<string> | string,
 *   onCycle?: (result: { report: any, cached: boolean, ageMs: number }) => Promise<void> | void,
 *   isTty?: boolean,
 *   write?: (chunk: string) => void,
 *   maxTicks?: number,
 *   tickMs?: number,
 *   handleSignals?: boolean,
 *   nowFn?: () => number,
 * }} options
 * @returns {Promise<number>}
 */
export function runWatchLoop(options) {
  const intervalMs = Math.max(10, Math.round((options.intervalSec || 30) * 1000));
  const isTty = options.isTty ?? Boolean(process.stdout.isTTY);
  const write = options.write ?? ((chunk) => process.stdout.write(chunk));
  const maxTicks = typeof options.maxTicks === "number" && options.maxTicks > 0 ? options.maxTicks : Infinity;
  const tickMs = options.tickMs ?? (isTty && intervalMs >= 2_000 ? 1_000 : 0);
  const handleSignals = options.handleSignals !== false;
  const nowFn = options.nowFn ?? (() => Date.now());

  return new Promise((resolveLoop) => {
    let stopped = false;
    let ticks = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let refreshTimer = null;
    /** @type {ReturnType<typeof setInterval> | null} */
    let countdownTimer = null;
    /** @type {{ report: any, cached: boolean, ageMs: number, fetchedAtMs: number } | null} */
    let lastSnapshot = null;

    const clearTimers = () => {
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      if (countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    };

    const stop = (code = 0) => {
      if (stopped) return;
      stopped = true;
      clearTimers();
      if (handleSignals) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      resolveLoop(code);
    };

    const onSignal = () => {
      stop(0);
    };

    if (handleSignals) {
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    }

    const emitFrame = async (report, meta) => {
      const frame = await options.renderFrame(report, meta);
      if (stopped) return;
      if (isTty) {
        write("\u001b[2J\u001b[H");
      }
      write(frame.endsWith("\n") ? frame : `${frame}\n`);
    };

    const cycle = async () => {
      if (stopped) return;
      clearTimers();
      try {
        const result = await options.fetchCycle(ticks);
        if (stopped) return;
        lastSnapshot = {
          report: result.report,
          cached: result.cached,
          ageMs: result.ageMs,
          fetchedAtMs: nowFn(),
        };
        if (options.onCycle) {
          await options.onCycle(result);
        }
        if (stopped) return;
        await emitFrame(result.report, { cached: result.cached, ageMs: result.ageMs });
      } catch (error) {
        if (!stopped) {
          if (/** @type {{ code?: string }} */ (error)?.code === "EPIPE") {
            stop(0);
            return;
          }
          err(`watch refresh failed: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`);
        }
      }
      if (stopped) return;
      ticks += 1;
      if (ticks >= maxTicks) {
        stop(0);
        return;
      }
      if (tickMs > 0 && lastSnapshot) {
        countdownTimer = setInterval(() => {
          if (stopped || !lastSnapshot) return;
          const ticked = tickReportCountdowns(lastSnapshot.report, lastSnapshot.fetchedAtMs, nowFn());
          emitFrame(ticked, { cached: lastSnapshot.cached, ageMs: lastSnapshot.ageMs }).catch((error) => {
            if (stopped) return;
            if (/** @type {{ code?: string }} */ (error)?.code === "EPIPE") {
              stop(0);
              return;
            }
            err(`watch render failed: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`);
          });
        }, tickMs);
        countdownTimer.unref?.();
      }
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void cycle();
      }, intervalMs);
    };

    void cycle();
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const bare = args.positionals;
  const command = bare[0] ?? null;
  const refresh = !argv.includes("--no-refresh");

  if (args.help) {
    if (command === "ingest") {
      const { runIngestCommand } = await import("../src/cli/commands/ingest.js");
      return runIngestCommand(["--help"]);
    }
    if (command === "mcp") {
      process.stdout.write(buildMcpHelp());
      return 0;
    }
    process.stdout.write(buildHelp());
    return 0;
  }
  if (args.version) {
    out(`piquota ${readVersion()}`);
    return 0;
  }
  if (args.clearCache) {
    const result = clearCache({});
    out(result.removed ? `cache cleared: ${result.path}` : `no cache at ${result.path}`);
    return 0;
  }

  if (args.unknown.length > 0) {
    err(`unknown flag: ${args.unknown.join(" ")}\n`);
    process.stdout.write(buildHelp());
    return 2;
  }

  if (command === "mcp") {
    const { runMcpServer } = await import("../src/mcp/server.js");
    return await runMcpServer({
      version: readVersion(),
      ttlMs: args.ttlMs,
      timeoutMs: args.timeoutMs,
      noCache: args.noCache,
      noHistory: args.noHistory,
    });
  }

  if (command === "ingest") {
    const { runIngestCommand } = await import("../src/cli/commands/ingest.js");
    const ingestIdx = argv.indexOf("ingest");
    return runIngestCommand(
      ingestIdx >= 0 ? [...argv.slice(0, ingestIdx), ...argv.slice(ingestIdx + 1)] : bare.slice(1),
    );
  }

  if (command === "auth") {
    const { runAuthCommand } = await import("../src/cli/commands/auth.js");
    const sub = bare[1] ?? "status";
    return runAuthCommand(sub, argv);
  }

  if (command === "gentle-pi") {
    const { runGentlePiCommand } = await import("../src/cli/commands/gentle-pi.js");
    const sub = bare[1] ?? "status";
    return runGentlePiCommand(sub);
  }

  if (command === "omarchy") {
    const { inspectNativeRecords, preSkippedFamilies, runOmarchyCommand } = await import(
      "../src/cli/commands/omarchy.js"
    );
    const inspected = inspectNativeRecords(undefined, { env: process.env });
    const preSkip = preSkippedFamilies(process.env, undefined, { inspected, includeNative: args.all });
    const excludeFamilies = preSkip.size > 0 ? preSkip : undefined;
    const requiredFamilies = enabledFamilies({ env: process.env }).filter((family) => !preSkip.has(family));
    /** @type {import("../src/engine.js").PiQuotaReport | null} */
    let collectedReport = null;
    const load = async () => {
      const loadFresh = async () => {
        const { collectQuota } = await import("../src/engine.js");
        return collectQuota({
          excludeFamilies,
          timeoutMs: args.timeoutMs,
          refresh,
          force: args.force,
          checkIncidents: args.incidents,
        });
      };
      let fresh;
      let cached = false;
      if (args.noCache) {
        fresh = await loadFresh();
      } else {
        const result = await withCache(
          {
            ttlMs: args.ttlMs,
            force: args.force,
            merge: Boolean(excludeFamilies),
            excludeFamilies,
            requiredFamilies,
          },
          loadFresh,
        );
        fresh = result.report;
        cached = result.cached;
      }
      if (cached && isWarmHealthyReport(fresh)) {
        collectedReport = fresh;
        return fresh;
      }
      const { mergeLastGood } = await import("../src/sticky.js");
      collectedReport = mergeLastGood(fresh, {}).report;
      return collectedReport;
    };
    const exitCode = await runOmarchyCommand({ load, inspected, includeNative: args.all });
    if (args.notify && collectedReport) {
      try {
        const { notifyReport } = await import("../src/notify.js");
        await notifyReport(collectedReport);
      } catch {
        // Best-effort desktop notifications; never fail omarchy publishing.
      }
    }
    return exitCode;
  }

  const isRecommend = command === "recommend";
  const familyArgs =
    isRecommend || command === "quota" ? bare.slice(1) : bare.filter((value) => value !== "quota");
  const { families, unknown, explicit } = resolveFamilies(familyArgs);

  if (unknown.length > 0) {
    err(`unknown argument: ${unknown.join(" ")}\n`);
    process.stdout.write(buildHelp());
    return 2;
  }

  const selected = enabledFamilies({
    env: process.env,
    requested: families.length > 0 ? families : undefined,
    explicit,
  });

  if (args.explain && args.json) {
    const { explainData } = await import("../src/cli/explain.js");
    out(JSON.stringify(explainData(selected), null, 2));
    return 0;
  }

  const requestedFamilies = families.length > 0 ? selected : undefined;

  /**
   * Collect one report cycle (using cache + sticky merge according to CLI flags).
   *
   * @param {{ force?: boolean, ttlMs?: number }} [overrides]
   */
  const collectCycle = async (overrides = {}) => {
    const force = overrides.force ?? args.force;
    const ttlMs = overrides.ttlMs ?? args.ttlMs;
    const load = async () => {
      const { collectQuota } = await import("../src/engine.js");
      return collectQuota({
        families: requestedFamilies,
        explicit,
        timeoutMs: args.timeoutMs,
        refresh,
        force,
        checkIncidents: args.incidents,
      });
    };

    let report;
    let cached = false;
    let ageMs = 0;
    if (args.noCache) {
      report = await load();
    } else {
      const result = await withCache(
        {
          ttlMs,
          force,
          families: requestedFamilies,
          requiredFamilies: requestedFamilies ? undefined : selected,
        },
        load,
      );
      report = result.report;
      cached = result.cached;
      ageMs = result.ageMs;
    }

    /** @type {string[]} */
    let restored = [];
    if (!(cached && isWarmHealthyReport(report))) {
      const { mergeLastGood } = await import("../src/sticky.js");
      const merged = mergeLastGood(report, {});
      report = merged.report;
      restored = merged.restored;
    }

    if (!args.noHistory) {
      try {
        const { attachHistoryToReport } = await import("../src/history.js");
        report = attachHistoryToReport(report, { record: !cached });
      } catch {
        // Best-effort history enrichment; never fail CLI output if state dir is unwritable.
      }
    }
    return { report, cached, ageMs, restored };
  };

  if (isRecommend) {
    const { report, cached, ageMs } = await collectCycle();
    const { recommendProvider, renderRecommendation } = await import("../src/recommend.js");
    const rec = recommendProvider(sanitizeReportForExport(report));
    if (args.json) {
      out(
        JSON.stringify(
          {
            ...rec,
            generatedAt: report.generatedAt,
            cache: { used: cached, ageMs },
          },
          null,
          2,
        ),
      );
    } else {
      const { ansiPalette } = await import("../src/render/theme.js");
      const paint = ansiPalette(args.color === false ? { color: false } : {});
      out(renderRecommendation(rec, paint).join("\n"));
    }
    return rec.best ? 0 : 1;
  }

  /** @param {any} report */
  const runSideEffects = async (report) => {
    if (args.syncOmarchy) {
      try {
        const { runOmarchyCommand } = await import("../src/cli/commands/omarchy.js");
        await runOmarchyCommand({
          load: async () => report,
          quiet: true,
          prune: !requestedFamilies,
          includeNative: args.all,
        });
      } catch {
        // Best-effort background Omarchy sync; never fail the primary CLI output.
      }
    }
    if (args.notify) {
      try {
        const { notifyReport } = await import("../src/notify.js");
        await notifyReport(report);
      } catch {
        // Best-effort desktop notifications; never fail the primary CLI output.
      }
    }
  };

  /**
   * Format a report according to the active output mode.
   *
   * @param {any} report
   * @param {{ cached: boolean, ageMs: number }} meta
   * @returns {Promise<string>}
   */
  const renderOutput = async (report, meta) => {
    if (args.json) {
      const sanitized = sanitizeReportForExport(report);
      const { recommendProvider } = await import("../src/recommend.js");
      const recommended = recommendProvider(sanitized);
      return JSON.stringify(
        { ...sanitized, recommended, cache: { used: meta.cached, ageMs: meta.ageMs } },
        null,
        2,
      );
    }
    if (args.waybar) {
      const { renderWaybarJson } = await import("../src/render/waybar.js");
      return JSON.stringify(renderWaybarJson(report.providers, { generatedAt: report.generatedAt }));
    }
    const [{ ansiPalette }, { renderBoxWidget, renderCompact, renderPanel, renderStatusLine }] = await Promise.all([
      import("../src/render/theme.js"),
      import("../src/render/panel.js"),
    ]);
    const paint = ansiPalette(args.color === false ? { color: false } : {});

    if (args.status) {
      return renderStatusLine(report.providers, paint);
    }
    /** @type {string[]} */
    let lines;
    if (args.box) {
      lines = renderBoxWidget(report.providers, paint);
    } else if (args.compact) {
      lines = renderCompact(report.providers, paint);
    } else {
      lines = renderPanel(report.providers, paint, {
        generatedAt: report.generatedAt,
        warnings: report.warnings,
      });
    }
    if (args.explain) {
      const { explainLines } = await import("../src/cli/explain.js");
      lines = [...lines, ...explainLines(selected)];
    }
    return lines.join("\n");
  };

  if (args.watch) {
    const intervalSec = args.watchIntervalSec ?? 30;
    const watchTtlMs = Math.min(args.ttlMs, Math.max(500, Math.floor(intervalSec * 1000) - 500));
    return runWatchLoop({
      intervalSec,
      fetchCycle: (tickIndex) =>
        collectCycle({
          force: tickIndex === 0 ? args.force : false,
          ttlMs: tickIndex === 0 ? args.ttlMs : watchTtlMs,
        }),
      onCycle: async ({ report }) => {
        await runSideEffects(report);
      },
      renderFrame: (report, meta) => renderOutput(report, meta),
    });
  }

  const { report, cached, ageMs, restored } = await collectCycle();
  await runSideEffects(report);

  if (restored.length > 0 && !args.json && !args.waybar && !args.compact && !args.status) {
    process.stderr.write(`note: showing last known values for ${restored.join(", ")}\n`);
  }

  out(await renderOutput(report, { cached, ageMs }));
  if (args.waybar) return 0;
  return report.providers.some((provider) => provider.ok) ? 0 : 1;
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectInvocation()) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      err(`piquota failed: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`);
      process.exit(1);
    },
  );
}

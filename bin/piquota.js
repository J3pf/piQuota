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

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_TIMER_MS, parseArgs, validateArgs } from "../src/cli/args.js";
import { err, out } from "../src/cli/output.js";
import { readPackageVersion } from "../src/version.js";

function buildHelp() {
  const version = readPackageVersion();
  return `piquota ${version} — read-only quota from Pi's provider credentials

Usage:
  piquota [families...] [flags]
  piquota recommend [families...] [--json] [flags]
  piquota mcp [--no-cache] [--no-history] [--ttl <seconds>] [--timeout <ms>]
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
  const version = readPackageVersion();
  return `piquota mcp (${version}) — zero-dependency read-only stdio MCP server

Usage:
  piquota mcp [--no-cache] [--no-history] [--ttl <seconds>] [--timeout <ms>]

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
 * Return a shallow-cloned report whose window `resetsInSec` values reflect
 * `nowMs` (using `resetsAt` when available, or decrementing by `elapsedSec`).
 *
 * @param {any} report
 * @param {number} fetchedAtMs
 * @param {number} nowMs
 */
export function tickReportCountdowns(report, fetchedAtMs, nowMs, computePace) {
  if (!report || !Array.isArray(report.providers)) return report;
  const elapsedSec = Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
  /** @type {Map<object, any>} */
  const tickedMap = new Map();
  /** @type {Map<string, any[]>} */
  const tickedByFamily = new Map();
  const providers = report.providers.map((provider) => {
    if (!provider || !Array.isArray(provider.windows)) return provider;
    const next = {
      ...provider,
      windows: provider.windows.map((win) => {
        if (!win || typeof win !== "object") return win;
        if (typeof win.resetsAt === "string" && win.resetsAt) {
          const target = Date.parse(win.resetsAt);
          if (Number.isFinite(target)) {
            const updated = { ...win, resetsInSec: Math.max(0, Math.round((target - nowMs) / 1000)) };
            return { ...updated, pace: computePace(updated, nowMs) };
          }
        }
        if (typeof win.resetsInSec === "number" && Number.isFinite(win.resetsInSec)) {
          const updated = { ...win, resetsInSec: Math.max(0, win.resetsInSec - elapsedSec) };
          return { ...updated, pace: computePace(updated, nowMs) };
        }
        return win;
      }),
    };
    tickedMap.set(provider, next);
    const fam = typeof next.family === "string" ? next.family : "";
    let bucket = tickedByFamily.get(fam);
    if (!bucket) {
      bucket = [];
      tickedByFamily.set(fam, bucket);
    }
    bucket.push(next);
    return next;
  });

  const byFamily =
    report.byFamily && typeof report.byFamily === "object"
      ? Object.fromEntries(
          Object.entries(report.byFamily).map(([family, list]) => {
            if (!Array.isArray(list)) return [family, list];
            const bucket = tickedByFamily.get(family) ?? [];
            return [
              family,
              list.map((item, idx) => {
                if (!item || typeof item !== "object") return item;
                return tickedMap.get(item) ?? bucket[idx] ?? item;
              }),
            ];
          }),
        )
      : report.byFamily;

  return {
    ...report,
    providers,
    byFamily,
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
 *   clearScreen?: boolean,
 *   write?: (chunk: string) => void,
 *   stdout?: NodeJS.EventEmitter,
 *   maxTicks?: number,
 *   tickMs?: number,
 *   handleSignals?: boolean,
 *   nowFn?: () => number,
 * }} options
 * @returns {Promise<number>}
 */
export async function runWatchLoop(options) {
  const [{ computeWindowPace }, { redact }] = await Promise.all([
    import("../src/model.js"),
    import("../src/http.js"),
  ]);
  const intervalMs = Math.min(MAX_TIMER_MS, Math.max(10, Math.round((options.intervalSec || 30) * 1000)));
  const isTty = options.isTty ?? Boolean(process.stdout.isTTY);
  const clearScreen = options.clearScreen ?? isTty;
  const stdoutStream = options.stdout ?? process.stdout;
  const write = options.write ?? ((chunk) => process.stdout.write(chunk));
  const maxTicks = typeof options.maxTicks === "number" && options.maxTicks > 0 ? options.maxTicks : Infinity;
  const tickMs = options.tickMs ?? (isTty && intervalMs >= 2_000 ? 1_000 : 0);
  const handleSignals = options.handleSignals !== false;
  const nowFn = options.nowFn ?? (() => Date.now());

  return new Promise((resolveLoop) => {
    let stopped = false;
    let ticks = 0;
    let generation = 0;
    let rendering = false;
    /** @type {Promise<void> | null} */
    let activeRender = null;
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
      stdoutStream.off("error", onStdoutError);
      if (handleSignals) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      resolveLoop(code);
    };

    const onSignal = () => {
      stop(0);
    };

    /** @param {unknown} error */
    const onStdoutError = (error) => {
      if (/** @type {{ code?: string }} */ (error)?.code === "EPIPE") {
        stop(0);
        return;
      }
      if (stdoutStream.listenerCount("error") === 1) {
        throw error;
      }
    };

    stdoutStream.on("error", onStdoutError);
    if (handleSignals) {
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    }

    const emitFrame = async (report, meta, expectedGeneration) => {
      const frame = await options.renderFrame(report, meta);
      if (stopped || (expectedGeneration !== undefined && expectedGeneration !== generation)) return;
      if (clearScreen) {
        write("\u001b[2J\u001b[H");
      }
      write(frame.endsWith("\n") ? frame : `${frame}\n`);
    };

    const cycle = async () => {
      if (stopped) return;
      generation += 1;
      const cycleGen = generation;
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
        if (activeRender) {
          await activeRender;
          if (stopped) return;
        }
        await emitFrame(result.report, { cached: result.cached, ageMs: result.ageMs }, cycleGen);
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
          if (stopped || !lastSnapshot || rendering) return;
          rendering = true;
          const nowMs = nowFn();
          const ticked = tickReportCountdowns(lastSnapshot.report, lastSnapshot.fetchedAtMs, nowMs, computeWindowPace);
          const liveAgeMs = lastSnapshot.ageMs + Math.max(0, nowMs - lastSnapshot.fetchedAtMs);
          activeRender = emitFrame(ticked, { cached: lastSnapshot.cached, ageMs: liveAgeMs }, cycleGen)
            .catch((error) => {
              if (stopped) return;
              if (/** @type {{ code?: string }} */ (error)?.code === "EPIPE") {
                stop(0);
                return;
              }
              err(`watch render failed: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`);
            })
            .finally(() => {
              rendering = false;
              activeRender = null;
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
  const refresh = !args.noRefresh;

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
    out(`piquota ${readPackageVersion()}`);
    return 0;
  }
  if (args.clearCache) {
    const { clearCache } = await import("../src/cache.js");
    const result = clearCache({});
    out(result.removed ? `cache cleared: ${result.path}` : `no cache at ${result.path}`);
    return 0;
  }

  if (args.unknown.length > 0) {
    err(`unknown flag: ${args.unknown.join(" ")}\n`);
    process.stdout.write(buildHelp());
    return 2;
  }

  const validationError = validateArgs(args);
  if (validationError) {
    err(`${validationError}\n`);
    process.stdout.write(command === "mcp" ? buildMcpHelp() : buildHelp());
    return 2;
  }

  if (command === "mcp") {
    if (bare.length > 1) {
      err(`unexpected argument for mcp: ${bare.slice(1).join(" ")}\n`);
      process.stdout.write(buildMcpHelp());
      return 2;
    }
    const { runMcpServer } = await import("../src/mcp/server.js");
    return await runMcpServer({
      version: readPackageVersion(),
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
    if (bare.length > 1) {
      err(`unexpected argument for omarchy: ${bare.slice(1).join(" ")}\n`);
      process.stdout.write(buildHelp());
      return 2;
    }
    const [{ inspectNativeRecords, preSkippedFamilies, runOmarchyCommand }, { enabledFamilies }, { loadQuotaReport }] =
      await Promise.all([
        import("../src/cli/commands/omarchy.js"),
        import("../src/families.js"),
        import("../src/report.js"),
      ]);
    const inspected = inspectNativeRecords(undefined, { env: process.env });
    const preSkip = preSkippedFamilies(process.env, undefined, { inspected, includeNative: args.all });
    const excludeFamilies = preSkip.size > 0 ? preSkip : undefined;
    const requiredFamilies = enabledFamilies({ env: process.env }).filter((family) => !preSkip.has(family));
    /** @type {import("../src/engine.js").PiQuotaReport | null} */
    let collectedReport = null;
    const load = async () => {
      const { report } = await loadQuotaReport({
        excludeFamilies,
        requiredFamilies,
        merge: Boolean(excludeFamilies),
        noCache: args.noCache,
        force: args.force,
        ttlMs: args.ttlMs,
        timeoutMs: args.timeoutMs,
        checkIncidents: args.incidents,
        skipHistory: true,
        refresh,
      });
      collectedReport = report;
      return report;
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

  const { enabledFamilies, resolveFamilies } = await import("../src/families.js");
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

  const { loadQuotaReport } = await import("../src/report.js");
  const requestedFamilies = families.length > 0 ? selected : undefined;

  const skipCachedHistory = Boolean(
    !isRecommend && !args.json && !args.waybar && (args.status || args.compact || args.box),
  );

  /**
   * Collect one report cycle (using cache + warm-cache incident enrichment +
   * sticky merge + rolling history via the shared pipeline).
   *
   * @param {{ force?: boolean, ttlMs?: number }} [overrides]
   */
  const collectCycle = async (overrides = {}) => {
    const force = overrides.force ?? args.force;
    const ttlMs = overrides.ttlMs ?? args.ttlMs;
    return loadQuotaReport({
      families: requestedFamilies,
      requiredFamilies: requestedFamilies ? undefined : selected,
      noCache: args.noCache,
      force,
      ttlMs,
      timeoutMs: args.timeoutMs,
      checkIncidents: args.incidents,
      noHistory: args.noHistory,
      skipCachedHistory,
      explicit,
      refresh,
    });
  };

  if (isRecommend) {
    if (args.watch) {
      err("invalid flag combination: --watch is not supported with `piquota recommend`\n");
      process.stdout.write(buildHelp());
      return 2;
    }
    const { report, cached, ageMs } = await collectCycle();
    const [{ recommendProvider, renderRecommendation }, { sanitizeReportForExport }] = await Promise.all([
      import("../src/recommend.js"),
      import("../src/model.js"),
    ]);
    const rec = recommendProvider(
      sanitizeReportForExport(report),
      requestedFamilies ? { families: requestedFamilies } : undefined,
    );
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
   * @param {{ cached: boolean, ageMs: number, explain?: string[] | null }} meta
   * @returns {Promise<string>}
   */
  const renderOutput = async (report, meta) => {
    if (args.json) {
      const [{ sanitizeReportForExport }, { recommendProvider }] = await Promise.all([
        import("../src/model.js"),
        import("../src/recommend.js"),
      ]);
      const sanitized = sanitizeReportForExport(report);
      const recommended = recommendProvider(
        sanitized,
        requestedFamilies ? { families: requestedFamilies } : undefined,
      );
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
      const extra = meta.explain ?? (await import("../src/cli/explain.js")).explainLines(selected);
      lines = [...lines, ...extra];
    }
    return lines.join("\n");
  };

  if (args.watch) {
    const intervalSec = args.watchIntervalSec ?? 30;
    const watchTtlMs = Math.min(args.ttlMs, Math.max(500, Math.floor(intervalSec * 1000) - 500));
    const machineOutput = Boolean(args.json || args.waybar);
    /** @type {string[] | null} */
    let cycleExplainLines = null;
    return runWatchLoop({
      intervalSec,
      ...(machineOutput ? { tickMs: 0, clearScreen: false } : {}),
      fetchCycle: async (tickIndex) => {
        const result = await collectCycle({
          force: tickIndex === 0 ? args.force : false,
          ttlMs: tickIndex === 0 ? args.ttlMs : watchTtlMs,
        });
        if (args.explain && !machineOutput && !args.status) {
          const { explainLines } = await import("../src/cli/explain.js");
          cycleExplainLines = explainLines(selected);
        }
        return result;
      },
      onCycle: async ({ report }) => {
        await runSideEffects(report);
      },
      renderFrame: (report, meta) =>
        renderOutput(report, cycleExplainLines ? { ...meta, explain: cycleExplainLines } : meta),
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
  process.stdout.on("error", (error) => {
    if (/** @type {{ code?: string }} */ (error)?.code === "EPIPE") {
      process.exit(0);
    }
    throw error;
  });
  main().then(
    (code) => process.exit(code),
    async (error) => {
      if (/** @type {{ code?: string }} */ (error)?.code === "EPIPE") {
        process.exit(0);
      }
      const { redact } = await import("../src/http.js");
      err(`piquota failed: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`);
      process.exit(1);
    },
  );
}

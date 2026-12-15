#!/usr/bin/env node
/**
 * piquota — independent, read-only quota for the credentials Pi already owns.
 *
 *   piquota                      panel for Claude, Codex, Antigravity, OpenCode Go
 *   piquota --json               normalized report (used by rp-host / tools)
 *   piquota --compact | --status | --explain
 *   piquota auth opencode        open the OpenCode login and capture the session
 *   piquota auth status          show which credential sources are reachable
 *   piquota omarchy              publish pi-*.json records for Omarchy's Agents bar panel
 *   piquota gentle-pi <status|apply|revert>
 *                                the rail slot gentle-pi needs to paint the quota card
 */

import { readFileSync } from "node:fs";

import { clearCache, withCache } from "../src/cache.js";
import { parseArgs } from "../src/cli/args.js";
import { err, out } from "../src/cli/output.js";
import { enabledFamilies, resolveFamilies } from "../src/families.js";
import { redact } from "../src/http.js";
import { sanitizeReportForExport } from "../src/model.js";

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
  piquota auth <opencode|status> [flags]
  piquota gentle-pi <status|apply|revert>
  piquota omarchy

Quota:
  --json             Emit the normalized report as JSON (for rp-host and automations)
  --compact, -c      One line per provider
  --status           Single line with rings
  --box              Compact right-aligned 5-row box widget
  --sync-omarchy     Also publish Omarchy pi-*.json records in the same run
  --no-color         Disable ANSI colors
  --no-cache         Skip the local cache
  --force            Ignore a still-fresh cache entry
  --ttl <seconds>    Cache TTL (default 60)
  --timeout <ms>     Per-request timeout (default 15000)
  --no-refresh       Never refresh Antigravity's token in memory
  --explain          Show which stores/fields are read (names only)
  --clear-cache      Delete the local cache and exit
  --version          Print the version and exit

Auth (OpenCode Go session, the only credential Pi does not store):
  piquota auth opencode            open the login and capture the browser cookie
  piquota auth opencode --paste    read the cookie from stdin instead
  piquota auth opencode --no-browser
                                   print the URL without launching a browser
  piquota auth opencode --wait <s> how long to wait for the login (default 180)
  piquota auth status              report every credential source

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
    records hold plan names, percentages, window labels and reset times, never accounts.
  * \`gentle-pi\` is the one file this tool edits outside its own state: it appends
    piQuota's part to gentle-pi's rail allowlist so the card can be painted there.
    The edit is one array literal, it is reversible with \`piquota gentle-pi revert\`,
    and the previous revision is kept next to the file as a \`.pi-quota-backup\`.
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

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const bare = args.positionals;
  const command = bare[0] ?? null;
  const refresh = !argv.includes("--no-refresh");

  if (args.help) {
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
    const preSkip = preSkippedFamilies(process.env, undefined, inspected);
    const excludeFamilies = preSkip.size > 0 ? preSkip : undefined;
    const requiredFamilies = enabledFamilies({ env: process.env }).filter((family) => !preSkip.has(family));
    const load = async () => {
      const loadFresh = async () => {
        const { collectQuota } = await import("../src/engine.js");
        return collectQuota({ excludeFamilies, timeoutMs: args.timeoutMs, refresh, force: args.force });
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
        return fresh;
      }
      const { mergeLastGood } = await import("../src/sticky.js");
      return mergeLastGood(fresh, {}).report;
    };
    return runOmarchyCommand({ load, inspected });
  }

  const { families, unknown, explicit } = resolveFamilies(
    command === "quota" ? bare.slice(1) : bare.filter((value) => value !== "quota"),
  );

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
  const requestedFamilies = families.length > 0 ? selected : undefined;
  const load = async () => {
    const { collectQuota } = await import("../src/engine.js");
    return collectQuota({
      families: requestedFamilies,
      explicit,
      timeoutMs: args.timeoutMs,
      refresh,
      force: args.force,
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
        ttlMs: args.ttlMs,
        force: args.force,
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
  if (args.syncOmarchy) {
    try {
      const { runOmarchyCommand } = await import("../src/cli/commands/omarchy.js");
      await runOmarchyCommand({
        load: async () => report,
        quiet: true,
        prune: !requestedFamilies,
      });
    } catch {
      // Best-effort background Omarchy sync; never fail the primary CLI output.
    }
  }
  if (restored.length > 0 && !args.json && !args.compact && !args.status) {
    process.stderr.write(`note: showing last known values for ${restored.join(", ")}\n`);
  }

  if (args.json) {
    out(JSON.stringify({ ...sanitizeReportForExport(report), cache: { used: cached, ageMs } }, null, 2));
    return report.providers.some((provider) => provider.ok) ? 0 : 1;
  }

  const [{ ansiPalette }, { renderBoxWidget, renderCompact, renderPanel, renderStatusLine }] = await Promise.all([
    import("../src/render/theme.js"),
    import("../src/render/panel.js"),
  ]);
  const paint = ansiPalette(args.color === false ? { color: false } : {});

  if (args.status) {
    out(renderStatusLine(report.providers, paint));
    return report.providers.some((provider) => provider.ok) ? 0 : 1;
  }
  if (args.box) {
    for (const line of renderBoxWidget(report.providers, paint)) out(line);
  } else if (args.compact) {
    for (const line of renderCompact(report.providers, paint)) out(line);
  } else {
    for (const line of renderPanel(report.providers, paint, {
      generatedAt: report.generatedAt,
      warnings: report.warnings,
    })) {
      out(line);
    }
  }
  if (args.explain) {
    const { explainLines } = await import("../src/cli/explain.js");
    for (const line of explainLines(selected)) out(line);
  }

  return report.providers.some((provider) => provider.ok) ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    err(`piquota failed: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`);
    process.exit(1);
  },
);

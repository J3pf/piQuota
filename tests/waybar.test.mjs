import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { escapePango, renderWaybarJson } from "../src/render/waybar.js";

const CLI = fileURLToPath(new URL("../bin/piquota.js", import.meta.url));

test("escapePango escapes &, <, and > safely", () => {
  assert.equal(escapePango("a & b <c>"), "a &amp; b &lt;c&gt;");
  assert.equal(escapePango("<script>x & y</script>"), "&lt;script&gt;x &amp; y&lt;/script&gt;");
  assert.equal(escapePango(null), "");
});

test("renderWaybarJson handles empty and unconfigured provider lists", () => {
  const empty = renderWaybarJson([]);
  assert.equal(empty.text, "quota: none");
  assert.equal(empty.class, "ok");
  assert.equal(empty.percentage, 0);

  const unconfigured = renderWaybarJson([{ family: "claude", ok: false, notConfigured: true, windows: [] }]);
  assert.equal(unconfigured.text, "quota: none");
  assert.equal(unconfigured.class, "ok");
  assert.equal(unconfigured.percentage, 0);
});

test("renderWaybarJson computes text, percentage, severity class, pace ETA, stale age, and incidents", () => {
  const providers = [
    {
      family: "claude",
      label: "Claude (Pi)",
      plan: "pro",
      primaryWindowId: "5h",
      ok: true,
      provenance: "live-api",
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 78,
          remainingPercent: 22,
          resetsInSec: 7200,
          pace: { elapsedPercent: 40, deltaPercent: 38, status: "deficit", runsOutInSec: 3600, lastsUntilReset: false },
          note: null,
        },
      ],
    },
    {
      family: "codex",
      label: "Codex (Pi)",
      plan: "plus",
      primaryWindowId: "5h",
      ok: true,
      provenance: "live-api",
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 44,
          remainingPercent: 56,
          resetsInSec: 9000,
          pace: null,
          note: null,
        },
      ],
    },
  ];

  const warningPayload = renderWaybarJson(providers, { generatedAt: "2026-10-04T05:00:00.000Z" });
  assert.equal(warningPayload.text, "C 78% · X 44%");
  assert.equal(warningPayload.percentage, 78);
  assert.equal(warningPayload.class, "warning");
  assert.match(warningPayload.tooltip, /<b>Claude \(Pi\)<\/b> · pro/);
  assert.match(warningPayload.tooltip, /runs out in 1h 0m/);
  assert.match(warningPayload.tooltip, /reset in 2h 0m/);
  assert.match(warningPayload.tooltip, /Updated 2026-10-04T05:00:00.000Z/);

  // >= 90% triggers critical class.
  const criticalPayload = renderWaybarJson([
    {
      ...providers[0],
      windows: [{ ...providers[0].windows[0], usedPercent: 94, remainingPercent: 6 }],
    },
  ]);
  assert.equal(criticalPayload.text, "C 94%");
  assert.equal(criticalPayload.percentage, 94);
  assert.equal(criticalPayload.class, "critical");

  // All healthy sticky-cache triggers stale class and ~ marker.
  const stalePayload = renderWaybarJson([
    {
      ...providers[1],
      provenance: "sticky-cache",
      staleAgeSec: 180,
    },
  ]);
  assert.equal(stalePayload.text, "X 44%~");
  assert.equal(stalePayload.class, "stale");
  assert.match(stalePayload.tooltip, /stale 3m/);
});

test("renderWaybarJson marks auth failures critical (percentage 100), escapes Pango, and redacts secrets", () => {
  const authFailed = renderWaybarJson([
    {
      family: "claude",
      label: "Claude <Pro & Co>",
      plan: "max",
      ok: false,
      error: "HTTP 401 unauthorized for alice@example.com with sk-ant-oat01-SECRETTOKEN",
      windows: [],
    },
  ]);
  assert.equal(authFailed.text, "C !");
  assert.equal(authFailed.class, "critical");
  assert.equal(authFailed.percentage, 100);
  assert.match(authFailed.tooltip, /Claude &lt;Pro &amp; Co&gt;/);
  assert.equal(authFailed.tooltip.includes("alice@example.com"), false);
  assert.equal(authFailed.tooltip.includes("SECRETTOKEN"), false);

  const transientWithIncident = renderWaybarJson([
    {
      family: "claude",
      label: "Claude (Pi)",
      plan: null,
      ok: false,
      error: "HTTP 503 upstream",
      providerIncident: { indicator: "major", description: "API <outage> & elevated errors" },
      windows: [],
    },
  ]);
  assert.equal(transientWithIncident.text, "C ~");
  assert.equal(transientWithIncident.class, "warning");
  assert.equal(transientWithIncident.percentage, 0);
  assert.match(transientWithIncident.tooltip, /status \(major\): API &lt;outage&gt; &amp; elevated errors/);
});

test("JD3-I05: CLI --waybar exits 0 with valid JSON even when no provider is configured or ok", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-waybar-exit0-"));
  try {
    const res = spawnSync(process.execPath, [CLI, "codex", "--waybar", "--no-cache"], {
      encoding: "utf-8",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        PI_AUTH_PATH: join(home, ".pi", "agent", "auth.json"),
        PI_QUOTA_CODEX_AUTH_PATH: join(home, ".codex", "auth.json"),
      },
    });
    assert.equal(res.status, 0, `waybar must exit 0 so Waybar renders the payload; stderr: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(typeof payload.text, "string");
    assert.equal(typeof payload.tooltip, "string");
    assert.equal(typeof payload.class, "string");
    assert.equal(typeof payload.percentage, "number");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("renderWaybarJson includes window sparklines and provider resetCredits in Pango-escaped tooltip", () => {
  const payload = renderWaybarJson([
    {
      family: "codex",
      label: "Codex (Pi)",
      plan: "pro",
      primaryWindowId: "5h",
      ok: true,
      provenance: "live-api",
      resetCredits: { available: 2, nextExpiresAt: "2030-01-10T00:00:00.000Z", expirations: ["2030-01-10T00:00:00.000Z"] },
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 40,
          remainingPercent: 60,
          resetsInSec: 7200,
          sparkline: "▁▂▃▄",
          pace: null,
          note: null,
        },
      ],
    },
    {
      family: "claude",
      label: "Claude (Pi)",
      plan: "max",
      primaryWindowId: "5h",
      ok: true,
      provenance: "live-api",
      resetCredits: { available: 1, nextExpiresAt: null, expirations: [] },
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 10,
          remainingPercent: 90,
          resetsInSec: 3600,
          pace: null,
          note: null,
        },
      ],
    },
  ]);

  assert.match(payload.tooltip, /<b>Codex \(Pi\)<\/b> · pro · 2 reset credits/);
  assert.match(payload.tooltip, /5h window: .* 40% ▁▂▃▄ · reset in 2h 0m/);
  assert.match(payload.tooltip, /<b>Claude \(Pi\)<\/b> · max · 1 reset credit(?!s)/);
});

test("renderWaybarJson formats resetsInSec <= 0 as resetting now instead of reset in now", () => {
  const payload = renderWaybarJson([
    {
      family: "claude",
      label: "Claude (Pi)",
      plan: "pro",
      primaryWindowId: "5h",
      ok: true,
      provenance: "live-api",
      windows: [
        {
          id: "5h",
          label: "5h window",
          usedPercent: 100,
          remainingPercent: 0,
          resetsInSec: 0,
          pace: null,
          note: null,
        },
      ],
    },
  ]);

  assert.match(payload.tooltip, /5h window: .* 100% · resetting now/);
  assert.doesNotMatch(payload.tooltip, /reset in now/);
});

test("renderWaybarJson: L4-4 promotes critical non-auxiliary secondary/weekly window and ignores auxiliary sub-limits", () => {
  const blockedWeekly = renderWaybarJson([
    {
      family: "claude",
      label: "Claude (Pi)",
      plan: "pro",
      primaryWindowId: "5h",
      ok: true,
      provenance: "live-api",
      windows: [
        { id: "5h", label: "5h window", usedPercent: 10, remainingPercent: 90, resetsInSec: 3600 },
        { id: "weekly", label: "Weekly window", usedPercent: 100, remainingPercent: 0, resetsInSec: 86400 },
      ],
    },
  ]);
  assert.equal(blockedWeekly.class, "critical");
  assert.equal(blockedWeekly.percentage, 100);
  assert.equal(blockedWeekly.text, "C 100%");

  const warningWeekly = renderWaybarJson([
    {
      family: "claude",
      label: "Claude (Pi)",
      plan: "pro",
      primaryWindowId: "5h",
      ok: true,
      provenance: "live-api",
      windows: [
        { id: "5h", label: "5h window", usedPercent: 10, remainingPercent: 90, resetsInSec: 3600 },
        { id: "weekly", label: "Weekly window", usedPercent: 76, remainingPercent: 24, resetsInSec: 86400 },
      ],
    },
  ]);
  assert.equal(warningWeekly.class, "warning");
  assert.equal(warningWeekly.percentage, 76);
  assert.equal(warningWeekly.text, "C 10%");

  const auxExhaustedOnly = renderWaybarJson([
    {
      family: "claude",
      label: "Claude (Pi)",
      plan: "pro",
      primaryWindowId: "5h",
      ok: true,
      provenance: "live-api",
      windows: [
        { id: "5h", label: "5h window", usedPercent: 10, remainingPercent: 90, resetsInSec: 3600 },
        { id: "weekly-opus", label: "Opus weekly", usedPercent: 100, remainingPercent: 0, resetsInSec: 86400 },
      ],
    },
  ]);
  assert.equal(auxExhaustedOnly.class, "ok");
  assert.equal(auxExhaustedOnly.percentage, 10);
  assert.equal(auxExhaustedOnly.text, "C 10%");
});

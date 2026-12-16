import assert from "node:assert/strict";
import test from "node:test";

import { escapePango, renderWaybarJson } from "../src/render/waybar.js";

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

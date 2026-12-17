/**
 * Public Statuspage.io incident lookup tests: endpoints, parsing, zero-auth
 * headers, 5-minute atomic caching, URL deduplication, and graceful degradation.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  checkIncidentsForFamilies,
  checkProviderIncident,
  DEFAULT_INCIDENT_TTL_MS,
  DEFAULT_NEGATIVE_INCIDENT_TTL_MS,
  incidentEndpointFor,
  parseStatuspageBody,
  resolveIncidentsCachePath,
} from "../src/providers/incidents.js";
import { jsonResponse, routedFetch } from "./helpers.mjs";

const NOW = 1_800_000_000_000;

test("incidentEndpointFor maps supported families and returns null for others", () => {
  assert.equal(incidentEndpointFor("claude"), "https://status.anthropic.com/api/v2/status.json");
  assert.equal(incidentEndpointFor("codex"), "https://status.openai.com/api/v2/status.json");
  assert.equal(incidentEndpointFor("copilot"), "https://www.githubstatus.com/api/v2/status.json");
  assert.equal(incidentEndpointFor("github-actions"), "https://www.githubstatus.com/api/v2/status.json");
  assert.equal(incidentEndpointFor("antigravity"), null);
  assert.equal(incidentEndpointFor("opencode-go"), null);
  assert.equal(incidentEndpointFor("openrouter"), null);
});

test("parseStatuspageBody returns null for 'none' and redacted incident object for active outages", () => {
  assert.equal(
    parseStatuspageBody({ status: { indicator: "none", description: "All Systems Operational" } }),
    null,
  );
  assert.deepEqual(
    parseStatuspageBody({ status: { indicator: "major", description: "Elevated API errors" } }),
    { indicator: "major", description: "Elevated API errors" },
  );
  assert.deepEqual(
    parseStatuspageBody({ status: { indicator: "MINOR", description: "Contact ops@example.com" } }),
    { indicator: "minor", description: "Contact <email>" },
  );
  assert.equal(parseStatuspageBody({}), null);
  assert.equal(parseStatuspageBody(null), null);
});

test("checkIncidentsForFamilies sends zero auth headers, deduplicates GitHub URL, and caches for 5 minutes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-incidents-"));
  try {
    const { fetchFn, calls } = routedFetch([
      [
        "status.anthropic.com/api/v2/status.json",
        () => jsonResponse({ status: { indicator: "major", description: "Partial System Outage" } }),
      ],
      [
        "www.githubstatus.com/api/v2/status.json",
        () => jsonResponse({ status: { indicator: "minor", description: "Degraded Actions Performance" } }),
      ],
      [
        "status.openai.com/api/v2/status.json",
        () => jsonResponse({ status: { indicator: "none", description: "All Systems Operational" } }),
      ],
    ]);

    const first = await checkIncidentsForFamilies(["claude", "codex", "copilot", "github-actions", "antigravity"], {
      home: dir,
      now: NOW,
      fetchFn,
    });

    assert.deepEqual(first.claude, { indicator: "major", description: "Partial System Outage" });
    assert.equal(first.codex, null);
    assert.deepEqual(first.copilot, { indicator: "minor", description: "Degraded Actions Performance" });
    assert.deepEqual(first["github-actions"], { indicator: "minor", description: "Degraded Actions Performance" });
    assert.equal(first.antigravity, null);

    // Exactly 3 HTTP calls (copilot + github-actions deduped to 1 GitHub status call; antigravity unmapped).
    assert.equal(calls.length, 3);
    for (const call of calls) {
      const headers = call.init?.headers ?? {};
      const headerNames = Object.keys(headers).map((k) => k.toLowerCase());
      assert.equal(headerNames.includes("authorization"), false, "statuspage must never receive Authorization header");
      assert.equal(headerNames.includes("cookie"), false, "statuspage must never receive Cookie header");
    }

    // Cache file exists at <home>/.cache/pi-quota/incidents.json
    const cachePath = resolveIncidentsCachePath({ home: dir });
    const cachedDisk = JSON.parse(readFileSync(cachePath, "utf-8"));
    assert.equal(cachedDisk["https://status.anthropic.com/api/v2/status.json"].incident.indicator, "major");
    assert.equal(cachedDisk["https://status.openai.com/api/v2/status.json"].incident, null);

    // Repeat call within 5 min hits cache with zero new HTTP requests (including negative cache for codex!)
    const second = await checkIncidentsForFamilies(["claude", "codex", "copilot"], {
      home: dir,
      now: NOW + 60_000,
      fetchFn,
    });
    assert.equal(calls.length, 3, "cached incidents must not trigger repeat HTTP calls within 5m TTL");
    assert.deepEqual(second.claude, { indicator: "major", description: "Partial System Outage" });
    assert.equal(second.codex, null);
    assert.deepEqual(second.copilot, { indicator: "minor", description: "Degraded Actions Performance" });

    // After 5 min TTL expires, refreshes from network
    const third = await checkProviderIncident("claude", {
      home: dir,
      now: NOW + DEFAULT_INCIDENT_TTL_MS + 1_000,
      fetchFn,
    });
    assert.equal(calls.length, 4);
    assert.deepEqual(third, { indicator: "major", description: "Partial System Outage" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkProviderIncident degrades gracefully with 60s negative cache on failed probes and ignores corrupt cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-incidents-err-"));
  try {
    const cachePath = resolveIncidentsCachePath({ home: dir });
    let failCalls = 0;
    const failingFetch = /** @type {typeof fetch} */ (async () => {
      failCalls += 1;
      throw new Error("ECONNRESET");
    });

    const netErr = await checkProviderIncident("claude", { home: dir, now: NOW, fetchFn: failingFetch });
    assert.equal(netErr, null);
    assert.equal(failCalls, 1);

    // Within the 60s negative cache TTL, a repeat call short-circuits without hitting the network.
    let recoveryCalls = 0;
    const okFetch = /** @type {typeof fetch} */ (async () => {
      recoveryCalls += 1;
      return jsonResponse({ status: { indicator: "critical", description: "Major Outage" } });
    });
    const duringNegativeTtl = await checkProviderIncident("claude", {
      home: dir,
      now: NOW + 30_000,
      fetchFn: okFetch,
    });
    assert.equal(duringNegativeTtl, null);
    assert.equal(recoveryCalls, 0, "negative cache must suppress repeat probes for 60s");

    // After the 60s negative cache TTL expires, the next probe hits network and recovers.
    const recovered = await checkProviderIncident("claude", {
      home: dir,
      now: NOW + DEFAULT_NEGATIVE_INCIDENT_TTL_MS + 1_000,
      fetchFn: okFetch,
    });
    assert.equal(recoveryCalls, 1);
    assert.deepEqual(recovered, { indicator: "critical", description: "Major Outage" });

    // Corrupt cache file is ignored gracefully
    writeFileSync(cachePath, "{not-valid-json");
    const afterCorrupt = await checkProviderIncident("claude", {
      home: dir,
      now: NOW + DEFAULT_NEGATIVE_INCIDENT_TTL_MS + 2_000,
      fetchFn: okFetch,
    });
    assert.deepEqual(afterCorrupt, { indicator: "critical", description: "Major Outage" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L2-7 & P2-6: concurrent checkIncidentsForFamilies merges incidents.json without clobbering sibling entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-incidents-race-"));
  try {
    /** @type {() => void} */
    let releaseCodex = () => {};
    const codexGate = new Promise((resolve) => {
      releaseCodex = () => resolve(undefined);
    });
    let codexStarted = false;

    const fetchFn = /** @type {typeof fetch} */ (async (url) => {
      const target = String(url);
      if (target.includes("status.anthropic.com")) {
        // Wait briefly until codex has also read the initial empty incidents.json
        while (!codexStarted) {
          await new Promise((r) => setTimeout(r, 5));
        }
        return jsonResponse({ status: { indicator: "major", description: "Claude Outage" } });
      }
      if (target.includes("status.openai.com")) {
        codexStarted = true;
        await codexGate;
        return jsonResponse({ status: { indicator: "minor", description: "OpenAI Degraded" } });
      }
      throw new Error(`unexpected URL: ${target}`);
    });

    const claudePromise = checkIncidentsForFamilies(["claude"], { home: dir, now: NOW, fetchFn });
    const codexPromise = checkIncidentsForFamilies(["codex"], { home: dir, now: NOW + 10, fetchFn });

    const claudeResult = await claudePromise;
    assert.deepEqual(claudeResult.claude, { indicator: "major", description: "Claude Outage" });
    releaseCodex();
    const codexResult = await codexPromise;
    assert.deepEqual(codexResult.codex, { indicator: "minor", description: "OpenAI Degraded" });

    // Both entries must exist in incidents.json after concurrent writes.
    const cachePath = resolveIncidentsCachePath({ home: dir });
    const disk = JSON.parse(readFileSync(cachePath, "utf-8"));
    assert.equal(disk["https://status.anthropic.com/api/v2/status.json"]?.incident?.indicator, "major");
    assert.equal(disk["https://status.openai.com/api/v2/status.json"]?.incident?.indicator, "minor");

    // Subsequent cached read hits memoized cache with zero network calls.
    let repeatCalls = 0;
    const cached = await checkIncidentsForFamilies(["claude", "codex"], {
      home: dir,
      now: NOW + 1_000,
      fetchFn: async () => {
        repeatCalls += 1;
        return jsonResponse({});
      },
    });
    assert.equal(repeatCalls, 0);
    assert.equal(cached.claude?.indicator, "major");
    assert.equal(cached.codex?.indicator, "minor");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD5-I04: future-dated incidents.json entry after backward clock skew is overwritten cleanly on next probe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-incidents-skew-"));
  try {
    const cachePath = resolveIncidentsCachePath({ home: dir });
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        "https://status.anthropic.com/api/v2/status.json": {
          checkedAt: NOW + 3_600_000,
          incident: { indicator: "critical", description: "Future-skewed stale entry" },
        },
      }),
    );

    let calls = 0;
    const res1 = await checkIncidentsForFamilies(["claude"], {
      home: dir,
      now: NOW,
      fetchFn: async () => {
        calls += 1;
        return jsonResponse({ status: { indicator: "none", description: "All Systems Operational" } });
      },
    });
    assert.equal(calls, 1);
    assert.equal(res1.claude, null);

    // Next call must hit the freshly rewritten cache (no longer poisoned by the future timestamp).
    const res2 = await checkIncidentsForFamilies(["claude"], {
      home: dir,
      now: NOW + 1_000,
      fetchFn: async () => {
        calls += 1;
        return jsonResponse({});
      },
    });
    assert.equal(calls, 1, "repaired cache entry must prevent repeated network refetches");
    assert.equal(res2.claude, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

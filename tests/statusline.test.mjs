/**
 * Passive statusline ingestion tests: parsers, atomic state persistence,
 * TTL + pace recomputation, and `piquota ingest` CLI command.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runIngestCommand } from "../src/cli/commands/ingest.js";
import {
  DEFAULT_STATUSLINE_TTL_MS,
  MAX_STATUSLINE_BYTES,
  parseAgyStatusline,
  parseClaudeStatusline,
  readStatuslineSnapshot,
  resolveStatuslineDir,
  resolveStatuslinePath,
  resolveStatuslineTtlMs,
  writeStatuslineSnapshot,
} from "../src/statusline/ingest.js";

const NOW = 1_800_000_000_000;

test("resolveStatuslineDir honors statuslineDir > home > XDG_STATE_HOME > env.HOME", () => {
  assert.equal(
    resolveStatuslineDir({ statuslineDir: "/custom/sl", home: "/home/a", env: { XDG_STATE_HOME: "/xdg" } }),
    "/custom/sl",
  );
  assert.equal(
    resolveStatuslineDir({ home: "/home/a", env: { XDG_STATE_HOME: "/xdg", HOME: "/home/b" } }),
    join("/home/a", ".local", "state", "pi-quota", "statusline"),
  );
  assert.equal(
    resolveStatuslineDir({ env: { XDG_STATE_HOME: "/xdg", HOME: "/home/b" } }),
    join("/xdg", "pi-quota", "statusline"),
  );
  assert.equal(
    resolveStatuslineDir({ env: { HOME: "/home/b" } }),
    join("/home/b", ".local", "state", "pi-quota", "statusline"),
  );
});

test("parseClaudeStatusline parses Claude Code v2.1.80+ payload with Unix sec/ms/ISO resets and computes pace", () => {
  const fiveHourResetSec = Math.floor((NOW + 2 * 3600_000) / 1000); // 3h elapsed (60%)
  const sevenDayResetMs = NOW + 3.5 * 86_400_000; // 3.5d elapsed (50%)
  const opusResetIso = new Date(NOW + 5 * 86_400_000).toISOString();

  const parsed = parseClaudeStatusline(
    {
      model: { display_name: "Claude Opus 4.6" },
      subscription_type: "max_5x",
      rate_limits: {
        five_hour: { used_percentage: 80, resets_at: fiveHourResetSec },
        seven_day: { used_percentage: 40, resets_at: sevenDayResetMs },
        seven_day_opus: { used_percentage: 0, resets_at: opusResetIso },
        seven_day_sonnet: { used_percentage: 22.5, resets_at: opusResetIso },
      },
    },
    NOW,
  );

  assert.ok(parsed);
  assert.equal(parsed.family, "claude");
  assert.equal(parsed.label, "Claude (Claude Code statusline)");
  assert.equal(parsed.account, "Claude Code");
  assert.equal(parsed.sourceKind, "claude-code");
  assert.equal(parsed.provenance, "statusline");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.plan, "max_5x");
  assert.equal(parsed.note, "model Claude Opus 4.6");
  assert.equal(parsed.updatedAt, new Date(NOW).toISOString());
  assert.equal(parsed.primaryWindowId, "5h");
  assert.equal(parsed.windows.length, 4);

  const w5h = parsed.windows.find((w) => w.id === "5h");
  assert.ok(w5h);
  assert.equal(w5h.usedPercent, 80);
  assert.equal(w5h.remainingPercent, 20);
  assert.equal(w5h.windowSeconds, 5 * 3600);
  assert.equal(w5h.resetsInSec, 2 * 3600);
  assert.ok(w5h.pace);
  assert.equal(w5h.pace.elapsedPercent, 60);
  assert.equal(w5h.pace.status, "deficit");
  assert.equal(w5h.pace.lastsUntilReset, false);
  assert.ok(typeof w5h.pace.runsOutInSec === "number" && w5h.pace.runsOutInSec > 0);

  const wWeekly = parsed.windows.find((w) => w.id === "weekly");
  assert.ok(wWeekly);
  assert.equal(wWeekly.usedPercent, 40);
  assert.equal(wWeekly.windowSeconds, 7 * 86_400);
  assert.ok(wWeekly.pace);
  assert.equal(wWeekly.pace.status, "reserve");

  const wOpus = parsed.windows.find((w) => w.id === "weekly-opus");
  assert.ok(wOpus);
  assert.equal(wOpus.usedPercent, 0, "0% used must remain 0 and not null");
  assert.equal(wOpus.remainingPercent, 100);
});

test("parseClaudeStatusline returns null when rate_limits are absent or empty", () => {
  assert.equal(parseClaudeStatusline({ model: { display_name: "Sonnet" } }, NOW), null);
  assert.equal(parseClaudeStatusline({ rate_limits: {} }, NOW), null);
  assert.equal(parseClaudeStatusline("not json", NOW), null);
  assert.equal(parseClaudeStatusline(null, NOW), null);
});

test("parseAgyStatusline supports groups[], command.data.groups[], limits[], and rate_limits shapes", () => {
  // Shape 1: groups[].buckets[] via windowsFromQuotaGroups
  const fromGroups = parseAgyStatusline(
    {
      paidTier: "google_ai_pro",
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            {
              bucketId: "gemini-5h",
              displayName: "5h window",
              window: "5h",
              remainingFraction: 0.72,
              resetTime: new Date(NOW + 3 * 3600_000).toISOString(),
            },
          ],
        },
        {
          displayName: "Claude/GPT Models",
          buckets: [
            {
              bucketId: "claude-5h",
              displayName: "5h window",
              window: "5h",
              remaining_fraction: 0.4,
              reset_time: Math.floor((NOW + 2 * 3600_000) / 1000),
            },
          ],
        },
      ],
    },
    NOW,
  );
  assert.ok(fromGroups);
  assert.equal(fromGroups.family, "antigravity");
  assert.equal(fromGroups.label, "Antigravity (agy statusline)");
  assert.equal(fromGroups.account, "agy CLI");
  assert.equal(fromGroups.sourceKind, "agy-cli");
  assert.equal(fromGroups.provenance, "statusline");
  assert.equal(fromGroups.plan, "google_ai_pro");
  assert.equal(fromGroups.windows.length, 2);
  assert.equal(fromGroups.windows[0].id, "gemini-5h");
  assert.equal(fromGroups.windows[1].id, "claude-gpt-5h");
  assert.equal(fromGroups.primaryWindowId, "claude-gpt-5h");
  assert.ok(fromGroups.windows[1].pace);

  // Shape 2: command.data.groups[]
  const fromCommand = parseAgyStatusline(
    {
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly",
                  window: "weekly",
                  remaining_fraction: 0.9,
                  reset_time: new Date(NOW + 4 * 86_400_000).toISOString(),
                },
              ],
            },
          ],
        },
      },
    },
    NOW,
  );
  assert.ok(fromCommand);
  assert.equal(fromCommand.windows.length, 1);
  assert.equal(fromCommand.windows[0].id, "weekly");
  assert.equal(fromCommand.windows[0].remainingPercent, 90);

  // Shape 3: limits[]
  const fromLimits = parseAgyStatusline(
    {
      limits: [
        { id: "5h", label: "5h window", used_percentage: 35, resets_at: new Date(NOW + 2 * 3600_000).toISOString() },
        { id: "weekly", label: "Weekly window", remaining_fraction: 0.85, resets_at: new Date(NOW + 5 * 86_400_000).toISOString() },
      ],
    },
    NOW,
  );
  assert.ok(fromLimits);
  assert.equal(fromLimits.windows.length, 2);
  assert.equal(fromLimits.windows[0].usedPercent, 35);
  assert.equal(fromLimits.windows[1].remainingPercent, 85);

  // Shape 4: rate_limits
  const fromRateLimits = parseAgyStatusline(
    {
      rate_limits: {
        five_hour: { used_percentage: 50, resets_at: Math.floor((NOW + 9000_000) / 1000) },
      },
    },
    NOW,
  );
  assert.ok(fromRateLimits);
  assert.equal(fromRateLimits.windows.length, 1);
  assert.equal(fromRateLimits.windows[0].id, "5h");
  assert.equal(fromRateLimits.windows[0].usedPercent, 50);

  // Empty -> null
  assert.equal(parseAgyStatusline({ groups: [] }, NOW), null);
});

test("writeStatuslineSnapshot & readStatuslineSnapshot sanitize secrets, enforce TTL, and recompute resetsInSec & pace", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sl-"));
  try {
    const parsed = parseClaudeStatusline(
      {
        plan: "pro secret@example.com sk-ant-oat01-SUPERSECRETTOKEN1234",
        rate_limits: {
          five_hour: { used_percentage: 70, resets_at: new Date(NOW + 3 * 3600_000).toISOString() },
        },
      },
      NOW,
    );
    assert.ok(parsed);

    const written = writeStatuslineSnapshot("claude", parsed, { statuslineDir: dir, now: NOW });
    assert.equal(written.ok, true);
    const rawDisk = readFileSync(written.path, "utf-8");
    assert.equal(rawDisk.includes("secret@example.com"), false, "emails must be redacted on disk");
    assert.equal(rawDisk.includes("SUPERSECRETTOKEN1234"), false, "tokens must be redacted on disk");

    // 60 seconds later: still fresh (default TTL 180s), resetsInSec & pace recomputed!
    const later = NOW + 60_000;
    const fresh = readStatuslineSnapshot("claude", { statuslineDir: dir, now: later });
    assert.ok(fresh);
    assert.equal(fresh.provenance, "statusline");
    assert.equal(fresh.windows[0].resetsInSec, 3 * 3600 - 60);
    assert.ok(fresh.windows[0].pace);
    assert.ok(fresh.windows[0].pace.elapsedPercent > parsed.windows[0].pace.elapsedPercent);

    // Custom env TTL (30s) marks 60s-old snapshot as stale
    assert.equal(
      readStatuslineSnapshot("claude", {
        statuslineDir: dir,
        now: later,
        env: { PI_QUOTA_STATUSLINE_TTL_SEC: "30" },
      }),
      null,
    );
    assert.equal(resolveStatuslineTtlMs({ env: { PI_QUOTA_STATUSLINE_TTL_SEC: "not-a-number" } }), DEFAULT_STATUSLINE_TTL_MS);

    // Past default 180s TTL -> null
    assert.equal(readStatuslineSnapshot("claude", { statuslineDir: dir, now: NOW + 181_000 }), null);

    // Corrupt JSON -> null
    writeFileSync(resolveStatuslinePath("claude", { statuslineDir: dir }), "{corrupt");
    assert.equal(readStatuslineSnapshot("claude", { statuslineDir: dir, now: NOW + 1_000 }), null);

    // Missing file -> null
    assert.equal(readStatuslineSnapshot("antigravity", { statuslineDir: dir, now: NOW }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runIngestCommand handles claude-statusline, agy-statusline, --quiet, --help, malformed JSON, unknown target, and 256 KB cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-ingest-cli-"));
  try {
    // 1. --help
    const helpOut = [];
    const helpCode = await runIngestCommand(["--help"], { stdout: (line) => helpOut.push(line) });
    assert.equal(helpCode, 0);
    assert.match(helpOut.join("\n"), /claude-statusline/);
    assert.match(helpOut.join("\n"), /agy-statusline/);

    // 2. Valid claude-statusline snapshot
    const out1 = [];
    const err1 = [];
    const code1 = await runIngestCommand(["claude-statusline"], {
      input: JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 42, resets_at: Math.floor((NOW + 7200_000) / 1000) },
          seven_day: { used_percentage: 15, resets_at: Math.floor((NOW + 5 * 86_400_000) / 1000) },
        },
      }),
      statuslineDir: dir,
      now: NOW,
      stdout: (line) => out1.push(line),
      stderr: (line) => err1.push(line),
    });
    assert.equal(code1, 0);
    assert.equal(err1.length, 0);
    assert.match(out1.join("\n"), /wrote claude snapshot/);
    const snap1 = readStatuslineSnapshot("claude", { statuslineDir: dir, now: NOW + 5_000 });
    assert.ok(snap1);
    assert.equal(snap1.windows[0].usedPercent, 42);

    // 3. Valid agy-statusline via async iterable stdin stream
    async function* fakeStdin() {
      yield Buffer.from(
        JSON.stringify({
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.88, resetTime: new Date(NOW + 3600_000).toISOString() }],
            },
          ],
        }),
      );
    }
    const code2 = await runIngestCommand(["agy-statusline", "--quiet"], {
      stdin: fakeStdin(),
      statuslineDir: dir,
      now: NOW,
      stdout: () => assert.fail("quiet mode must not write stdout"),
      stderr: () => assert.fail("quiet mode must not write stderr"),
    });
    assert.equal(code2, 0);
    const snap2 = readStatuslineSnapshot("antigravity", { statuslineDir: dir, now: NOW + 5_000 });
    assert.ok(snap2);
    assert.equal(snap2.windows[0].remainingPercent, 88);

    // 4. First-turn Claude Code payload lacking rate_limits + --quiet -> exit 0 silently, no file written
    const emptyDir = join(dir, "empty-turn");
    const code3 = await runIngestCommand(["claude-statusline", "--quiet"], {
      input: JSON.stringify({ model: { display_name: "Claude Sonnet 4" } }),
      statuslineDir: emptyDir,
      now: NOW,
      stdout: () => assert.fail("quiet mode must not write stdout"),
      stderr: () => assert.fail("quiet mode must not write stderr"),
    });
    assert.equal(code3, 0);
    assert.equal(existsSync(resolveStatuslinePath("claude", { statuslineDir: emptyDir })), false);

    // 5. Unknown target -> exit 2
    const errUnknown = [];
    const codeUnknown = await runIngestCommand(["bogus-target"], {
      input: "{}",
      statuslineDir: dir,
      stderr: (line) => errUnknown.push(line),
    });
    assert.equal(codeUnknown, 2);
    assert.match(errUnknown.join("\n"), /unknown target/i);

    // 6. Malformed JSON without --quiet -> exit 2; with --quiet -> exit 0 silently
    const errBad = [];
    const codeBad = await runIngestCommand(["claude-statusline"], {
      input: "{not-json",
      statuslineDir: dir,
      stderr: (line) => errBad.push(line),
    });
    assert.equal(codeBad, 2);
    assert.match(errBad.join("\n"), /not valid JSON/i);

    const codeBadQuiet = await runIngestCommand(["claude-statusline", "--quiet"], {
      input: "{not-json",
      statuslineDir: dir,
      stdout: () => assert.fail("quiet mode must stay silent"),
      stderr: () => assert.fail("quiet mode must stay silent"),
    });
    assert.equal(codeBadQuiet, 0);

    // 7. Oversized stdin (> 256 KB) -> exit 2 without --quiet
    const errHuge = [];
    const codeHuge = await runIngestCommand(["claude-statusline"], {
      input: "x".repeat(MAX_STATUSLINE_BYTES + 128),
      statuslineDir: dir,
      stderr: (line) => errHuge.push(line),
    });
    assert.equal(codeHuge, 2);
    assert.match(errHuge.join("\n"), /exceeded/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JD3-I01: parseAgyStatusline and writeStatuslineSnapshot redact emails and tokens in untrusted labels, groups, and notes", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sl-redact-"));
  try {
    const secretToken = "sk-ant-oat01-AGYSECRET9999";
    const secretEmail = "leak.owner@corp.example";

    // Shape 1: groups[] with email/token in group displayName and bucket displayName/description
    const fromGroups = parseAgyStatusline(
      {
        plan: `pro ${secretEmail} ${secretToken}`,
        groups: [
          {
            displayName: `Custom ${secretEmail} ${secretToken}`,
            buckets: [
              {
                bucketId: "custom-5h",
                displayName: `Bucket ${secretEmail}`,
                description: `Token ${secretToken}`,
                window: "5h",
                remainingFraction: 0.6,
                resetTime: new Date(NOW + 3600_000).toISOString(),
              },
            ],
          },
        ],
      },
      NOW,
    );
    assert.ok(fromGroups);
    const groupsText = JSON.stringify(fromGroups);
    assert.equal(groupsText.includes(secretEmail), false, "groups[] must redact emails in labels/notes");
    assert.equal(groupsText.includes("AGYSECRET9999"), false, "groups[] must redact tokens in labels/notes");

    // Shape 2: limits[] with email/token in label and note
    const fromLimits = parseAgyStatusline(
      {
        limits: [
          {
            id: `limit-${secretEmail}`,
            label: `Quota for ${secretEmail} ${secretToken}`,
            used_percentage: 40,
            resets_at: new Date(NOW + 3600_000).toISOString(),
            note: `owner ${secretEmail} bearer Bearer ${secretToken}`,
          },
        ],
      },
      NOW,
    );
    assert.ok(fromLimits);
    const limitsText = JSON.stringify(fromLimits);
    assert.equal(limitsText.includes(secretEmail), false, "limits[] must redact emails in id/label/note");
    assert.equal(limitsText.includes("AGYSECRET9999"), false, "limits[] must redact tokens in label/note");

    // Shape 3: rate_limits with email/token in custom key, label, and description
    const fromRateLimits = parseAgyStatusline(
      {
        rate_limits: {
          [`custom_${secretEmail}`]: {
            label: `Pool ${secretEmail} ${secretToken}`,
            used_percentage: 55,
            description: `detail ${secretEmail}`,
          },
        },
      },
      NOW,
    );
    assert.ok(fromRateLimits);
    const rateLimitsText = JSON.stringify(fromRateLimits);
    assert.equal(rateLimitsText.includes(secretEmail), false, "rate_limits must redact emails");
    assert.equal(rateLimitsText.includes("AGYSECRET9999"), false, "rate_limits must redact tokens");

    // On-disk persistence must also remain 100% free of leaked emails/tokens (even if passed an unsanitized object).
    const unsanitized = {
      ...fromLimits,
      plan: `max ${secretEmail}`,
      spend: { amount: 5, cap: 50, currency: `USD ${secretEmail} ${secretToken}` },
      extraUsage: { used: 5, limit: 50, currency: `EUR ${secretEmail}`, utilization: 10 },
      windows: [{ ...fromLimits.windows[0], label: `Window ${secretEmail} ${secretToken}` }],
    };
    const written = writeStatuslineSnapshot("antigravity", unsanitized, { statuslineDir: dir, now: NOW });
    assert.equal(written.ok, true);
    const rawDisk = readFileSync(written.path, "utf-8");
    assert.equal(rawDisk.includes(secretEmail), false, "persisted snapshot must redact emails in label/plan/currency");
    assert.equal(rawDisk.includes("AGYSECRET9999"), false, "persisted snapshot must redact tokens in label/plan/currency");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L3-1: readStatuslineSnapshot invalidates snapshots after a window reset boundary and rejects future-dated snapshots", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-sl-l31-"));
  try {
    // Capture a snapshot 30s before the 5h window resets (at 95% used).
    const resetAtMs = NOW + 30_000;
    const parsed = parseClaudeStatusline(
      {
        rate_limits: {
          five_hour: { used_percentage: 95, resets_at: new Date(resetAtMs).toISOString() },
          seven_day: { used_percentage: 40, resets_at: new Date(NOW + 5 * 86_400_000).toISOString() },
        },
      },
      NOW,
    );
    assert.ok(parsed);
    assert.equal(writeStatuslineSnapshot("claude", parsed, { statuslineDir: dir, now: NOW }).ok, true);

    // 10s after capture (before reset): still valid.
    const beforeReset = readStatuslineSnapshot("claude", { statuslineDir: dir, now: NOW + 10_000 });
    assert.ok(beforeReset);
    assert.equal(beforeReset.windows[0].usedPercent, 95);
    assert.equal(beforeReset.windows[0].resetsInSec, 20);

    // Exactly at reset boundary (savedAt < parsedMs && parsedMs <= now): invalidated!
    assert.equal(readStatuslineSnapshot("claude", { statuslineDir: dir, now: resetAtMs }), null);

    // 45s after capture (within 180s TTL, but after the 30s reset): invalidated!
    assert.equal(readStatuslineSnapshot("claude", { statuslineDir: dir, now: NOW + 45_000 }), null);

    // Future-dated snapshot (> 60s ahead of now) is rejected.
    assert.equal(readStatuslineSnapshot("claude", { statuslineDir: dir, now: NOW - 61_000 }), null);
    // Small clock skew (<= 60s) is tolerated.
    assert.ok(readStatuslineSnapshot("claude", { statuslineDir: dir, now: NOW - 30_000 }));

    // A window whose resetsAt was ALREADY <= savedAt when captured is NOT falsely invalidated.
    const alreadyPastReset = parseClaudeStatusline(
      {
        rate_limits: {
          five_hour: { used_percentage: 0, resets_at: new Date(NOW - 5_000).toISOString() },
        },
      },
      NOW,
    );
    assert.ok(alreadyPastReset);
    assert.equal(writeStatuslineSnapshot("claude", alreadyPastReset, { statuslineDir: dir, now: NOW }).ok, true);
    const stillValid = readStatuslineSnapshot("claude", { statuslineDir: dir, now: NOW + 10_000 });
    assert.ok(stillValid);
    assert.equal(stillValid.windows[0].usedPercent, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

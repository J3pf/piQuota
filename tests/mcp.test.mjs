import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  createMcpHandler,
  createMcpServer,
  MAX_MCP_LINE_BYTES,
  MCP_PROTOCOL_VERSION,
  runMcpServer,
} from "../src/mcp/server.js";
import { parseClaudeStatusline, writeStatuslineSnapshot } from "../src/statusline/ingest.js";

function makeSampleReport() {
  const providers = [
      {
        family: "claude",
        label: "Claude (Claude Code CLI)",
        account: "alice@example.com",
        plan: "max",
        ok: true,
        notConfigured: false,
        error: null,
        provenance: "live-api",
        source: "~/.claude/.credentials.json",
        sourceKind: "claude-code",
        primaryWindowId: "5h",
        updatedAt: "2026-12-16T21:00:00.000Z",
        expiresInMin: 45,
        windows: [
          {
            id: "5h",
            label: "5h window",
            usedPercent: 30,
            remainingPercent: 70,
            resetsAt: "2026-12-16T23:00:00.000Z",
            resetsInSec: 7200,
            windowSeconds: 5 * 3600,
            note: "owner bob@secret.org",
            pace: {
              elapsedPercent: 30,
              deltaPercent: 0,
              status: "on-pace",
              runsOutInSec: null,
              lastsUntilReset: true,
            },
          },
        ],
      },
      {
        family: "antigravity",
        label: "Antigravity (agy CLI)",
        account: "agy CLI",
        plan: "pro",
        ok: true,
        notConfigured: false,
        error: null,
        provenance: "cli-usage",
        source: "agy CLI",
        sourceKind: "agy-cli",
        primaryWindowId: "5h",
        updatedAt: "2026-12-16T21:00:00.000Z",
        expiresInMin: null,
        windows: [
          {
            id: "5h",
            label: "5h window",
            usedPercent: 6,
            remainingPercent: 94,
            resetsAt: "2026-12-16T23:30:00.000Z",
            resetsInSec: 9000,
            windowSeconds: 5 * 3600,
            note: null,
            pace: {
              elapsedPercent: 10,
              deltaPercent: -4,
              status: "on-pace",
              runsOutInSec: null,
              lastsUntilReset: true,
            },
          },
        ],
      },
    ];
  return {
    engine: "pi-quota",
    schemaVersion: 1,
    readOnly: true,
    generatedAt: "2026-12-16T21:00:00.000Z",
    sources: ["/home/tester/.pi/agent/auth.json"],
    warnings: ["claude: token for alice@example.com failed with Bearer sk-ant-api03-verysecret99999"],
    providers,
    byFamily: {
      claude: [providers[0]],
      antigravity: [providers[1]],
    },
  };
}

/**
 * Run an end-to-end stdio session over in-memory `PassThrough` streams.
 *
 * @param {string[]} lines
 * @param {Parameters<typeof runMcpServer>[0]} [serverOptions]
 */
async function runStdioSession(lines, serverOptions = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const err = new PassThrough();

  let outRaw = "";
  let errRaw = "";
  output.on("data", (chunk) => {
    outRaw += chunk.toString("utf-8");
  });
  err.on("data", (chunk) => {
    errRaw += chunk.toString("utf-8");
  });

  const serverPromise = runMcpServer({
    input,
    output,
    err,
    handleSignals: false,
    version: "0.17.0-test",
    nowFn: () => Date.parse("2026-12-16T21:10:00.000Z"),
    ...serverOptions,
  });

  for (const line of lines) {
    input.write(line);
  }
  input.end();

  const exitCode = await serverPromise;
  const rawLines = outRaw.split("\n").filter((line) => line.length > 0);
  const frames = rawLines.map((line) => JSON.parse(line));
  return { exitCode, frames, outRaw, errRaw };
}

test("mcp: handles initialize, silent notifications/initialized, ping, tools/list, all 4 tools/call, resources/list, resources/read, and EOF shutdown", async () => {
  const quotaCalls = [];
  const explainCalls = [];
  const incidentCalls = [];

  const sampleReport = makeSampleReport();
  sampleReport.byFamily = {
    claude: [sampleReport.providers[0]],
    antigravity: [sampleReport.providers[1]],
  };

  const requests = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n",
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n",
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_quota", arguments: { families: ["claude", "agy"], force: true, checkIncidents: true } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "recommend_provider", arguments: { checkIncidents: false } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "explain_diagnostics", arguments: { families: ["claude"] } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "check_incidents", arguments: { families: ["claude", "codex"] } },
    }) + "\n",
    JSON.stringify({ jsonrpc: "2.0", id: 8, method: "resources/list" }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "resources/read",
      params: { uri: "piquota://quota/current" },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 10,
      method: "resources/read",
      params: { uri: "piquota://diagnostics" },
    }) + "\n",
  ];

  const { exitCode, frames, outRaw, errRaw } = await runStdioSession(requests, {
    loadQuota: async (args) => {
      quotaCalls.push(args);
      return sampleReport;
    },
    explain: async (families) => {
      explainCalls.push(families);
      return {
        stores: [{ path: "~/.pi/agent/auth.json", exists: true, isFile: true, sizeBytes: 512 }],
        credentials: { claude: 1, codex: 0 },
        families,
        warnings: ["checked account admin@corp.example with ghp_secret1234567890"],
      };
    },
    checkIncidents: async (families) => {
      incidentCalls.push(families);
      return {
        claude: { indicator: "minor", description: "Elevated latency for ops@anthropic.example" },
        codex: null,
      };
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(errRaw, "");

  // Exactly 10 responses (notification MUST produce zero response frames)
  assert.equal(frames.length, 10);
  assert.deepEqual(
    frames.map((f) => f.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );

  // 1. initialize
  assert.equal(frames[0].result.protocolVersion, MCP_PROTOCOL_VERSION);
  assert.equal(MCP_PROTOCOL_VERSION, "2024-11-05");
  assert.deepEqual(frames[0].result.capabilities, { tools: {}, resources: {} });
  assert.deepEqual(frames[0].result.serverInfo, { name: "piquota", version: "0.17.0-test" });

  // 2. ping
  assert.deepEqual(frames[1].result, {});

  // 3. tools/list
  const toolNames = frames[2].result.tools.map((t) => t.name);
  assert.deepEqual(toolNames, [
    "get_quota",
    "recommend_provider",
    "explain_diagnostics",
    "check_incidents",
  ]);
  const getQuotaSchema = frames[2].result.tools[0].inputSchema;
  assert.equal(getQuotaSchema.type, "object");
  assert.deepEqual(Object.keys(getQuotaSchema.properties).sort(), ["checkIncidents", "families", "force"]);

  // 4. tools/call -> get_quota
  assert.equal(frames[3].result.isError, false);
  assert.deepEqual(quotaCalls[0], {
    families: ["claude", "antigravity"],
    force: true,
    checkIncidents: true,
  });
  const quotaPayload = JSON.parse(frames[3].result.content[0].text);
  assert.deepEqual(frames[3].result.structuredContent, quotaPayload);
  assert.equal(quotaPayload.providers[0].account, "<email>");
  assert.equal(quotaPayload.providers[0].windows[0].note, "owner <email>");
  assert.equal(quotaPayload.byFamily.claude[0].family, "claude");
  assert.equal(quotaPayload.byFamily.claude[0].account, "<email>");
  assert.equal(quotaPayload.byFamily.antigravity[0].family, "antigravity");

  // 5. tools/call -> recommend_provider
  assert.equal(frames[4].result.isError, false);
  const recPayload = frames[4].result.structuredContent;
  assert.equal(recPayload.best.family, "antigravity");
  assert.equal(recPayload.best.score, 94);
  assert.equal(recPayload.ranked.length, 2);
  assert.deepEqual(recPayload.ranked[0], recPayload.best);
  assert.equal(recPayload.ranked[1].family, "claude");
  assert.equal(recPayload.summary, "Use Antigravity (agy CLI) — 94% left, on pace");

  // 6. tools/call -> explain_diagnostics
  assert.equal(frames[5].result.isError, false);
  assert.deepEqual(explainCalls[0], ["claude"]);
  const diagPayload = frames[5].result.structuredContent;
  assert.equal(diagPayload.credentials.claude, 1);
  assert.match(diagPayload.warnings[0], /<email>/);
  assert.match(diagPayload.warnings[0], /ghp_<redacted>/);

  // 7. tools/call -> check_incidents
  assert.equal(frames[6].result.isError, false);
  assert.deepEqual(incidentCalls[0], ["claude", "codex"]);
  const incPayload = frames[6].result.structuredContent;
  assert.equal(incPayload.checkedAt, "2026-12-16T21:10:00.000Z");
  assert.equal(incPayload.incidents.claude.indicator, "minor");
  assert.equal(incPayload.incidents.claude.description, "Elevated latency for <email>");
  assert.equal(incPayload.incidents.codex, null);

  // 8. resources/list
  assert.deepEqual(
    frames[7].result.resources.map((r) => ({ uri: r.uri, mimeType: r.mimeType })),
    [
      { uri: "piquota://quota/current", mimeType: "application/json" },
      { uri: "piquota://diagnostics", mimeType: "application/json" },
    ],
  );

  // 9. resources/read -> piquota://quota/current
  assert.equal(frames[8].result.contents.length, 1);
  assert.equal(frames[8].result.contents[0].uri, "piquota://quota/current");
  assert.equal(frames[8].result.contents[0].mimeType, "application/json");
  const quotaResource = JSON.parse(frames[8].result.contents[0].text);
  assert.equal(quotaResource.providers[0].account, "<email>");

  // 10. resources/read -> piquota://diagnostics
  assert.equal(frames[9].result.contents.length, 1);
  assert.equal(frames[9].result.contents[0].uri, "piquota://diagnostics");
  assert.equal(frames[9].result.contents[0].mimeType, "application/json");
  const diagResource = JSON.parse(frames[9].result.contents[0].text);
  assert.ok(diagResource.stores.length === 1);

  // Strict zero-secret / zero-email redaction verification across the ENTIRE stdout wire output
  assert.ok(!outRaw.includes("alice@example.com"));
  assert.ok(!outRaw.includes("bob@secret.org"));
  assert.ok(!outRaw.includes("admin@corp.example"));
  assert.ok(!outRaw.includes("ops@anthropic.example"));
  assert.ok(!outRaw.includes("verysecret99999"));
  assert.ok(!outRaw.includes("ghp_secret1234567890"));
});

test("mcp: returns exact JSON-RPC error codes for invalid JSON, invalid request, unknown method, invalid params/tool/URI, and survives runtime tool errors", async () => {
  const requests = [
    "{not valid json\n",
    JSON.stringify([1, 2, 3]) + "\n",
    JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }) + "\n",
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "unknown/method" }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "delete_everything", arguments: {} },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_quota", arguments: { families: "claude" } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_quota", arguments: { families: ["not-a-real-family"] } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "get_quota", arguments: { force: "yes" } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "resources/read",
      params: { uri: "piquota://secret/tokens" },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "get_quota", arguments: {} },
    }) + "\n",
    JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) + "\n",
  ];

  const { exitCode, frames, outRaw, errRaw } = await runStdioSession(requests, {
    loadQuota: async () => {
      throw new Error("upstream failed for leaked@user.com Bearer ya29.supersecrettoken12345");
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(frames.length, 11);

  // Parse error (-32700)
  assert.equal(frames[0].id, null);
  assert.equal(frames[0].error.code, -32700);

  // Invalid Request (-32600) for array and bad jsonrpc version
  assert.equal(frames[1].id, null);
  assert.equal(frames[1].error.code, -32600);
  assert.equal(frames[2].id, 1);
  assert.equal(frames[2].error.code, -32600);

  // Method not found (-32601)
  assert.equal(frames[3].id, 2);
  assert.equal(frames[3].error.code, -32601);

  // Invalid params (-32602): unknown tool, non-array families, unknown family, non-boolean force, unknown URI
  for (const idx of [4, 5, 6, 7, 8]) {
    assert.equal(frames[idx].error.code, -32602);
  }

  // Runtime tool failure becomes MCP tool isError: true without crashing the server
  assert.equal(frames[9].id, 8);
  assert.equal(frames[9].result.isError, true);
  assert.match(frames[9].result.structuredContent.error, /<email>/);
  assert.match(frames[9].result.structuredContent.error, /Bearer <redacted>/);
  assert.ok(!outRaw.includes("leaked@user.com"));
  assert.ok(!outRaw.includes("supersecrettoken12345"));

  // Diagnostics went strictly to stderr (and were also redacted)
  assert.match(errRaw, /piquota mcp tool "get_quota" failed/);
  assert.ok(!errRaw.includes("leaked@user.com"));
  assert.ok(!errRaw.includes("supersecrettoken12345"));

  // Server stayed alive and served the next request
  assert.equal(frames[10].id, 9);
  assert.deepEqual(frames[10].result, {});
});

test("mcp: enforces the 256 KB max line buffer guard, emits -32700, discards safely, and continues serving", async () => {
  assert.equal(MAX_MCP_LINE_BYTES, 256 * 1024);

  // Build a >256 KB payload split across multiple chunks with no newline until the end
  const chunkA = "x".repeat(100 * 1024);
  const chunkB = "y".repeat(100 * 1024);
  const chunkC = "z".repeat(100 * 1024);
  const validAfterOversized = JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping" }) + "\n";

  const { exitCode, frames } = await runStdioSession([
    `{"jsonrpc":"2.0","id":1,"method":"ping","padding":"${chunkA}`,
    chunkB,
    `${chunkC}"}\n${validAfterOversized}`,
  ]);

  assert.equal(exitCode, 0);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].id, null);
  assert.equal(frames[0].error.code, -32700);
  assert.match(frames[0].error.message, /262144 byte limit/);

  assert.equal(frames[1].id, 42);
  assert.deepEqual(frames[1].result, {});
});

test("mcp: handles CRLF framing, final line without trailing newline, default package version, default check_incidents families, and resource read failures", async () => {
  let checkedFamilies = null;
  const { exitCode, frames, errRaw } = await runStdioSession(
    [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\r\n",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "check_incidents", arguments: {} } }) + "\r\n",
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "piquota://quota/current" } }) + "\r\n",
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
    ],
    {
      version: undefined,
      loadQuota: async () => {
        throw new Error("disk error for owner@example.com");
      },
      checkIncidents: async (families) => {
        checkedFamilies = families;
        return Object.fromEntries(families.map((fam) => [fam, null]));
      },
    },
  );

  assert.equal(exitCode, 0);
  assert.equal(frames.length, 4);
  assert.match(frames[0].result.serverInfo.version, /^\d+\.\d+\.\d+/);
  assert.deepEqual(checkedFamilies, ["claude", "codex", "copilot", "github-actions"]);
  assert.equal(frames[1].result.isError, false);
  assert.equal(frames[2].error.code, -32603);
  assert.ok(!frames[2].error.message.includes("owner@example.com"));
  assert.match(errRaw, /piquota mcp method "resources\/read" failed/);
  assert.equal(frames[3].id, 4);
  assert.deepEqual(frames[3].result, {});
});

test("mcp: supports createMcpHandler directly and createMcpServer wrapper", async () => {
  const handler = createMcpHandler({ version: "0.17.0-direct" });
  const initRes = await handler({ jsonrpc: "2.0", id: "abc", method: "initialize" });
  assert.equal(initRes?.id, "abc");
  assert.equal(initRes?.result.serverInfo.version, "0.17.0-direct");

  const notifRes = await handler.handleMessage({ jsonrpc: "2.0", method: "notifications/cancelled" });
  assert.equal(notifRes, null);

  const server = createMcpServer({ version: "0.17.0-srv" });
  assert.equal(server.protocolVersion, MCP_PROTOCOL_VERSION);
  const pingRes = await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }));
  assert.deepEqual(pingRes, { jsonrpc: "2.0", id: 7, result: {} });
});

test("mcp: applies input pause/resume backpressure when queued frames reach maxPendingFrames", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const outChunks = [];
  output.on("data", (chunk) => outChunks.push(chunk));

  let pauseCalls = 0;
  let resumeCalls = 0;
  const origPause = input.pause.bind(input);
  const origResume = input.resume.bind(input);
  input.pause = () => {
    pauseCalls += 1;
    return origPause();
  };
  input.resume = () => {
    resumeCalls += 1;
    return origResume();
  };

  const serverPromise = runMcpServer({
    input,
    output,
    stderr,
    handleSignals: false,
    maxPendingFrames: 2,
    handler: {
      handleLine: async (line) => {
        const msg = JSON.parse(line);
        await new Promise((r) => setTimeout(r, 15));
        return { jsonrpc: "2.0", id: msg.id, result: { ok: true } };
      },
    },
  });

  // Burst 4 frames in one chunk so queue depth hits maxPendingFrames (2) before drain completes.
  const burst = [1, 2, 3, 4]
    .map((id) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n")
    .join("");
  input.write(burst);
  input.end();

  const exitCode = await serverPromise;
  assert.equal(exitCode, 0);
  assert.ok(pauseCalls >= 1, `expected input.pause() under burst load, got ${pauseCalls}`);
  assert.ok(resumeCalls >= 1, `expected input.resume() after drain, got ${resumeCalls}`);

  const frames = Buffer.concat(outChunks)
    .toString("utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    frames.map((f) => f.id),
    [1, 2, 3, 4],
  );
});

test("mcp: JD4-001 waits for output backpressure and pending writes to flush before resolving on EOF", async () => {
  const input = new PassThrough();
  const err = new PassThrough();
  /** @type {Buffer[]} */
  const flushedChunks = [];
  let completedWrites = 0;
  let drainEvents = 0;

  const slowOutput = new Writable({
    highWaterMark: 32,
    write(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      setTimeout(() => {
        flushedChunks.push(buf);
        completedWrites += 1;
        callback();
      }, 15);
    },
  });
  slowOutput.on("drain", () => {
    drainEvents += 1;
  });

  const largePadding = "A".repeat(4096);
  const serverPromise = runMcpServer({
    input,
    output: slowOutput,
    err,
    handleSignals: false,
    handler: {
      handleLine: async (line) => {
        const msg = JSON.parse(line);
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: { seq: msg.id, payload: `${largePadding}-${msg.id}` },
        };
      },
    },
  });

  const ids = [1, 2, 3, 4, 5];
  for (const id of ids) {
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n`);
  }
  input.end();

  const exitCode = await serverPromise;
  assert.equal(exitCode, 0);
  assert.ok(drainEvents >= 1, `expected stdout backpressure drain event, got ${drainEvents}`);
  assert.equal(completedWrites, ids.length, "runMcpServer must wait for all pending writes to flush before resolving");

  const raw = Buffer.concat(flushedChunks).toString("utf-8");
  const lines = raw.split("\n").filter((line) => line.length > 0);
  assert.equal(lines.length, ids.length);
  const frames = lines.map((line) => JSON.parse(line));
  assert.deepEqual(
    frames.map((frame) => frame.id),
    ids,
  );
  for (const frame of frames) {
    assert.equal(frame.result.payload, `${largePadding}-${frame.id}`);
  }
});

test("mcp: JD4-I01 rejects unknown tool argument keys with JSON-RPC -32602 and redacted key names", async () => {
  const requests = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_quota", arguments: { family: ["claude"] } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "recommend_provider", arguments: { force: true } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "explain_diagnostics", arguments: { "alice@example.com": true } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "check_incidents", arguments: { checkIncidents: true } },
    }) + "\n",
  ];

  const { exitCode, frames, outRaw } = await runStdioSession(requests, {
    loadQuota: async () => {
      throw new Error("loadQuota must not run when unknown argument keys are supplied");
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(frames.length, 4);

  assert.equal(frames[0].id, 1);
  assert.equal(frames[0].error.code, -32602);
  assert.match(frames[0].error.message, /unknown argument "family" for tool "get_quota"/);

  assert.equal(frames[1].id, 2);
  assert.equal(frames[1].error.code, -32602);
  assert.match(frames[1].error.message, /unknown argument "force" for tool "recommend_provider"/);

  assert.equal(frames[2].id, 3);
  assert.equal(frames[2].error.code, -32602);
  assert.match(frames[2].error.message, /unknown argument "<email>" for tool "explain_diagnostics"/);
  assert.equal(outRaw.includes("alice@example.com"), false);

  assert.equal(frames[3].id, 4);
  assert.equal(frames[3].error.code, -32602);
  assert.match(frames[3].error.message, /unknown argument "checkIncidents" for tool "check_incidents"/);
});

test("mcp: JD4-I02 noHistory skips creating or mutating history.json on fresh MCP quota loads", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-quota-mcp-nohist-"));
  try {
    const home = join(root, "home");
    const cacheHome = join(root, "cache");
    const stateHome = join(root, "state");
    const authPath = join(root, "auth.json");
    writeFileSync(authPath, "{}");

    const env = {
      HOME: home,
      XDG_CACHE_HOME: cacheHome,
      XDG_STATE_HOME: stateHome,
      PI_QUOTA_AUTH_PATH: authPath,
    };

    const nowMs = Date.now();
    const parsed = parseClaudeStatusline(
      {
        rate_limits: {
          five_hour: {
            used_percentage: 25,
            resets_at: new Date(nowMs + 7200_000).toISOString(),
          },
        },
      },
      nowMs,
    );
    assert.ok(parsed);
    const written = writeStatuslineSnapshot("claude", parsed, { env, now: nowMs });
    assert.equal(written.ok, true);

    const historyPath = join(stateHome, "pi-quota", "history.json");
    assert.equal(existsSync(historyPath), false);

    // 1. Direct handler with noHistory: true skips history.json creation.
    const handlerNoHist = createMcpHandler({ env, noCache: true, noHistory: true });
    const resNoHist = await handlerNoHist({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_quota", arguments: { families: ["claude"] } },
    });
    assert.equal(resNoHist?.result?.isError, false);
    assert.equal(resNoHist?.result?.structuredContent?.providers?.[0]?.ok, true);
    assert.equal(existsSync(historyPath), false, "noHistory: true must not create history.json");

    // 2. CLI `piquota mcp --no-history --no-cache` forwards args.noHistory and keeps history.json absent.
    const cliPath = fileURLToPath(new URL("../bin/piquota.js", import.meta.url));
    const cliStdout = execFileSync(process.execPath, [cliPath, "mcp", "--no-history", "--no-cache"], {
      env: { ...env, PATH: process.env.PATH },
      input:
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "get_quota", arguments: { families: ["claude"] } },
        }) + "\n",
      encoding: "utf-8",
    });
    const cliFrame = JSON.parse(cliStdout.trim());
    assert.equal(cliFrame.id, 2);
    assert.equal(cliFrame.result.isError, false);
    assert.equal(cliFrame.result.structuredContent?.providers?.[0]?.ok, true);
    assert.equal(existsSync(historyPath), false, "piquota mcp --no-history must not create history.json");

    // 3. Control: without noHistory, the exact same fresh load creates history.json.
    const handlerWithHist = createMcpHandler({ env, noCache: true });
    const resWithHist = await handlerWithHist({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_quota", arguments: { families: ["claude"] } },
    });
    assert.equal(resWithHist?.result?.isError, false);
    assert.equal(existsSync(historyPath), true, "default MCP load without noHistory must record history.json");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mcp: terminates cleanly on premature output close and premature input close", async () => {
  const inputA = new PassThrough();
  const outputA = new PassThrough();
  const runA = runMcpServer({
    input: inputA,
    output: outputA,
    handleSignals: false,
    loadQuota: async () => makeSampleReport(),
  });
  outputA.destroy();
  const codeA = await runA;
  assert.equal(codeA, 0, "output close must resolve runMcpServer without hanging");
  assert.equal(inputA.isPaused(), true, "cleanup must pause input stream");

  const inputB = new PassThrough();
  const outputB = new PassThrough();
  const runB = runMcpServer({
    input: inputB,
    output: outputB,
    handleSignals: false,
    loadQuota: async () => makeSampleReport(),
  });
  inputB.destroy();
  const codeB = await runB;
  assert.equal(codeB, 0, "premature input close without end must resolve runMcpServer");
});

test("mcp: get_quota({ force: true }) preserves bypassBackoff: false and warm-cache checkIncidents enriches transient failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-quota-mcp-s2-"));
  const home = join(root, "home");
  const nowMs = Date.parse("2026-12-16T22:00:00.000Z");
  try {
    /** @type {Array<{ force?: boolean, bypassBackoff?: boolean }>} */
    const collectCalls = [];
    const transientReport = {
      generatedAt: new Date(nowMs).toISOString(),
      warnings: [],
      providers: [
        {
          family: "claude",
          label: "Claude (Pi)",
          account: "acct",
          plan: "pro",
          ok: false,
          notConfigured: false,
          error: "Claude usage request failed: HTTP 503",
          windows: [],
          updatedAt: new Date(nowMs).toISOString(),
          source: "test",
          expiresInMin: 60,
        },
      ],
      byFamily: {},
    };
    transientReport.byFamily = { claude: [transientReport.providers[0]] };

    let incidentChecks = 0;
    const fetchFn = async (url) => {
      if (String(url).includes("status.anthropic.com")) {
        incidentChecks += 1;
        return new Response(
          JSON.stringify({ status: { indicator: "major", description: "Elevated API errors" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const handler = createMcpHandler({
      home,
      env: {},
      nowFn: () => nowMs,
      noHistory: true,
      fetchFn,
      collectFn: async (opts) => {
        collectCalls.push({ force: opts.force, bypassBackoff: opts.bypassBackoff });
        return transientReport;
      },
    });

    // 1. force: true refreshes cache while keeping bypassBackoff: false.
    const forced = await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_quota", arguments: { families: ["claude"], force: true } },
    });
    assert.equal(forced?.result?.isError, false);
    assert.equal(collectCalls.length, 1);
    assert.equal(collectCalls[0].force, true);
    assert.equal(collectCalls[0].bypassBackoff, false, "MCP force refresh must never clear active 429 backoff");
    assert.equal(incidentChecks, 0);

    // 2. Warm cache hit with checkIncidents: true enriches cached transient failure without re-collecting.
    const warmWithIncidents = await handler({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_quota", arguments: { families: ["claude"], checkIncidents: true } },
    });
    assert.equal(warmWithIncidents?.result?.isError, false);
    assert.equal(collectCalls.length, 1, "warm cache hit must not re-invoke collectFn");
    assert.equal(incidentChecks, 1, "warm cache hit with checkIncidents: true must enrich transient providerIncident");
    assert.deepEqual(warmWithIncidents?.result?.structuredContent?.providers?.[0]?.providerIncident, {
      indicator: "major",
      description: "Elevated API errors",
    });

    // 3. explain_diagnostics passes allowBrowser: false so offline diagnostics never touch browser stores.
    const firefoxProfile = join(home, ".mozilla", "firefox", "abc.default");
    mkdirSync(firefoxProfile, { recursive: true });
    writeFileSync(join(home, ".mozilla", "firefox", "profiles.ini"), "[Profile0]\nPath=abc.default\nIsRelative=1\nDefault=1\n");
    writeFileSync(join(firefoxProfile, "cookies.sqlite"), "not-a-real-db");

    const diag = await handler({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "explain_diagnostics", arguments: { families: ["opencode-go"] } },
    });
    assert.equal(diag?.result?.isError, false);
    assert.equal(diag?.result?.structuredContent?.openCode?.cookie?.detail, "browser lookup disabled");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mcp: P4-1 avoids eager heavy static imports and L4-2 forwards fetchFn, capped timeoutMs, and noCache to check_incidents", async () => {
  const serverSource = readFileSync(fileURLToPath(new URL("../src/mcp/server.js", import.meta.url)), "utf-8");
  assert.doesNotMatch(serverSource, /^\s*import\s+.*from\s+["']\.\.\/engine\.js["']/m);
  assert.doesNotMatch(serverSource, /^\s*import\s+.*from\s+["']\.\.\/cli\/explain\.js["']/m);
  assert.doesNotMatch(serverSource, /^\s*import\s+.*from\s+["']\.\.\/providers\/incidents\.js["']/m);

  const root = mkdtempSync(join(tmpdir(), "pi-quota-mcp-l4-2-"));
  const home = join(root, "home");
  const nowMs = Date.parse("2026-12-16T22:00:00.000Z");
  try {
    let fetchCount = 0;
    const fetchFn = async (url) => {
      fetchCount += 1;
      if (String(url).includes("status.anthropic.com")) {
        return new Response(
          JSON.stringify({ status: { indicator: "minor", description: `Probe #${fetchCount}` } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    // With noCache: true, repeated check_incidents calls must bypass incidents.json cache and invoke fetchFn each time.
    const noCacheHandler = createMcpHandler({
      home,
      env: {},
      nowFn: () => nowMs,
      fetchFn,
      timeoutMs: 12_000,
      noCache: true,
    });

    const first = await noCacheHandler({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_incidents", arguments: { families: ["claude"] } },
    });
    const second = await noCacheHandler({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "check_incidents", arguments: { families: ["claude"] } },
    });
    assert.equal(first?.result?.isError, false);
    assert.equal(second?.result?.isError, false);
    assert.equal(fetchCount, 2, "noCache: true must forward useCache: false to checkIncidentsForFamilies");
    assert.equal(first?.result?.structuredContent?.incidents?.claude?.description, "Probe #1");
    assert.equal(second?.result?.structuredContent?.incidents?.claude?.description, "Probe #2");

    // Verify timeoutMs is forwarded (a very short timeout aborts a hanging fetch cleanly instead of hanging).
    let aborted = false;
    const hangingFetch = async (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    const shortTimeoutHandler = createMcpHandler({
      home,
      env: {},
      nowFn: () => nowMs,
      fetchFn: hangingFetch,
      timeoutMs: 30,
      noCache: true,
    });
    const timedOut = await shortTimeoutHandler({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "check_incidents", arguments: { families: ["claude"] } },
    });
    assert.equal(timedOut?.result?.isError, false);
    assert.equal(aborted, true, "timeoutMs must be forwarded to checkIncidentsForFamilies");
    assert.equal(timedOut?.result?.structuredContent?.incidents?.claude, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

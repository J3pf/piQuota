/**
 * Zero-dependency stdio MCP server (JSON-RPC 2.0, newline-delimited framing).
 *
 * Exposes strictly read-only quota, routing, diagnostic, and incident tools
 * and resources. Never mutates credential stores, never writes non-JSON-RPC
 * output to stdout, and strictly redacts every emitted payload.
 */

import { readFileSync } from "node:fs";

import { withCache } from "../cache.js";
import { explainData } from "../cli/explain.js";
import { collectQuota } from "../engine.js";
import { enabledFamilies, resolveFamilies } from "../families.js";
import { attachHistoryToReport } from "../history.js";
import { redact } from "../http.js";
import { sanitizeReportForExport, stringValue } from "../model.js";
import { checkIncidentsForFamilies, INCIDENT_ENDPOINTS } from "../providers/incidents.js";
import { recommendProvider } from "../recommend.js";
import { mergeLastGood } from "../sticky.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const MAX_MCP_LINE_BYTES = 256 * 1024;

const JSONRPC_VERSION = "2.0";
const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;

const RESOURCE_QUOTA_URI = "piquota://quota/current";
const RESOURCE_DIAGNOSTICS_URI = "piquota://diagnostics";

/** @type {string | null} */
let cachedPackageVersion = null;

/**
 * Read package version from `package.json` once and cache it.
 *
 * @returns {string}
 */
function readPackageVersion() {
  if (cachedPackageVersion === null) {
    try {
      const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8"));
      cachedPackageVersion = stringValue(pkg?.version) ?? "0.0.0";
    } catch {
      cachedPackageVersion = "0.0.0";
    }
  }
  return cachedPackageVersion;
}

/**
 * Tool schemas published by `tools/list`.
 */
export const MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: "get_quota",
    description: "Read current AI provider quota windows, burn pace, sparklines, and status (read-only, redacted).",
    inputSchema: Object.freeze({
      type: "object",
      properties: {
        families: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of provider families (e.g. claude, codex, antigravity, opencode-go, copilot, openrouter, github-actions).",
        },
        force: {
          type: "boolean",
          description: "Bypass the local response cache and fetch fresh quota snapshots.",
        },
        checkIncidents: {
          type: "boolean",
          description: "Check public vendor Statuspage endpoints when providers fail transiently.",
        },
      },
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: "recommend_provider",
    description: "Rank configured AI providers by remaining headroom, burn pace, recent velocity, freshness, and active incidents.",
    inputSchema: Object.freeze({
      type: "object",
      properties: {
        families: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of provider families to consider.",
        },
        checkIncidents: {
          type: "boolean",
          description: "Check public vendor Statuspage endpoints when providers fail transiently.",
        },
      },
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: "explain_diagnostics",
    description: "Inspect offline, strictly redacted credential-store, cache, and backoff diagnostics (no secrets, no network calls).",
    inputSchema: Object.freeze({
      type: "object",
      properties: {
        families: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of provider families to inspect.",
        },
      },
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: "check_incidents",
    description: "Query public vendor Statuspage.io endpoints for active upstream provider incidents.",
    inputSchema: Object.freeze({
      type: "object",
      properties: {
        families: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of provider families to check (defaults to all families with Statuspage endpoints).",
        },
      },
      additionalProperties: false,
    }),
  }),
]);

/** @type {Map<string, Set<string>>} */
const TOOL_ALLOWED_KEYS = new Map(
  MCP_TOOLS.map((tool) => [tool.name, new Set(Object.keys(tool.inputSchema.properties ?? {}))]),
);

/**
 * Resource descriptors published by `resources/list`.
 */
export const MCP_RESOURCES = Object.freeze([
  Object.freeze({
    uri: RESOURCE_QUOTA_URI,
    name: "Current Quota Report",
    description: "Latest redacted piQuota report across configured AI providers.",
    mimeType: "application/json",
  }),
  Object.freeze({
    uri: RESOURCE_DIAGNOSTICS_URI,
    name: "piQuota Diagnostics",
    description: "Offline, redacted credential-store, cache, and backoff diagnostics.",
    mimeType: "application/json",
  }),
]);

/**
 * Sentinel error mapped to JSON-RPC `-32602` (`Invalid params`).
 */
class InvalidParamsError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidJsonRpcId(value) {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/**
 * Recursively redact all string values inside a JSON-serializable payload so
 * zero raw emails or credential tokens can ever cross the MCP boundary.
 *
 * @template T
 * @param {T} value
 * @param {WeakSet<object>} [seen]
 * @returns {T}
 */
function redactDeep(value, seen = new WeakSet()) {
  if (typeof value === "string") {
    return /** @type {T} */ (redact(value));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return /** @type {T} */ (null);
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return /** @type {T} */ (value.map((item) => redactDeep(item, seen)));
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      out[key] = redactDeep(entry, seen);
    }
    return /** @type {T} */ (out);
  } finally {
    seen.delete(value);
  }
}

/**
 * @param {string | number | null} id
 * @param {unknown} result
 */
function okResponse(id, result) {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    result,
  };
}

/**
 * @param {string | number | null} id
 * @param {number} code
 * @param {string} message
 */
function errorResponse(id, code, message) {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    error: {
      code,
      message: redact(message),
    },
  };
}

/**
 * Validate an optional `families?: string[]` argument and normalize aliases.
 *
 * @param {unknown} raw
 * @returns {string[] | undefined}
 */
function parseFamiliesArg(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new InvalidParamsError("Invalid params: 'families' must be an array of provider family strings");
  }
  /** @type {string[]} */
  const cleaned = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new InvalidParamsError("Invalid params: every entry in 'families' must be a non-empty string");
    }
    cleaned.push(item.trim());
  }
  if (cleaned.length === 0) return [];
  const { families, unknown } = resolveFamilies(cleaned);
  if (unknown.length > 0) {
    throw new InvalidParamsError(`Invalid params: unknown provider family: ${unknown.join(", ")}`);
  }
  return families;
}

/**
 * Validate an optional boolean argument.
 *
 * @param {unknown} raw
 * @param {string} name
 * @returns {boolean}
 */
function parseBooleanArg(raw, name) {
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") {
    throw new InvalidParamsError(`Invalid params: '${name}' must be a boolean`);
  }
  return raw;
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
 * Default quota loader combining cache, collector, sticky last-good merge,
 * and best-effort rolling history attachment.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   ttlMs?: number,
 *   timeoutMs?: number,
 *   noCache?: boolean,
 *   noHistory?: boolean,
 * }} serverOptions
 * @returns {(args: { families?: string[], force?: boolean, checkIncidents?: boolean }) => Promise<any>}
 */
function createDefaultLoadQuota(serverOptions) {
  const env = serverOptions.env ?? process.env;
  return async ({ families, force = false, checkIncidents = false }) => {
    const hasExplicit = Array.isArray(families) && families.length > 0;
    const selected = enabledFamilies({
      env,
      requested: hasExplicit ? families : undefined,
      explicit: hasExplicit,
    });
    const requestedFamilies = hasExplicit ? selected : undefined;

    const load = async () =>
      collectQuota({
        families: requestedFamilies,
        explicit: hasExplicit,
        force,
        checkIncidents,
        env,
        home: serverOptions.home,
        timeoutMs: serverOptions.timeoutMs,
      });

    let report;
    let cached = false;
    if (serverOptions.noCache) {
      report = await load();
    } else {
      const result = await withCache(
        {
          ttlMs: serverOptions.ttlMs,
          force,
          families: requestedFamilies,
          requiredFamilies: requestedFamilies ? undefined : selected,
          env,
          home: serverOptions.home,
        },
        load,
      );
      report = result.report;
      cached = result.cached;
    }

    if (!(cached && isWarmHealthyReport(report))) {
      report = mergeLastGood(report, { env, home: serverOptions.home }).report;
    }

    if (serverOptions.noHistory !== true) {
      try {
        report = attachHistoryToReport(report, { env, home: serverOptions.home, record: !cached });
      } catch {
        // Rolling history is strictly best-effort and never breaks MCP responses.
      }
    }

    return report;
  };
}

/**
 * Write a diagnostic line to stderr (never stdout).
 *
 * @param {NodeJS.WritableStream | ((text: string) => void) | undefined} errStream
 * @param {string} message
 */
function logDiagnostic(errStream, message) {
  const safe = `${redact(message)}\n`;
  try {
    if (typeof errStream === "function") {
      errStream(safe);
    } else if (errStream && typeof errStream.write === "function") {
      errStream.write(safe);
    }
  } catch {
    // Never crash on stderr write errors.
  }
}

/**
 * Create a JSON-RPC 2.0 MCP message handler for piQuota.
 *
 * Returns an async function `handleMessage(message)` that resolves to a
 * JSON-RPC response object or `null` (for notifications), with `.handleMessage`,
 * `.handleLine`, `.tools`, and `.resources` helpers attached.
 *
 * @param {{
 *   version?: string,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   ttlMs?: number,
 *   timeoutMs?: number,
 *   noCache?: boolean,
 *   noHistory?: boolean,
 *   nowFn?: () => number,
 *   err?: NodeJS.WritableStream | ((text: string) => void),
 *   loadQuota?: (args: { families?: string[], force?: boolean, checkIncidents?: boolean }) => Promise<any>,
 *   explain?: (families: string[]) => Promise<any> | any,
 *   checkIncidents?: (families: string[]) => Promise<Record<string, import("../model.js").ProviderIncident | null>>,
 * }} [options]
 */
export function createMcpHandler(options = {}) {
  const version = stringValue(options.version) ?? readPackageVersion();
  const env = options.env ?? process.env;
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
  const errStream = options.err ?? process.stderr;

  const loadQuota = options.loadQuota ?? createDefaultLoadQuota(options);
  const explain =
    options.explain ??
    ((families) => explainData(families, { env, home: options.home, now: nowFn() }));
  const checkIncidents =
    options.checkIncidents ??
    ((families) => checkIncidentsForFamilies(families, { env, home: options.home, now: nowFn() }));

  /**
   * Execute one validated `tools/call` invocation.
   *
   * @param {string} name
   * @param {Record<string, unknown>} rawArgs
   */
  async function invokeTool(name, rawArgs) {
    const allowedKeys = TOOL_ALLOWED_KEYS.get(name);
    if (!allowedKeys) {
      throw new InvalidParamsError(`Invalid params: unknown tool "${name}"`);
    }
    for (const key of Object.keys(rawArgs)) {
      if (!allowedKeys.has(key)) {
        throw new InvalidParamsError(`Invalid params: unknown argument "${redact(key)}" for tool "${name}"`);
      }
    }

    /** @type {string[] | undefined} */
    let families;
    /** @type {boolean} */
    let force = false;
    /** @type {boolean} */
    let checkIncidentsFlag = false;

    if (name === "get_quota") {
      families = parseFamiliesArg(rawArgs.families);
      force = parseBooleanArg(rawArgs.force, "force");
      checkIncidentsFlag = parseBooleanArg(rawArgs.checkIncidents, "checkIncidents");
    } else if (name === "recommend_provider") {
      families = parseFamiliesArg(rawArgs.families);
      checkIncidentsFlag = parseBooleanArg(rawArgs.checkIncidents, "checkIncidents");
    } else if (name === "explain_diagnostics") {
      families = parseFamiliesArg(rawArgs.families);
    } else if (name === "check_incidents") {
      families = parseFamiliesArg(rawArgs.families);
    }

    try {
      /** @type {unknown} */
      let payload;

      if (name === "get_quota") {
        const report = await loadQuota({
          families: families && families.length > 0 ? families : undefined,
          force,
          checkIncidents: checkIncidentsFlag,
        });
        payload = redactDeep(sanitizeReportForExport(report));
      } else if (name === "recommend_provider") {
        const report = await loadQuota({
          families: families && families.length > 0 ? families : undefined,
          force: false,
          checkIncidents: checkIncidentsFlag,
        });
        const cleanReport = sanitizeReportForExport(report);
        const rec = recommendProvider(cleanReport, {
          families: families && families.length > 0 ? families : undefined,
        });
        payload = redactDeep(rec);
      } else if (name === "explain_diagnostics") {
        const targetFamilies =
          families && families.length > 0 ? families : enabledFamilies({ env });
        const diag = await explain(targetFamilies);
        payload = redactDeep(diag);
      } else {
        const targetFamilies =
          families && families.length > 0 ? families : Object.keys(INCIDENT_ENDPOINTS);
        const incidents = await checkIncidents(targetFamilies);
        payload = redactDeep({
          checkedAt: new Date(nowFn()).toISOString(),
          families: targetFamilies,
          incidents: isPlainObject(incidents) ? incidents : {},
        });
      }

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: false,
      };
    } catch (error) {
      const safeError = redact(/** @type {{ message?: string }} */ (error)?.message ?? String(error));
      logDiagnostic(errStream, `piquota mcp tool "${name}" failed: ${safeError}`);
      const errorPayload = { error: safeError };
      return {
        content: [{ type: "text", text: JSON.stringify(errorPayload) }],
        structuredContent: errorPayload,
        isError: true,
      };
    }
  }

  /**
   * Handle one parsed JSON-RPC 2.0 message object.
   *
   * Returns a JSON-RPC response object, or `null` for notifications.
   *
   * @param {unknown} message
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async function handleMessage(message) {
    if (!isPlainObject(message)) {
      return errorResponse(null, ERR_INVALID_REQUEST, "Invalid Request: expected a JSON object");
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, "id") && message.id !== undefined;
    if (hasId && !isValidJsonRpcId(message.id)) {
      return errorResponse(null, ERR_INVALID_REQUEST, "Invalid Request: 'id' must be a string, number, or null");
    }

    const id = hasId ? /** @type {string | number | null} */ (message.id) : null;

    if (message.jsonrpc !== JSONRPC_VERSION) {
      return errorResponse(id, ERR_INVALID_REQUEST, "Invalid Request: 'jsonrpc' must be '2.0'");
    }
    if (typeof message.method !== "string" || message.method.trim() === "") {
      return errorResponse(id, ERR_INVALID_REQUEST, "Invalid Request: 'method' must be a non-empty string");
    }

    // Notifications (requests without an `id` property) must never receive a response.
    if (!hasId) {
      return null;
    }

    const method = message.method;
    const params = message.params;

    if (params !== undefined && !isPlainObject(params)) {
      return errorResponse(id, ERR_INVALID_PARAMS, "Invalid params: expected a JSON object");
    }

    try {
      if (method === "initialize") {
        return okResponse(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: "piquota",
            version,
          },
        });
      }

      if (method === "ping") {
        return okResponse(id, {});
      }

      if (method === "tools/list") {
        return okResponse(id, { tools: MCP_TOOLS });
      }

      if (method === "tools/call") {
        if (!isPlainObject(params)) {
          throw new InvalidParamsError("Invalid params: 'params' object is required");
        }
        const toolName = stringValue(params.name);
        if (!toolName) {
          throw new InvalidParamsError("Invalid params: 'name' must be a non-empty string");
        }
        const rawArgs = params.arguments === undefined ? {} : params.arguments;
        if (!isPlainObject(rawArgs)) {
          throw new InvalidParamsError("Invalid params: 'arguments' must be an object");
        }
        const result = await invokeTool(toolName, rawArgs);
        return okResponse(id, result);
      }

      if (method === "resources/list") {
        return okResponse(id, { resources: MCP_RESOURCES });
      }

      if (method === "resources/read") {
        if (!isPlainObject(params)) {
          throw new InvalidParamsError("Invalid params: 'params' object is required");
        }
        const uri = stringValue(params.uri);
        if (!uri) {
          throw new InvalidParamsError("Invalid params: 'uri' must be a non-empty string");
        }

        if (uri === RESOURCE_QUOTA_URI) {
          const report = await loadQuota({ families: undefined, force: false, checkIncidents: false });
          const payload = redactDeep(sanitizeReportForExport(report));
          return okResponse(id, {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(payload),
              },
            ],
          });
        }

        if (uri === RESOURCE_DIAGNOSTICS_URI) {
          const diag = await explain(enabledFamilies({ env }));
          const payload = redactDeep(diag);
          return okResponse(id, {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(payload),
              },
            ],
          });
        }

        throw new InvalidParamsError(`Invalid params: unknown resource URI "${uri}"`);
      }

      return errorResponse(id, ERR_METHOD_NOT_FOUND, `Method not found: ${method}`);
    } catch (error) {
      if (error instanceof InvalidParamsError) {
        return errorResponse(id, ERR_INVALID_PARAMS, error.message);
      }
      const safeError = redact(/** @type {{ message?: string }} */ (error)?.message ?? String(error));
      logDiagnostic(errStream, `piquota mcp method "${method}" failed: ${safeError}`);
      return errorResponse(id, ERR_INTERNAL, `Internal error: ${safeError}`);
    }
  }

  /**
   * Parse and dispatch one raw JSON-RPC text line.
   *
   * @param {string} line
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async function handleLine(line) {
    const trimmed = String(line ?? "").trim();
    if (trimmed === "") return null;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return errorResponse(null, ERR_PARSE, "Parse error: invalid JSON");
    }
    return handleMessage(parsed);
  }

  return Object.assign(handleMessage, {
    handleMessage,
    handleLine,
    tools: MCP_TOOLS,
    resources: MCP_RESOURCES,
  });
}

/**
 * Convenience wrapper returning a bound server object (`handleMessage`,
 * `handleLine`, `run`, `protocolVersion`).
 *
 * @param {Parameters<typeof createMcpHandler>[0] & {
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   maxLineBytes?: number,
 *   handleSignals?: boolean,
 * }} [options]
 */
export function createMcpServer(options = {}) {
  const handler = createMcpHandler(options);
  return {
    protocolVersion: MCP_PROTOCOL_VERSION,
    handleMessage: handler.handleMessage,
    handleLine: handler.handleLine,
    tools: handler.tools,
    resources: handler.resources,
    run: (runOptions = {}) => runMcpServer({ ...options, ...runOptions, handler }),
  };
}

/**
 * Run the stdio MCP server until `input` reaches EOF or `SIGINT`/`SIGTERM`.
 *
 * Enforces a bounded line buffer (`MAX_MCP_LINE_BYTES`, default 256 KB): any
 * oversized incoming frame is discarded immediately without growing memory and
 * answered with a JSON-RPC `-32700` parse error once its line delimiter arrives
 * (or at EOF).
 *
 * @param {Parameters<typeof createMcpHandler>[0] & {
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   maxLineBytes?: number,
 *   handleSignals?: boolean,
 *   handler?: ReturnType<typeof createMcpHandler>,
 * }} [options]
 * @returns {Promise<number>}
 */
export function runMcpServer(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errStream = options.err ?? process.stderr;
  const maxLineBytes =
    typeof options.maxLineBytes === "number" && Number.isFinite(options.maxLineBytes) && options.maxLineBytes > 0
      ? Math.floor(options.maxLineBytes)
      : MAX_MCP_LINE_BYTES;
  const maxPendingFrames =
    typeof options.maxPendingFrames === "number" &&
    Number.isFinite(options.maxPendingFrames) &&
    options.maxPendingFrames > 0
      ? Math.floor(options.maxPendingFrames)
      : 64;
  const handleSignals = options.handleSignals !== false;
  const handler = options.handler ?? createMcpHandler(options);

  return new Promise((resolveRun) => {
    let stopped = false;
    let eofReached = false;
    let draining = false;
    let paused = false;
    let droppingOversized = false;
    let finishingEof = false;
    let outputClosed = false;
    let pendingWrites = 0;

    /** @type {Set<() => void>} */
    const flushWaiters = new Set();
    /** @type {Set<() => void>} */
    const stopWaiters = new Set();

    /** @type {Buffer[]} */
    let chunks = [];
    let bufferedBytes = 0;

    /** @type {Array<{ type: "line", text: string } | { type: "oversized" }>} */
    const queue = [];

    const notifyFlushWaiters = () => {
      if (pendingWrites === 0 || stopped || outputClosed) {
        for (const resolve of flushWaiters) {
          resolve();
        }
        flushWaiters.clear();
      }
    };

    const flushOutput = () => {
      if (stopped || outputClosed || pendingWrites === 0) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        flushWaiters.add(() => resolve(undefined));
      });
    };

    const waitForDrain = async () => {
      if (stopped || outputClosed || typeof output.once !== "function") return;
      /** @type {() => void} */
      let finish = () => {};
      try {
        await new Promise((resolve) => {
          let settled = false;
          finish = () => {
            if (settled) return;
            settled = true;
            resolve(undefined);
          };
          stopWaiters.add(finish);
          output.once("drain", finish);
          output.once("error", finish);
          output.once("close", finish);
        });
      } finally {
        output.off?.("drain", finish);
        output.off?.("error", finish);
        output.off?.("close", finish);
        stopWaiters.delete(finish);
      }
    };

    const writeFrame = async (frame) => {
      if (stopped || outputClosed || !frame) return;
      const payload = `${JSON.stringify(frame)}\n`;
      let settled = false;
      const markDone = () => {
        if (settled) return;
        settled = true;
        pendingWrites = Math.max(0, pendingWrites - 1);
        notifyFlushWaiters();
      };
      pendingWrites += 1;
      let ok = true;
      try {
        ok = output.write(payload, (error) => {
          markDone();
          if (error) {
            if (/** @type {{ code?: string }} */ (error)?.code === "EPIPE") {
              stop(0);
              return;
            }
            logDiagnostic(
              errStream,
              `piquota mcp output write failed: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`,
            );
          }
        });
      } catch (error) {
        markDone();
        if (/** @type {{ code?: string }} */ (error)?.code === "EPIPE") {
          stop(0);
          return;
        }
        logDiagnostic(
          errStream,
          `piquota mcp output write failed: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`,
        );
        return;
      }

      if (ok === false && !stopped && !outputClosed) {
        await waitForDrain();
      }
    };

    const cleanup = () => {
      input.off?.("data", onData);
      input.off?.("end", onEnd);
      input.off?.("error", onInputError);
      output.off?.("error", onOutputError);
      output.off?.("close", onOutputClose);
      if (handleSignals) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
    };

    const stop = (code = 0) => {
      if (stopped) return;
      stopped = true;
      for (const wake of stopWaiters) {
        wake();
      }
      stopWaiters.clear();
      notifyFlushWaiters();
      cleanup();
      resolveRun(code);
    };

    const finishOnEof = async () => {
      if (stopped || finishingEof) return;
      finishingEof = true;
      try {
        await flushOutput();
      } finally {
        if (!stopped) {
          stop(0);
        }
      }
    };

    const maybeResumeInput = () => {
      if (paused && !stopped && !eofReached && queue.length < maxPendingFrames) {
        paused = false;
        input.resume?.();
      }
    };

    const drain = async () => {
      if (draining || stopped) return;
      draining = true;
      try {
        while (!stopped && queue.length > 0) {
          const item = queue.shift();
          if (!item) continue;
          if (item.type === "oversized") {
            await writeFrame(
              errorResponse(null, ERR_PARSE, `Parse error: message exceeded ${maxLineBytes} byte limit`),
            );
            maybeResumeInput();
            continue;
          }
          const response = await handler.handleLine(item.text);
          if (response) {
            await writeFrame(response);
          }
          maybeResumeInput();
        }
      } catch (error) {
        logDiagnostic(
          errStream,
          `piquota mcp loop error: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`,
        );
      } finally {
        draining = false;
        if (!stopped && queue.length > 0) {
          void drain();
        } else {
          maybeResumeInput();
          if (!stopped && eofReached) {
            void finishOnEof();
          }
        }
      }
    };

    const maybePauseInput = () => {
      if (!paused && !stopped && !eofReached && queue.length >= maxPendingFrames) {
        paused = true;
        input.pause?.();
      }
    };

    const enqueueLine = (buf) => {
      const text = buf.toString("utf-8").replace(/\r$/, "");
      if (text.trim() === "") return;
      queue.push({ type: "line", text });
      maybePauseInput();
    };

    /** @param {Buffer | string} rawChunk */
    const onData = (rawChunk) => {
      if (stopped) return;
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), "utf-8");
      let offset = 0;

      while (offset < buf.byteLength) {
        const nlIdx = buf.indexOf(0x0a, offset);

        if (droppingOversized) {
          if (nlIdx === -1) {
            // Discard entire chunk without buffering.
            offset = buf.byteLength;
            break;
          }
          droppingOversized = false;
          queue.push({ type: "oversized" });
          maybePauseInput();
          offset = nlIdx + 1;
          continue;
        }

        if (nlIdx !== -1) {
          const seg = buf.subarray(offset, nlIdx);
          if (bufferedBytes + seg.byteLength > maxLineBytes) {
            chunks = [];
            bufferedBytes = 0;
            queue.push({ type: "oversized" });
            maybePauseInput();
          } else {
            const full =
              chunks.length === 0
                ? seg
                : Buffer.concat([...chunks, seg], bufferedBytes + seg.byteLength);
            chunks = [];
            bufferedBytes = 0;
            enqueueLine(full);
          }
          offset = nlIdx + 1;
          continue;
        }

        const seg = buf.subarray(offset);
        if (bufferedBytes + seg.byteLength > maxLineBytes) {
          chunks = [];
          bufferedBytes = 0;
          droppingOversized = true;
        } else {
          chunks.push(seg);
          bufferedBytes += seg.byteLength;
        }
        offset = buf.byteLength;
      }

      if (queue.length > 0) {
        void drain();
      }
    };

    const onEnd = () => {
      if (stopped) return;
      eofReached = true;
      if (droppingOversized) {
        droppingOversized = false;
        queue.push({ type: "oversized" });
      } else if (bufferedBytes > 0) {
        const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bufferedBytes);
        chunks = [];
        bufferedBytes = 0;
        enqueueLine(full);
      }
      if (queue.length > 0) {
        void drain();
      } else if (!draining) {
        void finishOnEof();
      }
    };

    /** @param {Error} error */
    const onInputError = (error) => {
      logDiagnostic(errStream, `piquota mcp stdin error: ${redact(error?.message ?? error)}`);
      stop(0);
    };

    /** @param {Error & { code?: string }} error */
    const onOutputError = (error) => {
      if (error?.code === "EPIPE") {
        stop(0);
        return;
      }
      logDiagnostic(errStream, `piquota mcp stdout error: ${redact(error?.message ?? error)}`);
      stop(0);
    };

    const onOutputClose = () => {
      outputClosed = true;
      notifyFlushWaiters();
    };

    const onSignal = () => {
      stop(0);
    };

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onInputError);
    output.on("error", onOutputError);
    output.on?.("close", onOutputClose);
    if (handleSignals) {
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    }

    if (typeof input.resume === "function") {
      input.resume();
    }
  });
}

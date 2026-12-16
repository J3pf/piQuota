/**
 * `piquota ingest <claude-statusline|agy-statusline>`: passive statusline collector.
 *
 * Reads a bounded JSON snapshot from stdin (up to 256 KB), normalizes the
 * quota windows without touching any credential store, and atomically writes
 * `~/.local/state/pi-quota/statusline/{claude,antigravity}.json`.
 */

import { redact } from "../../http.js";
import {
  MAX_STATUSLINE_BYTES,
  parseAgyStatusline,
  parseClaudeStatusline,
  writeStatuslineSnapshot,
} from "../../statusline/ingest.js";
import { err as defaultErr, out as defaultOut } from "../output.js";

const TARGETS = Object.freeze({
  "claude-statusline": { family: "claude", parse: parseClaudeStatusline },
  "agy-statusline": { family: "antigravity", parse: parseAgyStatusline },
});

const INGEST_HELP = `Usage: piquota ingest <target> [options]

Targets:
  claude-statusline    Ingest Claude Code v2.1.80+ statusLine JSON from stdin
  agy-statusline       Ingest Antigravity (agy) CLI statusLine JSON from stdin

Options:
  -q, --quiet          Suppress output and exit 0 when payload lacks rate limits
  -h, --help           Show this help message`;

/**
 * Read bounded UTF-8 text from an input string, Buffer, or async iterable stream.
 *
 * @param {string | Buffer | NodeJS.ReadableStream | AsyncIterable<Buffer | string>} source
 * @param {number} maxBytes
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
async function readBoundedInput(source, maxBytes) {
  if (typeof source === "string") {
    const bytes = Buffer.byteLength(source, "utf-8");
    if (bytes > maxBytes) {
      return { text: Buffer.from(source, "utf-8").subarray(0, maxBytes).toString("utf-8"), truncated: true };
    }
    return { text: source, truncated: false };
  }
  if (Buffer.isBuffer(source)) {
    if (source.byteLength > maxBytes) {
      return { text: source.subarray(0, maxBytes).toString("utf-8"), truncated: true };
    }
    return { text: source.toString("utf-8"), truncated: false };
  }

  /** @type {Buffer[]} */
  const chunks = [];
  let totalBytes = 0;
  let truncated = false;
  for await (const chunk of source) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf-8");
    if (buf.byteLength === 0) continue;
    const remaining = maxBytes - totalBytes;
    if (buf.byteLength > remaining) {
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
      }
      truncated = true;
      break;
    }
    chunks.push(buf);
    totalBytes += buf.byteLength;
  }
  return {
    text: totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString("utf-8") : "",
    truncated,
  };
}

/**
 * Execute `piquota ingest <target>`.
 *
 * @param {string[]} [argv]
 * @param {{
 *   input?: string | Buffer,
 *   stdin?: NodeJS.ReadableStream | AsyncIterable<Buffer | string>,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   statuslineDir?: string,
 *   now?: number,
 *   quiet?: boolean,
 *   stdout?: (text: string) => void,
 *   stderr?: (text: string) => void,
 * }} [options]
 * @returns {Promise<number>}
 */
export async function runIngestCommand(argv = [], options = {}) {
  const out = options.stdout ?? defaultOut;
  const err = options.stderr ?? defaultErr;
  let quiet = Boolean(options.quiet);
  /** @type {string | null} */
  let target = null;

  for (const arg of Array.isArray(argv) ? argv : []) {
    if (arg === "-h" || arg === "--help") {
      out(INGEST_HELP);
      return 0;
    }
    if (arg === "-q" || arg === "--quiet") {
      quiet = true;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!quiet) err(`ingest: unknown option ${arg}`);
      return 2;
    }
    if (!target) {
      target = arg;
    } else {
      if (!quiet) err(`ingest: unexpected argument ${arg}`);
      return 2;
    }
  }

  if (!target || !Object.prototype.hasOwnProperty.call(TARGETS, target)) {
    if (!quiet) {
      err(
        target
          ? `ingest: unknown target "${target}" (expected claude-statusline or agy-statusline)`
          : "ingest: missing target (expected claude-statusline or agy-statusline)",
      );
    }
    return 2;
  }

  const spec = TARGETS[/** @type {keyof typeof TARGETS} */ (target)];
  const source = options.input !== undefined ? options.input : (options.stdin ?? process.stdin);

  let read;
  try {
    read = await readBoundedInput(source, MAX_STATUSLINE_BYTES);
  } catch (error) {
    if (!quiet) {
      err(`ingest: failed reading stdin: ${redact(/** @type {{ message?: string }} */ (error)?.message ?? error)}`);
    }
    return quiet ? 0 : 2;
  }

  if (read.truncated) {
    if (!quiet) err(`ingest: input exceeded ${MAX_STATUSLINE_BYTES} byte limit`);
    return quiet ? 0 : 2;
  }

  if (read.text.trim() === "") {
    if (!quiet) err("ingest: empty stdin payload");
    return quiet ? 0 : 2;
  }

  let parsed;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    if (!quiet) err("ingest: input was not valid JSON");
    return quiet ? 0 : 2;
  }

  const now = options.now ?? Date.now();
  const snapshot = spec.parse(parsed, now);
  if (!snapshot) {
    if (!quiet) {
      err(`ingest: no recognizable rate-limit windows in ${target} payload`);
    }
    return 0;
  }

  const written = writeStatuslineSnapshot(spec.family, snapshot, {
    env: options.env,
    home: options.home,
    statuslineDir: options.statuslineDir,
    now,
  });

  if (!written.ok) {
    if (!quiet) err(`ingest: could not write snapshot: ${written.error ?? "unknown error"}`);
    return 1;
  }

  if (!quiet) {
    out(`ingest: wrote ${spec.family} snapshot (${snapshot.windows.length} window(s)) to ${written.path}`);
  }
  return 0;
}

/**
 * gentle-pi paints its right rail from a hardcoded allowlist, so a part that
 * another extension registers under any other key is never rendered. This module
 * owns the single anchored edit that appends piQuota's part to that allowlist,
 * plus the detection that tells a patch wiped by a package update apart from an
 * unrecognized gentle-pi revision.
 *
 * The edit is deliberately narrow: it rewrites one array literal and leaves every
 * other byte of the file untouched. An unrecognized shape is reported instead of
 * guessed at, because a wrong rewrite of another extension's layout would break
 * the whole rail.
 *
 * CLI (used by install.sh and available for manual repair):
 *   node src/gentle-pi/rail-patch.js --status | --apply | --revert [--dir <path>]
 */

import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { writeFileAtomically } from "../fs-utils.js";

/** The rail part piQuota registers, and the key this module adds to the allowlist. */
export const GENTLE_PI_PART = "quota";

const LAYOUT_RELATIVE = join("lib", "shell-sidebar-layout.ts");
const BACKUP_SUFFIX = ".pi-quota-backup";

/** Default package roots, in the order a Pi installation is likely to have them. */
const PACKAGE_ROOTS = [
  join(homedir(), ".pi", "agent", "npm", "node_modules", "gentle-pi"),
  join(homedir(), ".pi", "agent", "gentle-ai", "node_modules", "gentle-pi"),
];

/**
 * @typedef {"patched" | "unpatched" | "unknown" | "missing"} RailPatchState
 * @typedef {{ state: RailPatchState, sections: string[], detail: string }} RailPatchInspection
 * @typedef {{ ok: boolean, changed: boolean, state: RailPatchState, detail: string, backupPath?: string }} RailPatchResult
 */

/**
 * @param {unknown} error
 * @returns {string}
 */
function reason(error) {
  const message = /** @type {{ message?: string }} */ (error)?.message;
  return message ?? String(error);
}

/**
 * Exact JS/TS lexical scanner that preserves `"..."`, `'...'`, and backtick
 * template literals (including `${...}` expressions) while either masking
 * comments with same-length spaces (`strip === false`) or removing comments
 * (`strip === true`). Unclosed block comments are kept verbatim so callers can
 * detect and reject them.
 *
 * @param {string} source
 * @param {boolean} strip
 * @returns {string}
 */
function scanComments(source, strip) {
  let out = "";
  let i = 0;
  const len = source.length;

  /** @param {string} quote */
  const scanQuoted = (quote) => {
    const start = i;
    i += 1;
    while (i < len) {
      const ch = source[i];
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        break;
      }
      i += 1;
    }
    out += source.slice(start, i);
  };

  const scanTemplate = () => {
    out += "`";
    i += 1;
    while (i < len) {
      const ch = source[i];
      if (ch === "\\" && i + 1 < len) {
        out += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === "`") {
        out += "`";
        i += 1;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        out += "${";
        i += 2;
        scanCode(true);
        continue;
      }
      out += ch;
      i += 1;
    }
  };

  /** @param {boolean} stopOnCloseBrace */
  const scanCode = (stopOnCloseBrace) => {
    let braceDepth = 0;
    while (i < len) {
      const ch = source[i];
      const next = source[i + 1];
      if (ch === '"' || ch === "'") {
        scanQuoted(ch);
        continue;
      }
      if (ch === "`") {
        scanTemplate();
        continue;
      }
      if (ch === "/" && next === "/") {
        const start = i;
        i += 2;
        while (i < len && source[i] !== "\n") i += 1;
        if (!strip) out += " ".repeat(i - start);
        continue;
      }
      if (ch === "/" && next === "*") {
        const close = source.indexOf("*/", i + 2);
        if (close < 0) {
          out += source.slice(i);
          i = len;
          return;
        }
        const end = close + 2;
        if (!strip) {
          for (let j = i; j < end; j += 1) {
            out += source[j] === "\n" ? "\n" : " ";
          }
        }
        i = end;
        continue;
      }
      if (stopOnCloseBrace) {
        if (ch === "{") {
          braceDepth += 1;
        } else if (ch === "}") {
          out += "}";
          i += 1;
          if (braceDepth === 0) return;
          braceDepth -= 1;
          continue;
        }
      }
      out += ch;
      i += 1;
    }
  };

  scanCode(false);
  return out;
}

/**
 * Replace JS/TS line (`// ...`) and block comments with spaces (preserving
 * newlines, string/template literals, and exact character offsets).
 *
 * @param {string} source
 * @returns {string}
 */
function maskComments(source) {
  return scanComments(source, false);
}

/**
 * Strip JS/TS line and block comments while keeping string and template literals intact.
 *
 * @param {string} source
 * @returns {string}
 */
function stripComments(source) {
  return scanComments(source, true);
}

/**
 * Every `const|let|var sections = [...]` allowlist in the file, each with its own
 * offsets and declaration keyword so a rewrite can replace exactly one of them.
 * Matches simple `.map()` chains (gentle-pi 3.x), filtered/chained pipelines like
 * `.filter(...).map()` (gentle-pi 4.x+), and un-chained declarations, ignoring
 * commented-out declarations and brackets inside comments.
 *
 * @param {string} text
 * @returns {Array<{ text: string, keyword: string, inner: string, index: number }>}
 */
function findSectionAllowlists(text) {
  const masked = maskComments(text);
  const pattern = /\b(const|let|var)\s+sections\s*=\s*\[([^\]]*)\]/g;
  /** @type {Array<{ text: string, keyword: string, inner: string, index: number }>} */
  const found = [];
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const openBracket = start + match[0].indexOf("[");
    found.push({
      text: text.slice(start, end),
      keyword: match[1],
      inner: text.slice(openBracket + 1, end - 1),
      index: start,
    });
  }
  return found;
}

/**
 * @param {string} inner
 * @returns {string[]}
 */
function keysOf(inner) {
  const stripped = stripComments(inner);
  const pattern = /["']([^"']+)["']/g;
  /** @type {string[]} */
  const keys = [];
  let match;
  while ((match = pattern.exec(stripped)) !== null) keys.push(match[1]);
  return keys;
}

/**
 * Reject allowlists containing unclosed comments, non-literal expressions, or
 * comment-only empty arrays where appending safely is ambiguous.
 *
 * @param {string} inner
 * @returns {string | null} Diagnostic detail when unsafe, or `null` when safe.
 */
function unsafeAllowlistReason(inner) {
  const stripped = stripComments(inner);
  if (/\/\*/.test(stripped)) {
    return "rail section allowlist contains an unclosed block comment; refusing to guess";
  }
  const residual = stripped.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|,|\s/g, "");
  if (residual !== "") {
    return "rail section allowlist contains non-literal expressions; refusing to guess";
  }
  if (keysOf(inner).length === 0 && stripped !== inner) {
    return "empty rail section allowlist contains comments; refusing to guess";
  }
  return null;
}

/**
 * Append a key while preserving the spacing, comments, and quote style of the
 * entries already present, stripping any trailing comma so we never produce a
 * sparse array (`,,`) or append inside a trailing line comment.
 *
 * @param {string} inner
 * @param {string} part
 * @returns {string}
 */
function appendPart(inner, part) {
  const stripped = stripComments(inner);
  const quote = /'/.test(stripped) && !/"/.test(stripped) ? "'" : '"';
  const entry = `${quote}${part}${quote}`;
  if (stripped === inner) {
    const trimmed = inner.replace(/\s+$/, "").replace(/\s*,\s*$/, "");
    return trimmed === "" ? entry : `${trimmed}, ${entry}`;
  }
  const masked = maskComments(inner);
  const literalPattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
  let lastEnd = -1;
  let match;
  while ((match = literalPattern.exec(masked)) !== null) {
    lastEnd = match.index + match[0].length;
  }
  if (lastEnd < 0) return entry;
  return `${inner.slice(0, lastEnd)}, ${entry}${inner.slice(lastEnd)}`;
}

/**
 * Drop a key together with the comma that joined it (outside comments), so the
 * remaining entries and comments keep their original bytes and
 * `["a", "b", "quota"]` becomes `["a", "b"]` rather than a list with a dangling
 * separator.
 *
 * @param {string} inner
 * @param {string} part
 * @returns {string}
 */
function dropPart(inner, part) {
  const masked = maskComments(inner);
  const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const literalPattern = new RegExp(`["']${escaped}["']`, "g");
  let lastLiteral = null;
  let match;
  while ((match = literalPattern.exec(masked)) !== null) {
    lastLiteral = match;
  }
  if (!lastLiteral) return inner;

  const litStart = lastLiteral.index;
  const litEnd = litStart + lastLiteral[0].length;

  // Prefer removing a preceding separator comma while preserving any comments between `,` and the literal.
  let prev = litStart - 1;
  while (prev >= 0 && /\s/.test(masked[prev])) prev -= 1;
  if (prev >= 0 && masked[prev] === ",") {
    const between = inner.slice(prev + 1, litStart);
    if (/^\s*$/.test(between)) {
      return inner.slice(0, prev) + inner.slice(litEnd);
    }
    const trimmedBetween = between.replace(/[ \t]+$/, "");
    return inner.slice(0, prev) + trimmedBetween + inner.slice(litEnd);
  }

  // Otherwise remove a trailing separator comma while preserving comments before or after it.
  let next = litEnd;
  while (next < masked.length && /\s/.test(masked[next])) next += 1;
  if (next < masked.length && masked[next] === ",") {
    const between = inner.slice(litEnd, next);
    let after = next + 1;
    // Scan pure whitespace in the unmasked `inner` so inline comments after the comma are never eaten.
    while (after < inner.length && /\s/.test(inner[after])) after += 1;
    if (/^\s*$/.test(between)) {
      return inner.slice(0, litStart) + inner.slice(after);
    }
    const trimmedBetween = between.replace(/^[ \t]+/, "");
    return inner.slice(0, litStart) + trimmedBetween + inner.slice(next + 1);
  }

  // The part can be the only entry, and then there is no comma to remove with it.
  if (stripComments(inner) === inner) return "";
  return inner.slice(0, litStart) + inner.slice(litEnd);
}

const LAYOUT_WRITE_OPTIONS = { mode: 0o644, dirMode: 0o755 };

/**
 * @param {string} dir
 * @returns {{ dir: string, layoutPath: string, present: boolean }}
 */
function layoutFor(dir) {
  const layoutPath = join(dir, LAYOUT_RELATIVE);
  return { dir, layoutPath, present: existsSync(layoutPath) };
}

/**
 * Locate the installed gentle-pi package and the layout file this module edits.
 * An explicit `dir` or `PI_QUOTA_GENTLE_PI_DIR` is authoritative: when it holds no
 * layout file the answer is "not present" rather than a different installation.
 *
 * @param {{ dir?: string }} [options]
 * @returns {{ dir: string, layoutPath: string, present: boolean }}
 */
export function resolveGentlePiLayout(options = {}) {
  if (options.dir) return layoutFor(options.dir);
  const override = process.env.PI_QUOTA_GENTLE_PI_DIR;
  if (override) return layoutFor(override);
  for (const root of PACKAGE_ROOTS) {
    const layout = layoutFor(root);
    if (layout.present) return layout;
  }
  return layoutFor(PACKAGE_ROOTS[0]);
}

/**
 * Internal inspection that retains the read buffer and parsed allowlist so
 * `applyRailPatch` / `revertRailPatch` do not suffer a TOCTOU re-read crash.
 *
 * @param {{ layoutPath: string }} options
 * @returns {RailPatchInspection & { text: string | null, allowlist: { text: string, keyword: string, inner: string, index: number } | null }}
 */
function inspectRailPatchInternal({ layoutPath }) {
  let text;
  try {
    text = readFileSync(layoutPath, "utf-8");
  } catch (error) {
    return {
      state: "missing",
      sections: [],
      detail: `cannot read ${layoutPath}: ${reason(error)}`,
      text: null,
      allowlist: null,
    };
  }

  const allowlists = findSectionAllowlists(text);
  if (allowlists.length === 0) {
    return {
      state: "unknown",
      sections: [],
      detail: "no rail section allowlist found; refusing to guess",
      text,
      allowlist: null,
    };
  }
  if (allowlists.length > 1) {
    return {
      state: "unknown",
      sections: [],
      detail: `expected one rail section allowlist, found ${allowlists.length}`,
      text,
      allowlist: null,
    };
  }

  const allowlist = allowlists[0];
  const unsafeReason = unsafeAllowlistReason(allowlist.inner);
  if (unsafeReason) {
    return { state: "unknown", sections: [], detail: unsafeReason, text, allowlist: null };
  }

  const sections = keysOf(allowlist.inner);
  if (sections.includes(GENTLE_PI_PART)) {
    return {
      state: "patched",
      sections,
      detail: `the rail already renders "${GENTLE_PI_PART}"`,
      text,
      allowlist,
    };
  }
  return {
    state: "unpatched",
    sections,
    detail: `the rail renders: ${sections.join(", ") || "(nothing)"}`,
    text,
    allowlist,
  };
}

/**
 * @param {{ layoutPath: string }} options
 * @returns {RailPatchInspection}
 */
export function inspectRailPatch({ layoutPath }) {
  const { state, sections, detail } = inspectRailPatchInternal({ layoutPath });
  return { state, sections, detail };
}

/**
 * Append the part to the allowlist. Idempotent, atomic, and verified: the file is
 * re-read after the write and restored from the backup when the result does not
 * read back as patched.
 *
 * @param {{ layoutPath: string }} options
 * @returns {RailPatchResult}
 */
export function applyRailPatch({ layoutPath }) {
  const inspected = inspectRailPatchInternal({ layoutPath });
  if (inspected.state === "patched") {
    return { ok: true, changed: false, state: "patched", detail: inspected.detail };
  }
  if (inspected.state !== "unpatched") {
    return { ok: false, changed: false, state: inspected.state, detail: inspected.detail };
  }

  const original = inspected.text;
  const allowlist = inspected.allowlist;
  if (typeof original !== "string" || !allowlist) {
    return { ok: false, changed: false, state: "unknown", detail: "no rail section allowlist found; refusing to guess" };
  }

  const replacement = `${allowlist.keyword} sections = [${appendPart(allowlist.inner, GENTLE_PI_PART)}]`;
  const patched = original.slice(0, allowlist.index) + replacement + original.slice(allowlist.index + allowlist.text.length);

  const backupPath = `${layoutPath}${BACKUP_SUFFIX}`;
  try {
    let needsBackup = !existsSync(backupPath);
    if (!needsBackup) {
      try {
        needsBackup = readFileSync(backupPath, "utf-8") !== original;
      } catch {
        needsBackup = true;
      }
    }
    if (needsBackup) writeFileAtomically(backupPath, original, LAYOUT_WRITE_OPTIONS);
    writeFileAtomically(layoutPath, patched, LAYOUT_WRITE_OPTIONS);
  } catch (error) {
    return { ok: false, changed: false, state: "unpatched", detail: `could not write ${layoutPath}: ${reason(error)}`, backupPath };
  }

  const verified = inspectRailPatch({ layoutPath });
  if (verified.state !== "patched") {
    try {
      writeFileAtomically(layoutPath, original, LAYOUT_WRITE_OPTIONS);
    } catch {
      // The restore is best effort; the report below is the authoritative outcome.
    }
    return { ok: false, changed: true, state: verified.state, detail: `the edit did not read back as patched (${verified.detail}); restored original`, backupPath };
  }
  return { ok: true, changed: true, state: "patched", detail: `added "${GENTLE_PI_PART}" to the rail allowlist`, backupPath };
}

/**
 * Remove the part from the allowlist, restoring the original bytes for a file this
 * module patched.
 *
 * @param {{ layoutPath: string }} options
 * @returns {RailPatchResult}
 */
export function revertRailPatch({ layoutPath }) {
  const inspected = inspectRailPatchInternal({ layoutPath });
  if (inspected.state === "missing" || inspected.state === "unknown") {
    return { ok: false, changed: false, state: inspected.state, detail: inspected.detail };
  }
  if (inspected.state === "unpatched") {
    return { ok: true, changed: false, state: "unpatched", detail: `the rail already excludes "${GENTLE_PI_PART}"` };
  }

  const original = inspected.text;
  const allowlist = inspected.allowlist;
  if (typeof original !== "string" || !allowlist) {
    return { ok: false, changed: false, state: "unknown", detail: "no rail section allowlist found; refusing to guess" };
  }

  const replacement = `${allowlist.keyword} sections = [${dropPart(allowlist.inner, GENTLE_PI_PART)}]`;
  const reverted = original.slice(0, allowlist.index) + replacement + original.slice(allowlist.index + allowlist.text.length);

  const backupPath = `${layoutPath}${BACKUP_SUFFIX}`;
  try {
    writeFileAtomically(layoutPath, reverted, LAYOUT_WRITE_OPTIONS);
  } catch (error) {
    return { ok: false, changed: false, state: "patched", detail: `could not write ${layoutPath}: ${reason(error)}`, backupPath };
  }

  const verified = inspectRailPatch({ layoutPath });
  if (verified.state !== "unpatched") {
    try {
      writeFileAtomically(layoutPath, original, LAYOUT_WRITE_OPTIONS);
    } catch {
      // The restore is best effort; the report below is the authoritative outcome.
    }
    return { ok: false, changed: true, state: verified.state, detail: `the revert did not read back as unpatched (${verified.detail}); restored original`, backupPath };
  }
  try {
    if (existsSync(backupPath)) unlinkSync(backupPath);
  } catch {
    // Leaving a stale backup behind is non-fatal once the layout file is cleanly reverted.
  }
  return { ok: true, changed: true, state: "unpatched", detail: `removed "${GENTLE_PI_PART}" from the rail allowlist` };
}

/**
 * Report whether the rail renders the part, and repair it when a gentle-pi
 * update wiped the patch.
 *
 * @param {{ layoutPath: string }} options
 * @returns {RailPatchResult & { repaired: boolean }}
 */
export function ensureRailPatch({ layoutPath }) {
  const inspected = inspectRailPatch({ layoutPath });
  if (inspected.state === "patched") {
    return { repaired: false, ok: true, changed: false, state: "patched", detail: inspected.detail };
  }
  const applied = applyRailPatch({ layoutPath });
  return { ...applied, repaired: applied.changed === true };
}

/**
 * Execute a gentle-pi rail patch action ("status" | "apply" | "revert") and
 * write human-readable output via the provided writers.
 *
 * @param {string} action
 * @param {{ dir?: string, out?: (line: string) => void, err?: (line: string) => void }} [options]
 * @returns {number}
 */
export function runRailPatchAction(action, options = {}) {
  const writeOut = options.out ?? ((line) => process.stdout.write(line.endsWith("\n") ? line : `${line}\n`));
  const writeErr = options.err ?? ((line) => process.stderr.write(line.endsWith("\n") ? line : `${line}\n`));

  if (action !== "status" && action !== "apply" && action !== "revert") {
    writeErr(`unknown gentle-pi action: ${action}`);
    writeErr("expected one of: status, apply, revert");
    return 2;
  }

  const layout = resolveGentlePiLayout(options.dir ? { dir: options.dir } : {});
  if (!layout.present) {
    writeOut(options.dir ? `gentle-pi not found at ${layout.layoutPath}` : "gentle-pi: not installed");
    writeOut("nothing to do: piQuota renders its own widget without the rail");
    return 0;
  }

  writeOut(`gentle-pi: ${layout.layoutPath}`);
  if (action === "status") {
    const inspected = inspectRailPatch({ layoutPath: layout.layoutPath });
    writeOut(`rail patch: ${inspected.state} (${inspected.detail})`);
    if (inspected.state !== "patched") {
      writeOut("run `piquota gentle-pi apply` to add the rail slot");
    }
    return inspected.state === "unknown" ? 1 : 0;
  }

  const result = action === "revert"
    ? revertRailPatch({ layoutPath: layout.layoutPath })
    : applyRailPatch({ layoutPath: layout.layoutPath });
  writeOut(`rail patch: ${result.state} — ${result.detail}`);
  if (result.backupPath) writeOut(`backup: ${result.backupPath}`);
  return result.ok ? 0 : 1;
}

/**
 * @param {string[]} argv
 * @returns {number}
 */
function runCli(argv) {
  let action = "status";
  /** @type {string | undefined} */
  let dir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--revert") {
      action = "revert";
    } else if (arg === "--apply") {
      action = "apply";
    } else if (arg === "--status") {
      action = "status";
    } else if (arg === "--dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        process.stderr.write("error: --dir requires a path value\n");
        return 2;
      }
      dir = next;
      i += 1;
    } else if (arg.startsWith("--dir=")) {
      const value = arg.slice("--dir=".length);
      if (!value) {
        process.stderr.write("error: --dir requires a path value\n");
        return 2;
      }
      dir = value;
    }
  }
  return runRailPatchAction(action, { dir });
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectInvocation()) process.exit(runCli(process.argv.slice(2)));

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

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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
 * Replace JS/TS line (`// ...`) and block comments with spaces (preserving
 * newlines, string literals, and exact character offsets).
 *
 * @param {string} source
 * @returns {string}
 */
function maskComments(source) {
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (token) => {
      if (token.startsWith('"') || token.startsWith("'")) return token;
      return token.replace(/[^\n]/g, " ");
    },
  );
}

/**
 * Strip JS/TS line and block comments while keeping string literals intact.
 *
 * @param {string} source
 * @returns {string}
 */
function stripComments(source) {
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (token) => (token.startsWith('"') || token.startsWith("'") ? token : ""),
  );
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

  const trailingPattern = new RegExp(`,\\s*["']${escaped}["']`, "g");
  let lastTrailing = null;
  let match;
  while ((match = trailingPattern.exec(masked)) !== null) {
    lastTrailing = match;
  }
  if (lastTrailing) {
    return inner.slice(0, lastTrailing.index) + inner.slice(lastTrailing.index + lastTrailing[0].length);
  }

  const leading = new RegExp(`["']${escaped}["']\\s*,\\s*`).exec(masked);
  if (leading) {
    return inner.slice(0, leading.index) + inner.slice(leading.index + leading[0].length);
  }

  // The part can be the only entry, and then there is no comma to remove with it.
  const only = new RegExp(`["']${escaped}["']`).exec(masked);
  if (only) {
    if (stripComments(inner) === inner) return "";
    return inner.slice(0, only.index) + inner.slice(only.index + only[0].length);
  }
  return inner;
}

/**
 * @param {string} layoutPath
 * @param {string} text
 */
function writeAtomically(layoutPath, text) {
  const nonce = randomBytes(6).toString("hex");
  const temp = `${layoutPath}.${process.pid}.${nonce}.tmp`;
  try {
    writeFileSync(temp, text, { encoding: "utf-8", flag: "wx" });
    renameSync(temp, layoutPath);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file is either gone or unreachable; the caller reports the real failure.
    }
    throw error;
  }
}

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
 * @param {{ layoutPath: string }} options
 * @returns {RailPatchInspection}
 */
export function inspectRailPatch({ layoutPath }) {
  let text;
  try {
    text = readFileSync(layoutPath, "utf-8");
  } catch (error) {
    return { state: "missing", sections: [], detail: `cannot read ${layoutPath}: ${reason(error)}` };
  }

  const allowlists = findSectionAllowlists(text);
  if (allowlists.length === 0) {
    return { state: "unknown", sections: [], detail: "no rail section allowlist found; refusing to guess" };
  }
  if (allowlists.length > 1) {
    return { state: "unknown", sections: [], detail: `expected one rail section allowlist, found ${allowlists.length}` };
  }

  const unsafeReason = unsafeAllowlistReason(allowlists[0].inner);
  if (unsafeReason) {
    return { state: "unknown", sections: [], detail: unsafeReason };
  }

  const sections = keysOf(allowlists[0].inner);
  if (sections.includes(GENTLE_PI_PART)) {
    return { state: "patched", sections, detail: `the rail already renders "${GENTLE_PI_PART}"` };
  }
  return { state: "unpatched", sections, detail: `the rail renders: ${sections.join(", ") || "(nothing)"}` };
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
  const inspected = inspectRailPatch({ layoutPath });
  if (inspected.state === "patched") {
    return { ok: true, changed: false, state: "patched", detail: inspected.detail };
  }
  if (inspected.state !== "unpatched") {
    return { ok: false, changed: false, state: inspected.state, detail: inspected.detail };
  }

  let original;
  try {
    original = readFileSync(layoutPath, "utf-8");
  } catch (error) {
    return { ok: false, changed: false, state: "missing", detail: `cannot read ${layoutPath}: ${reason(error)}` };
  }

  const allowlist = findSectionAllowlists(original)[0];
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
    if (needsBackup) writeAtomically(backupPath, original);
    writeAtomically(layoutPath, patched);
  } catch (error) {
    return { ok: false, changed: false, state: "unpatched", detail: `could not write ${layoutPath}: ${reason(error)}`, backupPath };
  }

  const verified = inspectRailPatch({ layoutPath });
  if (verified.state !== "patched") {
    try {
      writeAtomically(layoutPath, readFileSync(backupPath, "utf-8"));
    } catch {
      // The restore is best effort; the report below is the authoritative outcome.
    }
    return { ok: false, changed: true, state: verified.state, detail: `the edit did not read back as patched (${verified.detail}); restored from backup`, backupPath };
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
  const inspected = inspectRailPatch({ layoutPath });
  if (inspected.state === "missing" || inspected.state === "unknown") {
    return { ok: false, changed: false, state: inspected.state, detail: inspected.detail };
  }
  if (inspected.state === "unpatched") {
    return { ok: true, changed: false, state: "unpatched", detail: `the rail already excludes "${GENTLE_PI_PART}"` };
  }

  let original;
  try {
    original = readFileSync(layoutPath, "utf-8");
  } catch (error) {
    return { ok: false, changed: false, state: "missing", detail: `cannot read ${layoutPath}: ${reason(error)}` };
  }

  const allowlist = findSectionAllowlists(original)[0];
  const replacement = `${allowlist.keyword} sections = [${dropPart(allowlist.inner, GENTLE_PI_PART)}]`;
  const reverted = original.slice(0, allowlist.index) + replacement + original.slice(allowlist.index + allowlist.text.length);

  const backupPath = `${layoutPath}${BACKUP_SUFFIX}`;
  try {
    writeAtomically(layoutPath, reverted);
  } catch (error) {
    return { ok: false, changed: false, state: "patched", detail: `could not write ${layoutPath}: ${reason(error)}`, backupPath };
  }

  const verified = inspectRailPatch({ layoutPath });
  if (verified.state !== "unpatched") {
    try {
      writeAtomically(layoutPath, readFileSync(backupPath, "utf-8"));
    } catch {
      // The restore is best effort; the report below is the authoritative outcome.
    }
    return { ok: false, changed: true, state: verified.state, detail: `the revert did not read back as unpatched (${verified.detail}); restored from backup`, backupPath };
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
  const action = argv.includes("--revert") ? "revert" : argv.includes("--apply") ? "apply" : "status";
  const dirIndex = argv.indexOf("--dir");
  const dir = dirIndex >= 0 ? argv[dirIndex + 1] : undefined;
  return runRailPatchAction(action, { dir });
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) process.exit(runCli(process.argv.slice(2)));

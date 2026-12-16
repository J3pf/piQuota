/**
 * Shared read-only SQLite helpers for browser cookie and history databases.
 *
 * Centralizes lazy `node:sqlite` loading, private temp-copy creation with
 * restrictive `0o600` permissions (including `-wal`/`-shm` sidecars),
 * symlink/UID-safe stale temp-dir sweeping, and cooperative signal cleanup
 * that never hijacks `SIGINT`/`SIGTERM` from a host process (`--watch`, MCP).
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { chmod, copyFile, mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
/** @type {typeof import("node:sqlite").DatabaseSync | null | undefined} */
let cachedDatabaseSync;

const STALE_TEMP_AGE_MS = 60 * 60 * 1000;
/** @type {Set<string>} */
const sweptPrefixes = new Set();

/**
 * Lazily load `DatabaseSync` from `node:sqlite` so Node 20.x can import
 * browser modules without throwing `ERR_UNKNOWN_BUILTIN_MODULE`.
 *
 * @returns {typeof import("node:sqlite").DatabaseSync | null}
 */
export function loadDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    cachedDatabaseSync = require("node:sqlite").DatabaseSync ?? null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

/**
 * Whether `node:sqlite` is available in the current Node.js runtime.
 *
 * @returns {boolean}
 */
export function isSqliteAvailable() {
  return loadDatabaseSync() !== null;
}

/**
 * Open a copied SQLite database handle read-only, falling back to default
 * mode on runtimes or WAL snapshots where `{ readOnly: true }` cannot open.
 *
 * @param {typeof import("node:sqlite").DatabaseSync} DatabaseSync
 * @param {string} dbPath
 * @returns {InstanceType<typeof import("node:sqlite").DatabaseSync>}
 */
export function openSqliteReadOnly(DatabaseSync, dbPath) {
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return new DatabaseSync(dbPath);
  }
}

/** @type {Set<() => void>} */
const activeCleanups = new Set();
let signalHandlersAttached = false;

function runActiveCleanups() {
  for (const fn of [...activeCleanups]) {
    try {
      fn();
    } catch {
      // Best-effort cleanup.
    }
  }
  activeCleanups.clear();
  detachSignalHandlers();
}

/**
 * Cooperative signal cleanup: `process.once` removes this handler before
 * invoking it, so `process.listenerCount(signal) === 0` means no host handler
 * (`--watch`, `piquota mcp`, etc.) owns the signal and exiting with the
 * conventional signal status is safe. When another listener owns the signal,
 * clean up temp dirs and yield control back to it.
 *
 * @param {"SIGINT" | "SIGTERM"} signal
 * @param {number} exitCode
 */
function onCleanupSignal(signal, exitCode) {
  runActiveCleanups();
  if (typeof process !== "undefined" && process.listenerCount(signal) === 0) {
    process.exit(exitCode);
  }
}

function onSqliteSigInt() {
  onCleanupSignal("SIGINT", 130);
}

function onSqliteSigTerm() {
  onCleanupSignal("SIGTERM", 143);
}

function attachSignalHandlers() {
  if (signalHandlersAttached || typeof process === "undefined" || typeof process.on !== "function") return;
  signalHandlersAttached = true;
  process.once("exit", runActiveCleanups);
  process.once("SIGINT", onSqliteSigInt);
  process.once("SIGTERM", onSqliteSigTerm);
}

function detachSignalHandlers() {
  if (!signalHandlersAttached || typeof process === "undefined" || typeof process.off !== "function") return;
  signalHandlersAttached = false;
  process.off("exit", runActiveCleanups);
  process.off("SIGINT", onSqliteSigInt);
  process.off("SIGTERM", onSqliteSigTerm);
}

/**
 * Best-effort sweep of abandoned temp directories matching `prefix`.
 *
 * Guards against symlink attacks and shared-`/tmp` cross-user deletion by
 * checking `lstatSync` (`!isSymbolicLink() && isDirectory()`) and matching
 * `st.uid === process.getuid()` when available.
 *
 * @param {string} prefix
 * @param {{ baseDir?: string, maxAgeMs?: number, force?: boolean, now?: number }} [options]
 */
export function sweepStaleTempDirs(prefix, options = {}) {
  const force = options.force === true || options.baseDir !== undefined;
  if (!force) {
    if (sweptPrefixes.has(prefix)) return;
    sweptPrefixes.add(prefix);
  }
  try {
    const now = options.now ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? STALE_TEMP_AGE_MS;
    const cutoff = now - maxAgeMs;
    const base = options.baseDir ?? tmpdir();
    const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.name.startsWith(prefix)) continue;
      const fullPath = join(base, entry.name);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (currentUid !== null && st.uid !== currentUid) continue;
        if (st.mtimeMs < cutoff) {
          rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {
        // Best-effort stale cleanup.
      }
    }
  } catch {
    // Best-effort stale cleanup.
  }
}

/**
 * @param {string} filePath
 */
function chmodBestEffortSync(filePath) {
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on filesystems without POSIX modes.
  }
}

/**
 * @param {string} filePath
 * @returns {Promise<void>}
 */
async function chmodBestEffortAsync(filePath) {
  try {
    await chmod(filePath, 0o600);
  } catch {
    // Best-effort on filesystems without POSIX modes.
  }
}

/**
 * Register a temp directory for automatic cleanup on process exit/signal.
 *
 * @param {string} dir
 * @returns {() => void}
 */
function registerTempCleanup(dir) {
  const cleanupFn = () => {
    activeCleanups.delete(cleanupFn);
    if (activeCleanups.size === 0) detachSignalHandlers();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  };
  activeCleanups.add(cleanupFn);
  attachSignalHandlers();
  return cleanupFn;
}

/**
 * Copy a SQLite database (plus optional `-wal`/`-shm` sidecars) to a private
 * temp directory with `0o600` file permissions so the browser's own file is
 * never opened or locked in place.
 *
 * @param {string} dbPath
 * @param {{ prefix: string, filename: string }} options
 * @returns {{ dir: string, db: string, cleanup: () => void }}
 */
export function copySqliteDb(dbPath, options) {
  sweepStaleTempDirs(options.prefix);
  const dir = mkdtempSync(join(tmpdir(), options.prefix));
  const target = join(dir, options.filename);
  const cleanupFn = registerTempCleanup(dir);

  try {
    copyFileSync(dbPath, target);
    chmodBestEffortSync(target);
  } catch (error) {
    cleanupFn();
    throw error;
  }

  for (const suffix of ["-wal", "-shm"]) {
    const source = `${dbPath}${suffix}`;
    if (existsSync(source)) {
      const dst = `${target}${suffix}`;
      try {
        copyFileSync(source, dst);
        chmodBestEffortSync(dst);
      } catch {
        // A locked or vanished sidecar is not fatal: the main database copy is usually enough.
      }
    }
  }

  return {
    dir,
    db: target,
    cleanup: cleanupFn,
  };
}

/**
 * Asynchronous counterpart to `copySqliteDb` using `fs.promises.copyFile` so
 * copying large browser databases does not stall the event loop.
 *
 * @param {string} dbPath
 * @param {{ prefix: string, filename: string }} options
 * @returns {Promise<{ dir: string, db: string, cleanup: () => void }>}
 */
export async function copySqliteDbAsync(dbPath, options) {
  sweepStaleTempDirs(options.prefix);
  const dir = await mkdtemp(join(tmpdir(), options.prefix));
  const target = join(dir, options.filename);
  const cleanupFn = registerTempCleanup(dir);

  try {
    await copyFile(dbPath, target);
    await chmodBestEffortAsync(target);
  } catch (error) {
    cleanupFn();
    throw error;
  }

  for (const suffix of ["-wal", "-shm"]) {
    const source = `${dbPath}${suffix}`;
    const dst = `${target}${suffix}`;
    try {
      await copyFile(source, dst);
      await chmodBestEffortAsync(dst);
    } catch {
      // Missing, locked or vanished sidecar is not fatal.
    }
  }

  return {
    dir,
    db: target,
    cleanup: cleanupFn,
  };
}

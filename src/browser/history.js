/**
 * Read-only Firefox history lookup.
 *
 * Needed because opencode.ai serves the workspace app only at
 * `/workspace/<id>/...`: there is no listing page at `/workspace` (it answers
 * 404 even when authenticated), so the id has to be observed. Firefox records
 * the URL the OAuth flow lands on, which makes its history the reliable source.
 *
 * Read-only: `places.sqlite` (with `-wal`/`-shm`) is copied to a private temp
 * directory and opened there. Only URLs are read, and query strings are never
 * returned to callers.
 */

import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { firefoxRoots, parseFirefoxProfiles } from "./cookies.js";

const require = createRequire(import.meta.url);
let cachedDatabaseSync;

/**
 * Lazily load `DatabaseSync` from `node:sqlite` so Node 20.x can import this
 * module without throwing `ERR_UNKNOWN_BUILTIN_MODULE`.
 *
 * @returns {typeof import("node:sqlite").DatabaseSync | null}
 */
function loadDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    cachedDatabaseSync = require("node:sqlite").DatabaseSync ?? null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

const STALE_TEMP_AGE_MS = 60 * 60 * 1000;
let sweptStaleHistoryDirs = false;

/**
 * @param {{ home?: string, usersRoot?: string, platform?: string }} [options]
 * @returns {Array<{ profile: string, path: string }>}
 */
export function discoverHistoryStores(options = {}) {
  /** @type {Array<{ profile: string, path: string }>} */
  const stores = [];
  for (const root of firefoxRoots(options)) {
    for (const profile of parseFirefoxProfiles(root)) {
      const path = join(profile.dir, "places.sqlite");
      if (!existsSync(path)) continue;
      const platformPrefix = root.includes("Application Support")
        ? "mac"
        : root.endsWith("Firefox")
          ? "windows"
          : "linux";
      stores.push({ profile: `${platformPrefix}:${profile.label}`, path });
    }
  }
  return stores;
}

/**
 * Strip the query string so no token can leak through a URL.
 *
 * @param {string} url
 * @returns {string}
 */
export function pathOnly(url) {
  try {
    const parsed = new URL(url);
    return parsed.pathname;
  } catch {
    return String(url).split("?")[0];
  }
}

/**
 * Extract workspace ids from a list of URLs, most recent first.
 *
 * @param {string[]} urls
 * @returns {string[]}
 */
export function extractWorkspaceIds(urls) {
  /** @type {string[]} */
  const ids = [];
  const ignored = new Set(["settings", "usage", "go", "keys", "members", "billing", "new", "login", "auth"]);
  for (const url of urls) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.hostname.toLowerCase() !== "opencode.ai") continue;
    const match = parsed.pathname.match(/\/(?:workspace|console)\/([A-Za-z0-9_-]{4,})/);
    if (!match) continue;
    if (ignored.has(match[1])) continue;
    if (!ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

const activeHistoryCleanups = new Set();
let signalHandlersAttached = false;

function runHistoryCleanups() {
  for (const fn of [...activeHistoryCleanups]) {
    try { fn(); } catch {}
  }
  activeHistoryCleanups.clear();
  detachSignalHandlers();
}

function onHistorySigInt() {
  runHistoryCleanups();
  process.exit(130);
}

function onHistorySigTerm() {
  runHistoryCleanups();
  process.exit(143);
}

function attachSignalHandlers() {
  if (signalHandlersAttached || typeof process === "undefined" || typeof process.on !== "function") return;
  signalHandlersAttached = true;
  process.once("exit", runHistoryCleanups);
  process.once("SIGINT", onHistorySigInt);
  process.once("SIGTERM", onHistorySigTerm);
}

function detachSignalHandlers() {
  if (!signalHandlersAttached || typeof process === "undefined" || typeof process.off !== "function") return;
  signalHandlersAttached = false;
  process.off("exit", runHistoryCleanups);
  process.off("SIGINT", onHistorySigInt);
  process.off("SIGTERM", onHistorySigTerm);
}

function sweepStaleHistoryTempDirs() {
  if (sweptStaleHistoryDirs) return;
  sweptStaleHistoryDirs = true;
  try {
    const cutoff = Date.now() - STALE_TEMP_AGE_MS;
    const base = tmpdir();
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("pi-quota-history-")) continue;
      const fullPath = join(base, entry.name);
      try {
        if (statSync(fullPath).mtimeMs < cutoff) {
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

const WORKSPACE_URL_LIKES = ["%opencode.ai/workspace/%", "%opencode.ai/console/%"];

/**
 * Execute a visited-URL query on an open Firefox `places.sqlite` handle.
 *
 * @param {any} database
 * @param {{ urlLike?: string, urlLikes?: string[], limit?: number }} query
 * @returns {string[]}
 */
function queryVisitedUrls(database, query) {
  const limit = query.limit ?? 50;
  const likes = Array.isArray(query.urlLikes) && query.urlLikes.length > 0
    ? query.urlLikes
    : query.urlLike
      ? [query.urlLike]
      : [];
  if (likes.length === 0) return [];
  const where = likes.map(() => "url like ?").join(" or ");
  const rows = database
    .prepare(`select url from moz_places where (${where}) order by last_visit_date desc limit ?`)
    .all(...likes, limit);
  return /** @type {Array<{ url: string }>} */ (rows).map((row) => row.url).filter(Boolean);
}

/**
 * Query one history database synchronously.
 *
 * @param {string} dbPath
 * @param {{ urlLike?: string, urlLikes?: string[], limit?: number }} query
 * @returns {string[]}
 */
export function readVisitedUrls(dbPath, query) {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return [];

  sweepStaleHistoryTempDirs();
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-history-"));
  const target = join(dir, "places.sqlite");
  const cleanupFn = () => {
    activeHistoryCleanups.delete(cleanupFn);
    if (activeHistoryCleanups.size === 0) detachSignalHandlers();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  };
  activeHistoryCleanups.add(cleanupFn);
  attachSignalHandlers();

  try {
    copyFileSync(dbPath, target);
    for (const suffix of ["-wal", "-shm"]) {
      const source = `${dbPath}${suffix}`;
      if (existsSync(source)) {
        try {
          copyFileSync(source, `${target}${suffix}`);
        } catch {
          // A locked or vanished sidecar is not fatal.
        }
      }
    }
    let database;
    try {
      database = new DatabaseSync(target, { readOnly: true });
    } catch {
      database = new DatabaseSync(target);
    }
    try {
      return queryVisitedUrls(database, query);
    } finally {
      try {
        database.close();
      } catch {
        // Ignore.
      }
    }
  } catch {
    return [];
  } finally {
    cleanupFn();
  }
}

/**
 * Query one history database asynchronously using non-blocking file copies so
 * large `places.sqlite` files do not stall sibling HTTP providers.
 *
 * @param {string} dbPath
 * @param {{ urlLike?: string, urlLikes?: string[], limit?: number }} query
 * @returns {Promise<string[]>}
 */
export async function readVisitedUrlsAsync(dbPath, query) {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return [];

  sweepStaleHistoryTempDirs();
  const dir = await mkdtemp(join(tmpdir(), "pi-quota-history-"));
  const target = join(dir, "places.sqlite");
  const cleanupFn = () => {
    activeHistoryCleanups.delete(cleanupFn);
    if (activeHistoryCleanups.size === 0) detachSignalHandlers();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  };
  activeHistoryCleanups.add(cleanupFn);
  attachSignalHandlers();

  try {
    await copyFile(dbPath, target);
    for (const suffix of ["-wal", "-shm"]) {
      const source = `${dbPath}${suffix}`;
      try {
        await copyFile(source, `${target}${suffix}`);
      } catch {
        // A missing, locked or vanished sidecar is not fatal.
      }
    }
    let database;
    try {
      database = new DatabaseSync(target, { readOnly: true });
    } catch {
      database = new DatabaseSync(target);
    }
    try {
      return queryVisitedUrls(database, query);
    } finally {
      try {
        database.close();
      } catch {
        // Ignore.
      }
    }
  } catch {
    return [];
  } finally {
    cleanupFn();
  }
}

/**
 * Find recently visited workspace ids, newest first.
 *
 * @param {{
 *   stores?: Array<{ profile: string, path: string }>,
 *   home?: string,
 *   usersRoot?: string,
 *   platform?: string,
 * }} [options]
 * @returns {{ ids: string[], profile: string | null, scanned: number }}
 */
export function findRecentWorkspaceIds(options = {}) {
  const stores = options.stores ?? discoverHistoryStores(options);
  let scanned = 0;
  for (const store of stores) {
    scanned += 1;
    const urls = readVisitedUrls(store.path, { urlLikes: WORKSPACE_URL_LIKES, limit: 100 });
    const ids = extractWorkspaceIds(urls);
    if (ids.length > 0) return { ids, profile: store.profile, scanned };
  }
  return { ids: [], profile: null, scanned };
}

/**
 * Asynchronous counterpart to `findRecentWorkspaceIds` using non-blocking DB
 * copies so large `places.sqlite` stores do not block the event loop.
 *
 * @param {{
 *   stores?: Array<{ profile: string, path: string }>,
 *   home?: string,
 *   usersRoot?: string,
 *   platform?: string,
 * }} [options]
 * @returns {Promise<{ ids: string[], profile: string | null, scanned: number }>}
 */
export async function findRecentWorkspaceIdsAsync(options = {}) {
  const stores = options.stores ?? discoverHistoryStores(options);
  let scanned = 0;
  for (const store of stores) {
    scanned += 1;
    const urls = await readVisitedUrlsAsync(store.path, { urlLikes: WORKSPACE_URL_LIKES, limit: 100 });
    const ids = extractWorkspaceIds(urls);
    if (ids.length > 0) return { ids, profile: store.profile, scanned };
  }
  return { ids: [], profile: null, scanned };
}

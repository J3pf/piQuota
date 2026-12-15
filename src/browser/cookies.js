/**
 * Read-only browser cookie access.
 *
 * Only used to obtain the opencode.ai session cookie that Pi does not store.
 * Guarantees:
 *   - the browser database is never opened in place: it is copied to a private
 *     temporary directory (including `-wal`/`-shm`) and opened read-only there;
 *   - cookie values are returned to the caller but never logged, printed or
 *     written to the cache;
 *   - Chromium cookie databases are copied before read-only access; Linux OSCrypt
 *     values are decrypted in memory, while unsupported platform encryption is
 *     reported instead of guessed.
 */

import { execFileSync } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { copyFile, mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runCommandAsync } from "../exec.js";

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

/**
 * Whether `node:sqlite` is available in the current Node.js runtime.
 *
 * @returns {boolean}
 */
export function isSqliteAvailable() {
  return loadDatabaseSync() !== null;
}

const WINDOWS_USERS_ROOT = "/mnt/c/Users";
const STALE_TEMP_AGE_MS = 60 * 60 * 1000;
let sweptStaleCookieDirs = false;

/**
 * @typedef {Object} CookieStore
 * @property {"firefox" | "chromium"} browser
 * @property {string} path              Path to the cookie database.
 * @property {string} profile           Human profile label.
 * @property {"plaintext" | "encrypted" | "unknown"} readability
 * @property {string} [note]
 * @property {string} [app]
 * @property {boolean} [deferredInspection]
 */

/**
 * Firefox roots: ~/.mozilla/firefox, plus native Windows %APPDATA% profiles,
 * plus every Windows profile reachable from WSL.
 *
 * @param {{ home?: string, appData?: string, usersRoot?: string, platform?: string }} [options]
 * @returns {string[]}
 */
export function firefoxRoots(options = {}) {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  /** @type {string[]} */
  const roots = [];

  if (platform === "win32") {
    // Windows keeps profiles under %APPDATA%\Mozilla\Firefox, not ~/.mozilla/firefox.
    const appData = options.appData ?? env.APPDATA ?? join(home, "AppData", "Roaming");
    roots.push(join(appData, "Mozilla", "Firefox"));
  } else if (platform === "darwin") {
    roots.push(join(home, "Library", "Application Support", "Firefox"));
  } else {
    roots.push(
      join(home, ".mozilla", "firefox"),
      join(home, ".config", "mozilla", "firefox"),
      join(home, "Library", "Application Support", "Firefox"),
    );
    const explicitXdg = options.env && options.env !== process.env ? options.env.XDG_CONFIG_HOME : undefined;
    const xdgConfigHome = explicitXdg || (options.home ? undefined : env.XDG_CONFIG_HOME);
    if (xdgConfigHome) {
      roots.push(join(xdgConfigHome, "mozilla", "firefox"));
    }
    const usersRoot = options.usersRoot ?? WINDOWS_USERS_ROOT;
    if (existsSync(usersRoot)) {
      let entries = [];
      try {
        entries = readdirSync(usersRoot, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (["Default", "Default User", "All Users", "Public"].includes(entry.name)) continue;
        roots.push(join(usersRoot, entry.name, "AppData", "Roaming", "Mozilla", "Firefox"));
      }
    }
  }
  const seen = new Set();
  /** @type {string[]} */
  const uniqueRoots = [];
  for (const root of roots) {
    const resolved = resolve(root);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (existsSync(join(resolved, "profiles.ini"))) {
      uniqueRoots.push(resolved);
    }
  }
  return uniqueRoots;
}

/**
 * Parse `profiles.ini` for profile directories.
 *
 * @param {string} root
 * @returns {Array<{ label: string, dir: string, isDefault: boolean }>}
 */
export function parseFirefoxProfiles(root) {
  let text;
  try {
    text = readFileSync(join(root, "profiles.ini"), "utf-8");
  } catch {
    return [];
  }

  /** @type {Array<{ label: string, dir: string, isDefault: boolean, relative: boolean }>} */
  const profiles = [];
  let current = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      if (current) profiles.push(current);
      current = { label: line.replace(/[[\]]/g, ""), dir: "", isDefault: false, relative: true };
      continue;
    }
    if (!current) continue;
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    const value = line.slice(equals + 1).trim();
    if (key === "Path") current.dir = value;
    if (key === "IsRelative") current.relative = value !== "0";
    if (key === "Default") current.isDefault = value === "1";
  }
  if (current) profiles.push(current);

  return profiles
    .filter((profile) => profile.dir)
    .map((profile) => ({
      label: profile.label,
      isDefault: profile.isDefault,
      dir: profile.relative ? join(root, profile.dir) : profile.dir,
    }))
    .filter((profile) => existsSync(join(profile.dir, "cookies.sqlite")))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

/**
 * Every readable cookie store, most readable first.
 *
 * @param {{ home?: string, usersRoot?: string, platform?: string, env?: Record<string, string | undefined>, secretTool?: (args: string[]) => string | null, sqliteAvailable?: boolean }} [options]
 * @returns {CookieStore[]}
 */
export function discoverCookieStores(options = {}) {
  const sqliteAvailable = options.sqliteAvailable ?? isSqliteAvailable();
  /** @type {CookieStore[]} */
  const stores = [];
  for (const root of firefoxRoots(options)) {
    for (const profile of parseFirefoxProfiles(root)) {
      let platformPrefix = "linux";
      if (root.includes("Application Support")) platformPrefix = "mac";
      else if (root.endsWith("Firefox")) platformPrefix = "windows";
      stores.push({
        browser: "firefox",
        path: join(profile.dir, "cookies.sqlite"),
        profile: `${platformPrefix}:${profile.label}${profile.isDefault ? " (default)" : ""}`,
        readability: sqliteAvailable ? "plaintext" : "unknown",
        ...(sqliteAvailable ? {} : { note: "node:sqlite requires Node >= 22.5 to read Firefox cookie stores" }),
      });
    }
  }

  const platform = options.platform ?? process.platform;
  if (platform !== "win32" && platform !== "darwin") {
    for (const store of linuxChromiumStores(options)) stores.push(store);
  }

  // Chromium on Windows encrypts values with DPAPI; surface it so the user gets
  // an explanation instead of a silent failure.
  for (const userRoot of windowsChromiumRoots(options)) {
    for (const browserName of ["Google/Chrome", "Microsoft/Edge", "BraveSoftware/Brave-Browser"]) {
      const base = join(userRoot, browserName, "User Data");
      if (!existsSync(base)) continue;
      for (const profile of ["Default", "Profile 1", "Profile 2"]) {
        const db = join(base, profile, "Network", "Cookies");
        if (!existsSync(db)) continue;
        stores.push({
          browser: "chromium",
          path: db,
          profile: `windows:${browserName.split("/").pop()}/${profile}`,
          readability: "encrypted",
          note: "Chromium on Windows encrypts cookies with DPAPI, which is not available from WSL. Use Firefox for opencode.ai.",
        });
      }
    }
  }

  return stores;
}

const LINUX_CHROMIUM_BROWSERS = [
  { directory: "google-chrome", label: "Google Chrome", app: "chrome" },
  { directory: "google-chrome-beta", label: "Google Chrome Beta", app: "chrome" },
  { directory: "google-chrome-unstable", label: "Google Chrome Unstable", app: "chrome" },
  { directory: "chromium", label: "Chromium", app: "chromium" },
  { directory: "microsoft-edge", label: "Microsoft Edge", app: "microsoft-edge" },
  { directory: "microsoft-edge-dev", label: "Microsoft Edge Dev", app: "microsoft-edge" },
  { directory: "BraveSoftware/Brave-Browser", label: "Brave", app: "brave" },
];

/**
 * @param {{ home?: string, env?: Record<string, string | undefined>, secretTool?: (args: string[]) => string | null }} [options]
 * @returns {CookieStore[]}
 */
function linuxChromiumStores(options = {}) {
  const sqliteAvailable = options.sqliteAvailable ?? isSqliteAvailable();
  const inspectEagerly = options.inspectReadability === true;
  const env = options.env ?? process.env;
  const explicitXdg = options.env && options.env !== process.env ? options.env.XDG_CONFIG_HOME : undefined;
  const configRoot =
    explicitXdg || (options.home ? join(options.home, ".config") : (env.XDG_CONFIG_HOME || join(homedir(), ".config")));
  /** @type {CookieStore[]} */
  const stores = [];
  const seen = new Set();

  for (const browser of LINUX_CHROMIUM_BROWSERS) {
    const browserDir = join(configRoot, browser.directory);
    if (!existsSync(browserDir)) continue;
    const profiles = ["Default"];
    try {
      profiles.push(...readdirSync(browserDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith("Profile "))
        .map((entry) => entry.name));
    } catch {
      // A browser directory may disappear while discovery is running.
    }

    for (const profile of profiles) {
      for (const relative of [join(profile, "Network", "Cookies"), join(profile, "Cookies")]) {
        const dbPath = join(browserDir, relative);
        if (seen.has(dbPath) || !existsSync(dbPath)) continue;
        seen.add(dbPath);
        if (!sqliteAvailable) {
          stores.push({
            browser: "chromium",
            path: dbPath,
            profile: `linux:${browser.label}/${profile}`,
            app: browser.app,
            readability: "unknown",
            note: "node:sqlite requires Node >= 22.5 to inspect Chromium cookie stores.",
          });
          continue;
        }
        const status = inspectEagerly
          ? chromiumStoreReadability(dbPath, browser.app, options)
          : { readability: /** @type {"plaintext"} */ ("plaintext"), deferredInspection: true };
        stores.push({
          browser: "chromium",
          path: dbPath,
          profile: `linux:${browser.label}/${profile}`,
          app: browser.app,
          ...status,
        });
      }
    }
  }
  return stores;
}

/**
 * @param {{ usersRoot?: string, platform?: string }} [options]
 * @returns {string[]}
 */
function windowsChromiumRoots(options = {}) {
  if ((options.platform ?? process.platform) === "win32") return [];
  const usersRoot = options.usersRoot ?? WINDOWS_USERS_ROOT;
  if (!existsSync(usersRoot)) return [];
  /** @type {string[]} */
  const roots = [];
  try {
    for (const entry of readdirSync(usersRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (["Default", "Default User", "All Users", "Public"].includes(entry.name)) continue;
      roots.push(join(usersRoot, entry.name, "AppData", "Local"));
    }
  } catch {
    return [];
  }
  return roots;
}

const secretStoragePasswords = new Map();

/**
 * Look up the Linux Chromium Safe Storage password without exposing it outside
 * this process. Both common Secret Service attributes are attempted.
 *
 * @param {string} app
 * @param {{ secretTool?: (args: string[]) => string | null }} [options]
 * @returns {string | null}
 */
function linuxChromiumPassword(app, options = {}) {
  const candidates = [app];
  if (app !== "chromium") candidates.push("chromium");
  if (app !== "chrome") candidates.push("chrome");

  if (typeof options.secretTool === "function") {
    for (const candidate of candidates) {
      for (const args of [
        ["lookup", "application", candidate],
        ["lookup", "service", `${candidate} Safe Storage`],
      ]) {
        try {
          const value = options.secretTool(args)?.replace(/[\r\n]+$/, "");
          if (value) return value;
        } catch {
          // Try the alternate Secret Service attribute.
        }
      }
    }
    return null;
  }
  if (secretStoragePasswords.has(app)) return secretStoragePasswords.get(app);
  if (secretStoragePasswords.has("__unavailable__")) return null;

  let password = null;
  for (const candidate of candidates) {
    if (secretStoragePasswords.has(candidate)) {
      const cached = secretStoragePasswords.get(candidate);
      if (cached) {
        password = cached;
        break;
      }
      continue;
    }
    let candidatePassword = null;
    let serviceUnavailable = false;
    for (const args of [
      ["lookup", "application", candidate],
      ["lookup", "service", `${candidate} Safe Storage`],
    ]) {
      try {
        const value = execFileSync("secret-tool", args, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 2000,
        }).replace(/[\r\n]+$/, "");
        if (value.length > 0) {
          candidatePassword = value;
          break;
        }
      } catch (error) {
        // Missing secret-tool or timed-out D-Bus Secret Service should not block
        // every subsequent candidate lookup for another 2s each.
        if (error?.code === "ENOENT" || error?.code === "ETIMEDOUT" || error?.signal === "SIGTERM") {
          serviceUnavailable = true;
          break;
        }
      }
    }
    secretStoragePasswords.set(candidate, candidatePassword);
    if (candidatePassword) {
      password = candidatePassword;
      break;
    }
    if (serviceUnavailable) {
      secretStoragePasswords.set("__unavailable__", null);
      break;
    }
  }
  secretStoragePasswords.set(app, password);
  return password;
}

/**
 * Asynchronous counterpart to `linuxChromiumPassword` so Secret Service
 * lookups do not block the event loop during parallel provider polling.
 *
 * @param {string} app
 * @param {{ secretTool?: (args: string[]) => string | null }} [options]
 * @returns {Promise<string | null>}
 */
async function linuxChromiumPasswordAsync(app, options = {}) {
  if (typeof options.secretTool === "function") {
    return linuxChromiumPassword(app, options);
  }
  if (secretStoragePasswords.has(app)) return secretStoragePasswords.get(app);
  if (secretStoragePasswords.has("__unavailable__")) return null;

  const candidates = [app];
  if (app !== "chromium") candidates.push("chromium");
  if (app !== "chrome") candidates.push("chrome");

  let password = null;
  for (const candidate of candidates) {
    if (secretStoragePasswords.has(candidate)) {
      const cached = secretStoragePasswords.get(candidate);
      if (cached) {
        password = cached;
        break;
      }
      continue;
    }
    let candidatePassword = null;
    let serviceUnavailable = false;
    for (const args of [
      ["lookup", "application", candidate],
      ["lookup", "service", `${candidate} Safe Storage`],
    ]) {
      const outcome = await runCommandAsync("secret-tool", args, { timeoutMs: 2000 });
      if (outcome.status === 0) {
        const value = outcome.stdout.replace(/[\r\n]+$/, "");
        if (value.length > 0) {
          candidatePassword = value;
          break;
        }
      } else if (outcome.timedOut || (outcome.error && /ENOENT|ETIMEDOUT|timed out/i.test(outcome.error))) {
        serviceUnavailable = true;
        break;
      }
    }
    secretStoragePasswords.set(candidate, candidatePassword);
    if (candidatePassword) {
      password = candidatePassword;
      break;
    }
    if (serviceUnavailable) {
      secretStoragePasswords.set("__unavailable__", null);
      break;
    }
  }
  secretStoragePasswords.set(app, password);
  return password;
}

/**
 * @param {Buffer} bytes
 * @returns {boolean}
 */
function hasKnownCookiePrefix(bytes) {
  return bytes.subarray(0, 6).toString("ascii").startsWith("Fe26.2")
    || bytes.subarray(0, 3).toString("ascii") === "st_";
}

/**
 * @param {Buffer} decrypted
 * @param {string | undefined} host
 * @returns {boolean}
 */
function hasHostDigestPrefix(decrypted, host) {
  if (decrypted.length <= 32) return false;
  const prefix = decrypted.subarray(0, 32);
  if (typeof host === "string" && host.length > 0) {
    const bare = host.replace(/^\./, "");
    for (const candidate of [host, bare, `.${bare}`]) {
      if (prefix.equals(createHash("sha256").update(candidate).digest())) {
        return true;
      }
    }
  }
  // Even without a known host string, Chromium 130+ (meta version >= 24)
  // prepends a 32-byte SHA-256 digest to both v10 and v11 values.
  const rest = decrypted.subarray(32);
  return !isPrintableAscii(prefix) && (hasKnownCookiePrefix(rest) || isPrintableAscii(rest));
}

/** @type {Map<string, Buffer>} */
const pbkdf2KeyCache = new Map();

/**
 * Decrypt a Linux Chromium OSCrypt cookie value. The `password` option allows
 * callers/tests to supply an already-resolved Safe Storage password.
 *
 * @param {Buffer | Uint8Array} encryptedValue
 * @param {{ app?: string, host?: string, metaVersion?: number | null, password?: string | null, secretTool?: (args: string[]) => string | null }} [options]
 * @returns {string | null}
 */
export function decryptLinuxChromiumCookie(encryptedValue, options = {}) {
  const encrypted = Buffer.from(encryptedValue);
  const version = encrypted.subarray(0, 3).toString("ascii");
  if ((version !== "v10" && version !== "v11") || encrypted.length <= 3) return null;

  let password;
  if (version === "v10") password = "peanuts";
  else if (Object.hasOwn(options, "password")) password = options.password;
  else password = linuxChromiumPassword(options.app ?? "chromium", options);
  if (typeof password !== "string" || password.length === 0) return null;

  try {
    let key = pbkdf2KeyCache.get(password);
    if (!key) {
      key = pbkdf2Sync(password, "saltysalt", 1, 16, "sha1");
      pbkdf2KeyCache.set(password, key);
    }
    const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    const decrypted = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]);
    let payload = decrypted;
    const hasMetaDigest = typeof options.metaVersion === "number" && options.metaVersion >= 24 && decrypted.length > 32;
    if (hasMetaDigest || hasHostDigestPrefix(decrypted, options.host)) {
      payload = decrypted.subarray(32);
    }
    if (payload.length === 0) return null;
    if (!hasKnownCookiePrefix(payload) && !isPrintableAscii(payload)) return null;
    return payload.toString("utf8");
  } catch {
    return null;
  }
}

/** @param {Buffer} bytes */
function isPrintableAscii(bytes) {
  return bytes.length > 0 && bytes.every((byte) => byte >= 0x20 && byte <= 0x7e);
}

/** @type {Map<string, { mtimeMs: number, size: number, walMtimeMs: number, walSize: number, status: { readability: "plaintext" | "encrypted" | "unknown", note?: string } }>} */
const readabilityCache = new Map();

const CHROMIUM_ENCRYPTED_NOTE =
  "Chromium OSCrypt cookies need a supported v10 value or an unlocked Secret Service Safe Storage entry for this browser.";
const CHROMIUM_UNREADABLE_NOTE =
  "Chromium cookie database could not be inspected; its encrypted values may require the browser's Secret Service Safe Storage entry.";

/**
 * Stat a SQLite database together with its optional `-wal` sidecar so WAL
 * writes without checkpointing invalidate cached readability entries.
 *
 * @param {string} dbPath
 * @returns {{ mtimeMs: number, size: number, walMtimeMs: number, walSize: number } | null}
 */
function statDbWithWal(dbPath) {
  try {
    const st = statSync(dbPath);
    let walMtimeMs = 0;
    let walSize = 0;
    try {
      const walSt = statSync(`${dbPath}-wal`);
      walMtimeMs = walSt.mtimeMs;
      walSize = walSt.size;
    } catch {
      // No WAL sidecar present.
    }
    return { mtimeMs: st.mtimeMs, size: st.size, walMtimeMs, walSize };
  } catch {
    return null;
  }
}

/**
 * @param {string} app
 * @param {string} dbPath
 * @returns {{ readability: "plaintext" | "encrypted" | "unknown", note?: string } | null}
 */
function getCachedReadability(app, dbPath) {
  const sig = statDbWithWal(dbPath);
  if (!sig) return null;
  const cached = readabilityCache.get(`${app}:${dbPath}`);
  if (
    cached &&
    cached.mtimeMs === sig.mtimeMs &&
    cached.size === sig.size &&
    cached.walMtimeMs === sig.walMtimeMs &&
    cached.walSize === sig.walSize
  ) {
    return cached.status;
  }
  return null;
}

/**
 * @param {string} app
 * @param {string} dbPath
 * @param {{ readability: "plaintext" | "encrypted" | "unknown", note?: string }} status
 */
function setCachedReadability(app, dbPath, status) {
  const sig = statDbWithWal(dbPath);
  if (!sig) return;
  readabilityCache.set(`${app}:${dbPath}`, { ...sig, status });
}

/**
 * Decide whether the encrypted values in a Linux Chromium database are
 * supported by this process. v10 uses the documented legacy password; v11
 * requires a password from the browser's Secret Service entry.
 *
 * @param {string} dbPath
 * @param {string} app
 * @param {{ secretTool?: (args: string[]) => string | null, sqliteAvailable?: boolean }} [options]
 * @returns {{ readability: "plaintext" | "encrypted" | "unknown", note?: string }}
 */
function chromiumStoreReadability(dbPath, app, options = {}) {
  const DatabaseSync = options.sqliteAvailable === false ? null : loadDatabaseSync();
  if (!DatabaseSync) {
    return {
      readability: "unknown",
      note: "node:sqlite requires Node >= 22.5 to inspect Chromium cookie stores.",
    };
  }
  const canCache = typeof options.secretTool !== "function";
  if (canCache) {
    const cached = getCachedReadability(app, dbPath);
    if (cached) return cached;
  }
  let copy = null;
  let database;
  /** @type {{ readability: "plaintext" | "encrypted", note?: string }} */
  let status;
  try {
    copy = withCopy(dbPath);
    try {
      database = new DatabaseSync(copy.db, { readOnly: true });
    } catch {
      database = new DatabaseSync(copy.db);
    }
    const rows = database.prepare(
      "select encrypted_value from cookies where encrypted_value is not null and length(encrypted_value) > 0 limit 1",
    ).all();
    status = { readability: "plaintext" };
    for (const row of rows) {
      const encrypted = Buffer.from(row.encrypted_value);
      const version = encrypted.subarray(0, 3).toString("ascii");
      if (version === "v10") continue;
      if (version === "v11" && linuxChromiumPassword(app, options)) continue;
      status = { readability: "encrypted", note: CHROMIUM_ENCRYPTED_NOTE };
      break;
    }
  } catch {
    status = { readability: "encrypted", note: CHROMIUM_UNREADABLE_NOTE };
  } finally {
    try { database?.close(); } catch {}
    copy?.cleanup();
  }
  if (canCache) {
    setCachedReadability(app, dbPath, status);
  }
  return status;
}

const activeCookieCleanups = new Set();
let signalHandlersAttached = false;

function runCookieCleanups() {
  for (const fn of [...activeCookieCleanups]) {
    try { fn(); } catch {}
  }
  activeCookieCleanups.clear();
  detachSignalHandlers();
}

function onCookieSigInt() {
  runCookieCleanups();
  process.exit(130);
}

function onCookieSigTerm() {
  runCookieCleanups();
  process.exit(143);
}

function attachSignalHandlers() {
  if (signalHandlersAttached || typeof process === "undefined" || typeof process.on !== "function") return;
  signalHandlersAttached = true;
  process.once("exit", runCookieCleanups);
  process.once("SIGINT", onCookieSigInt);
  process.once("SIGTERM", onCookieSigTerm);
}

function detachSignalHandlers() {
  if (!signalHandlersAttached || typeof process === "undefined" || typeof process.off !== "function") return;
  signalHandlersAttached = false;
  process.off("exit", runCookieCleanups);
  process.off("SIGINT", onCookieSigInt);
  process.off("SIGTERM", onCookieSigTerm);
}

function sweepStaleCookieTempDirs() {
  if (sweptStaleCookieDirs) return;
  sweptStaleCookieDirs = true;
  try {
    const cutoff = Date.now() - STALE_TEMP_AGE_MS;
    const base = tmpdir();
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("pi-quota-cookies-")) continue;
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

/**
 * Copy a SQLite database (with its journal) to a private temp dir so the
 * browser's own file is never opened or locked by us.
 *
 * @param {string} dbPath
 * @returns {{ dir: string, db: string, cleanup: () => void }}
 */
function withCopy(dbPath) {
  sweepStaleCookieTempDirs();
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-cookies-"));
  const target = join(dir, "cookies.sqlite");
  const cleanupFn = () => {
    activeCookieCleanups.delete(cleanupFn);
    if (activeCookieCleanups.size === 0) detachSignalHandlers();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  };
  activeCookieCleanups.add(cleanupFn);
  attachSignalHandlers();

  try {
    copyFileSync(dbPath, target);
  } catch (error) {
    cleanupFn();
    throw error;
  }

  for (const suffix of ["-wal", "-shm"]) {
    const source = `${dbPath}${suffix}`;
    if (existsSync(source)) {
      try {
        copyFileSync(source, `${target}${suffix}`);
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
 * Asynchronous counterpart to `withCopy` using `fs.promises.copyFile` so
 * copying large browser databases does not stall the event loop.
 *
 * @param {string} dbPath
 * @returns {Promise<{ dir: string, db: string, cleanup: () => void }>}
 */
async function withCopyAsync(dbPath) {
  sweepStaleCookieTempDirs();
  const dir = await mkdtemp(join(tmpdir(), "pi-quota-cookies-"));
  const target = join(dir, "cookies.sqlite");
  const cleanupFn = () => {
    activeCookieCleanups.delete(cleanupFn);
    if (activeCookieCleanups.size === 0) detachSignalHandlers();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  };
  activeCookieCleanups.add(cleanupFn);
  attachSignalHandlers();

  try {
    await copyFile(dbPath, target);
  } catch (error) {
    cleanupFn();
    throw error;
  }

  for (const suffix of ["-wal", "-shm"]) {
    const source = `${dbPath}${suffix}`;
    try {
      await copyFile(source, `${target}${suffix}`);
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

/**
 * Normalize a cookie host for exact/parent-domain matching.
 *
 * @param {string} host
 * @returns {string}
 */
function normalizeCookieHost(host) {
  return String(host).trim().toLowerCase().replace(/^\./, "");
}

/**
 * Read available column names for a SQLite table so optional expiry/recency
 * columns are used whenever present without breaking minimal schemas.
 *
 * @param {any} database
 * @param {"moz_cookies" | "cookies"} tableName
 * @returns {Set<string>}
 */
function tableColumns(database, tableName) {
  try {
    const info = database.prepare(`pragma table_info(${tableName})`).all();
    return new Set(info.map((col) => String(col.name).toLowerCase()));
  } catch {
    return new Set();
  }
}

/**
 * @param {unknown} expiry
 * @param {number} nowMs
 * @returns {boolean}
 */
function isFirefoxCookieExpired(expiry, nowMs) {
  if (expiry === null || expiry === undefined) return false;
  const value = Number(expiry);
  if (!Number.isFinite(value) || value <= 0) return false;
  const expiresMs = value > 1e11 ? value : value * 1000;
  return expiresMs <= nowMs;
}

/**
 * @param {unknown} expiresWebkitMs
 * @param {number} nowMs
 * @returns {boolean}
 */
function isChromiumCookieExpired(expiresWebkitMs, nowMs) {
  if (expiresWebkitMs === null || expiresWebkitMs === undefined) return false;
  const value = Number(expiresWebkitMs);
  if (!Number.isFinite(value) || value <= 0) return false;
  // `expires_utc / 1000.0` converts WebKit microseconds (since 1601-01-01 UTC)
  // to milliseconds inside SQLite so 64-bit values (~1.34e16) never overflow
  // JS MAX_SAFE_INTEGER in node:sqlite.
  const expiresMs = value - 11_644_473_600_000;
  return expiresMs <= nowMs;
}

/**
 * Execute a Firefox `moz_cookies` query on an open database, filtering expired
 * cookies and ordering most-recently accessed/created rows first.
 *
 * @param {any} database
 * @param {{ host?: string, hostLike?: string, name?: string, now?: number }} query
 * @returns {Array<{ host: string, name: string, value: string, path: string }>}
 */
function queryFirefoxDatabase(database, query) {
  const nowMs = query.now ?? Date.now();
  const cols = tableColumns(database, "moz_cookies");
  const hasExpiry = cols.has("expiry");
  const selectCols = hasExpiry ? "host, name, value, path, expiry" : "host, name, value, path";
  const orderParts = [];
  if (cols.has("lastaccessed")) orderParts.push("lastAccessed desc");
  if (cols.has("creationtime")) orderParts.push("creationTime desc");
  orderParts.push("rowid desc");
  const orderClause = ` order by ${orderParts.join(", ")}`;

  /** @type {Array<{ host: string, name: string, value: string, path: string, expiry?: unknown }>} */
  let rows;
  if (typeof query.host === "string" && query.host.length > 0) {
    const bareHost = normalizeCookieHost(query.host);
    if (query.name) {
      if (query.name.startsWith("__Host-")) {
        rows = database
          .prepare(`select ${selectCols} from moz_cookies where lower(host) = ? and name = ?${orderClause}`)
          .all(bareHost, query.name);
      } else {
        rows = database
          .prepare(`select ${selectCols} from moz_cookies where lower(host) in (?, ?) and name = ?${orderClause}`)
          .all(bareHost, `.${bareHost}`, query.name);
      }
    } else {
      rows = database
        .prepare(`select ${selectCols} from moz_cookies where lower(host) in (?, ?)${orderClause}`)
        .all(bareHost, `.${bareHost}`)
        .filter((row) => !row.name?.startsWith("__Host-") || String(row.host ?? "").toLowerCase() === bareHost);
    }
  } else {
    const sql = query.name
      ? `select ${selectCols} from moz_cookies where host like ? and name = ?${orderClause}`
      : `select ${selectCols} from moz_cookies where host like ?${orderClause}`;
    const statement = database.prepare(sql);
    rows = query.name
      ? statement.all(query.hostLike, query.name)
      : statement.all(query.hostLike);
  }

  return rows
    .filter((row) => !hasExpiry || !isFirefoxCookieExpired(row.expiry, nowMs))
    .map(({ host, name, value, path }) => ({ host, name, value, path }));
}

/**
 * Execute a Chromium `cookies` query on an open database, filtering expired
 * cookies, ordering by recency descending, and reading `meta.version`.
 *
 * @param {any} database
 * @param {{ host?: string, hostLike?: string, name?: string, now?: number }} query
 * @returns {{ rows: Array<{ host: string, name: string, value: string, encrypted_value: Buffer, path: string }>, metaVersion: number | null }}
 */
function queryChromiumDatabase(database, query) {
  const nowMs = query.now ?? Date.now();
  let metaVersion = null;
  try {
    const metaRow = database.prepare("select value from meta where key = 'version'").get();
    const parsed = Number(metaRow?.value);
    if (Number.isFinite(parsed)) metaVersion = parsed;
  } catch {
    // Minimal or legacy schemas may omit the `meta` table.
  }

  const cols = tableColumns(database, "cookies");
  const hasExpiresUtc = cols.has("expires_utc");
  const selectCols = hasExpiresUtc
    ? "host_key as host, name, value, encrypted_value, path, (expires_utc / 1000.0) as expires_webkit_ms"
    : "host_key as host, name, value, encrypted_value, path";
  const orderParts = [];
  if (cols.has("last_access_utc")) orderParts.push("last_access_utc desc");
  if (cols.has("last_update_utc")) orderParts.push("last_update_utc desc");
  if (cols.has("creation_utc")) orderParts.push("creation_utc desc");
  orderParts.push("rowid desc");
  const orderClause = ` order by ${orderParts.join(", ")}`;

  /** @type {Array<{ host: string, name: string, value: string, encrypted_value: Buffer, path: string, expires_webkit_ms?: unknown }>} */
  let rows;
  if (typeof query.host === "string" && query.host.length > 0) {
    const bareHost = normalizeCookieHost(query.host);
    if (query.name) {
      if (query.name.startsWith("__Host-")) {
        rows = database
          .prepare(`select ${selectCols} from cookies where lower(host_key) = ? and name = ?${orderClause}`)
          .all(bareHost, query.name);
      } else {
        rows = database
          .prepare(`select ${selectCols} from cookies where lower(host_key) in (?, ?) and name = ?${orderClause}`)
          .all(bareHost, `.${bareHost}`, query.name);
      }
    } else {
      rows = database
        .prepare(`select ${selectCols} from cookies where lower(host_key) in (?, ?)${orderClause}`)
        .all(bareHost, `.${bareHost}`)
        .filter((row) => !row.name?.startsWith("__Host-") || String(row.host ?? "").toLowerCase() === bareHost);
    }
  } else {
    const sql = query.name
      ? `select ${selectCols} from cookies where host_key like ? and name = ?${orderClause}`
      : `select ${selectCols} from cookies where host_key like ?${orderClause}`;
    rows = query.name
      ? database.prepare(sql).all(query.hostLike, query.name)
      : database.prepare(sql).all(query.hostLike);
  }

  return {
    metaVersion,
    rows: rows
      .filter((row) => !hasExpiresUtc || !isChromiumCookieExpired(row.expires_webkit_ms, nowMs))
      .map(({ host, name, value, encrypted_value, path }) => ({ host, name, value, encrypted_value, path })),
  };
}

/**
 * Query Firefox's `moz_cookies`.
 *
 * @param {string} dbPath
 * @param {{ host?: string, hostLike?: string, name?: string, now?: number }} query
 * @returns {Array<{ host: string, name: string, value: string, path: string }>}
 */
export function readFirefoxCookies(dbPath, query) {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return [];
  let copy = null;
  let database;
  try {
    copy = withCopy(dbPath);
    try {
      database = new DatabaseSync(copy.db, { readOnly: true });
    } catch {
      database = new DatabaseSync(copy.db);
    }
    return queryFirefoxDatabase(database, query);
  } catch {
    return [];
  } finally {
    try {
      database?.close();
    } catch {
      // Ignore.
    }
    copy?.cleanup();
  }
}

/**
 * Asynchronous Firefox `moz_cookies` reader using non-blocking file copies.
 *
 * @param {string} dbPath
 * @param {{ host?: string, hostLike?: string, name?: string, now?: number }} query
 * @returns {Promise<Array<{ host: string, name: string, value: string, path: string }>>}
 */
export async function readFirefoxCookiesAsync(dbPath, query) {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return [];
  let copy = null;
  let database;
  try {
    copy = await withCopyAsync(dbPath);
    try {
      database = new DatabaseSync(copy.db, { readOnly: true });
    } catch {
      database = new DatabaseSync(copy.db);
    }
    return queryFirefoxDatabase(database, query);
  } catch {
    return [];
  } finally {
    try {
      database?.close();
    } catch {
      // Ignore.
    }
    copy?.cleanup();
  }
}

/**
 * Query Chromium's `cookies` table from a private database copy.
 *
 * @param {string} dbPath
 * @param {{ host?: string, hostLike?: string, name?: string, now?: number }} query
 * @returns {{ ok: boolean, rows: Array<{ host: string, name: string, value: string, encrypted_value: Buffer, path: string }>, metaVersion: number | null }}
 */
function readChromiumCookiesResult(dbPath, query) {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return { ok: false, rows: [], metaVersion: null };
  let copy = null;
  let database;
  try {
    copy = withCopy(dbPath);
    try {
      database = new DatabaseSync(copy.db, { readOnly: true });
    } catch {
      database = new DatabaseSync(copy.db);
    }
    const { rows, metaVersion } = queryChromiumDatabase(database, query);
    return { ok: true, rows, metaVersion };
  } catch {
    return { ok: false, rows: [], metaVersion: null };
  } finally {
    try { database?.close(); } catch {}
    copy?.cleanup();
  }
}

/**
 * Asynchronous Chromium `cookies` table reader using non-blocking file copies.
 *
 * @param {string} dbPath
 * @param {{ host?: string, hostLike?: string, name?: string, now?: number }} query
 * @returns {Promise<{ ok: boolean, rows: Array<{ host: string, name: string, value: string, encrypted_value: Buffer, path: string }>, metaVersion: number | null }>}
 */
async function readChromiumCookiesResultAsync(dbPath, query) {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return { ok: false, rows: [], metaVersion: null };
  let copy = null;
  let database;
  try {
    copy = await withCopyAsync(dbPath);
    try {
      database = new DatabaseSync(copy.db, { readOnly: true });
    } catch {
      database = new DatabaseSync(copy.db);
    }
    const { rows, metaVersion } = queryChromiumDatabase(database, query);
    return { ok: true, rows, metaVersion };
  } catch {
    return { ok: false, rows: [], metaVersion: null };
  } finally {
    try { database?.close(); } catch {}
    copy?.cleanup();
  }
}

/**
 * Mark a deferred Chromium store as encrypted and record it in the readability
 * cache when no custom test `secretTool` override is active.
 *
 * @param {CookieStore} store
 * @param {string} note
 * @param {{ secretTool?: (args: string[]) => string | null }} options
 */
function markChromiumStoreEncrypted(store, note, options) {
  store.readability = "encrypted";
  store.note = note;
  store.deferredInspection = false;
  if (typeof options.secretTool !== "function") {
    setCachedReadability(store.app ?? "chromium", store.path, { readability: "encrypted", note });
  }
}

/**
 * Find one cookie across every readable store.
 *
 * @param {{
 *   host: string,
 *   name: string,
 *   stores?: CookieStore[],
 *   home?: string,
 *   usersRoot?: string,
 *   platform?: string,
 *   now?: number,
 *   secretTool?: (args: string[]) => string | null,
 * }} options
 * @returns {{
 *   found: boolean,
 *   value?: string,
 *   store?: CookieStore,
 *   candidates: number,
 *   encryptedOnly: boolean,
 * }}
 */
export function findCookie(options) {
  const stores = options.stores ?? discoverCookieStores(options);
  const readable = stores.filter((store) => store.readability === "plaintext");
  let scanned = 0;

  for (const store of readable) {
    const query = { host: options.host, name: options.name, now: options.now };
    if (store.browser === "firefox") {
      scanned += 1;
      const rows = readFirefoxCookies(store.path, query);
      for (const row of rows) {
        if (row.value && row.value.length > 0) {
          return { found: true, value: row.value, store, candidates: scanned, encryptedOnly: false };
        }
      }
      continue;
    }

    if (store.deferredInspection && typeof options.secretTool !== "function") {
      const cached = getCachedReadability(store.app ?? "chromium", store.path);
      if (cached && cached.readability === "encrypted") {
        store.readability = "encrypted";
        store.note = cached.note;
        store.deferredInspection = false;
        continue;
      }
    }

    const result = readChromiumCookiesResult(store.path, query);
    if (!result.ok) {
      if (store.deferredInspection) {
        markChromiumStoreEncrypted(store, CHROMIUM_UNREADABLE_NOTE, options);
        continue;
      }
      scanned += 1;
      continue;
    }

    let sawLockedEncryptedRow = false;
    for (const row of result.rows) {
      if (row.value && row.value.length > 0) {
        scanned += 1;
        return { found: true, value: row.value, store, candidates: scanned, encryptedOnly: false };
      }
      if (row.encrypted_value?.length > 0) {
        const value = decryptLinuxChromiumCookie(row.encrypted_value, {
          app: store.app ?? "chromium",
          host: row.host || options.host,
          metaVersion: result.metaVersion,
          secretTool: options.secretTool,
        });
        if (value) {
          scanned += 1;
          return { found: true, value, store, candidates: scanned, encryptedOnly: false };
        }
        const version = Buffer.from(row.encrypted_value).subarray(0, 3).toString("ascii");
        if (version !== "v10") sawLockedEncryptedRow = true;
      }
    }
    if (sawLockedEncryptedRow && store.deferredInspection) {
      markChromiumStoreEncrypted(store, CHROMIUM_ENCRYPTED_NOTE, options);
    } else {
      scanned += 1;
    }
  }

  const hasEncrypted = stores.some((store) => store.readability === "encrypted");
  const hasUnknown = stores.some((store) => store.readability === "unknown");
  return {
    found: false,
    candidates: scanned,
    encryptedOnly: scanned === 0 && hasEncrypted && !hasUnknown,
  };
}

/**
 * Look up multiple cookie names for `host` inside a single readable store using
 * one database copy and query.
 *
 * @param {CookieStore} store
 * @param {{ host: string, names: string[], now?: number, secretTool?: (args: string[]) => string | null }} options
 * @returns {Record<string, string>}
 */
export function findCookiesInStore(store, options) {
  /** @type {Record<string, string>} */
  const hits = {};
  if (store.readability !== "plaintext") return hits;
  const targetNames = new Set(options.names);
  const bareHost = normalizeCookieHost(options.host);
  const query = { host: options.host, now: options.now };

  if (store.browser === "firefox") {
    const rows = readFirefoxCookies(store.path, query);
    for (const row of rows) {
      if (!targetNames.has(row.name) || hits[row.name]) continue;
      if (row.name.startsWith("__Host-") && String(row.host).toLowerCase() !== bareHost) continue;
      if (row.value && row.value.length > 0) {
        hits[row.name] = row.value;
        if (Object.keys(hits).length === targetNames.size) break;
      }
    }
    return hits;
  }

  if (store.deferredInspection && typeof options.secretTool !== "function") {
    const cached = getCachedReadability(store.app ?? "chromium", store.path);
    if (cached && cached.readability === "encrypted") {
      store.readability = "encrypted";
      store.note = cached.note;
      store.deferredInspection = false;
      return hits;
    }
  }

  const result = readChromiumCookiesResult(store.path, query);
  if (!result.ok) {
    if (store.deferredInspection) {
      markChromiumStoreEncrypted(store, CHROMIUM_UNREADABLE_NOTE, options);
    }
    return hits;
  }

  let sawLockedEncryptedRow = false;
  for (const row of result.rows) {
    if (!targetNames.has(row.name) || hits[row.name]) continue;
    if (row.name.startsWith("__Host-") && String(row.host).toLowerCase() !== bareHost) continue;
    if (row.value && row.value.length > 0) {
      hits[row.name] = row.value;
      if (Object.keys(hits).length === targetNames.size) break;
      continue;
    }
    if (row.encrypted_value?.length > 0) {
      const value = decryptLinuxChromiumCookie(row.encrypted_value, {
        app: store.app ?? "chromium",
        host: row.host || options.host,
        metaVersion: result.metaVersion,
        secretTool: options.secretTool,
      });
      if (value) {
        hits[row.name] = value;
        if (Object.keys(hits).length === targetNames.size) break;
      } else {
        const version = Buffer.from(row.encrypted_value).subarray(0, 3).toString("ascii");
        if (version !== "v10") sawLockedEncryptedRow = true;
      }
    }
  }

  if (Object.keys(hits).length === 0 && sawLockedEncryptedRow && store.deferredInspection) {
    markChromiumStoreEncrypted(store, CHROMIUM_ENCRYPTED_NOTE, options);
  }
  return hits;
}

/**
 * Asynchronous counterpart to `findCookiesInStore` using non-blocking database
 * copies and non-blocking Secret Service lookups.
 *
 * @param {CookieStore} store
 * @param {{ host: string, names: string[], now?: number, secretTool?: (args: string[]) => string | null }} options
 * @returns {Promise<Record<string, string>>}
 */
export async function findCookiesInStoreAsync(store, options) {
  /** @type {Record<string, string>} */
  const hits = {};
  if (store.readability !== "plaintext") return hits;
  const targetNames = new Set(options.names);
  const bareHost = normalizeCookieHost(options.host);
  const query = { host: options.host, now: options.now };

  if (store.browser === "firefox") {
    const rows = await readFirefoxCookiesAsync(store.path, query);
    for (const row of rows) {
      if (!targetNames.has(row.name) || hits[row.name]) continue;
      if (row.name.startsWith("__Host-") && String(row.host).toLowerCase() !== bareHost) continue;
      if (row.value && row.value.length > 0) {
        hits[row.name] = row.value;
        if (Object.keys(hits).length === targetNames.size) break;
      }
    }
    return hits;
  }

  if (store.deferredInspection && typeof options.secretTool !== "function") {
    const cached = getCachedReadability(store.app ?? "chromium", store.path);
    if (cached && cached.readability === "encrypted") {
      store.readability = "encrypted";
      store.note = cached.note;
      store.deferredInspection = false;
      return hits;
    }
  }

  const result = await readChromiumCookiesResultAsync(store.path, query);
  if (!result.ok) {
    if (store.deferredInspection) {
      markChromiumStoreEncrypted(store, CHROMIUM_UNREADABLE_NOTE, options);
    }
    return hits;
  }

  let resolvedV11Password;
  let sawLockedEncryptedRow = false;
  for (const row of result.rows) {
    if (!targetNames.has(row.name) || hits[row.name]) continue;
    if (row.name.startsWith("__Host-") && String(row.host).toLowerCase() !== bareHost) continue;
    if (row.value && row.value.length > 0) {
      hits[row.name] = row.value;
      if (Object.keys(hits).length === targetNames.size) break;
      continue;
    }
    if (row.encrypted_value?.length > 0) {
      const version = Buffer.from(row.encrypted_value).subarray(0, 3).toString("ascii");
      /** @type {{ app: string, host: string, metaVersion: number | null, password?: string | null, secretTool?: (args: string[]) => string | null }} */
      const decryptOpts = {
        app: store.app ?? "chromium",
        host: row.host || options.host,
        metaVersion: result.metaVersion,
        secretTool: options.secretTool,
      };
      if (version === "v11") {
        if (resolvedV11Password === undefined) {
          resolvedV11Password = await linuxChromiumPasswordAsync(store.app ?? "chromium", options);
        }
        decryptOpts.password = resolvedV11Password;
      }
      const value = decryptLinuxChromiumCookie(row.encrypted_value, decryptOpts);
      if (value) {
        hits[row.name] = value;
        if (Object.keys(hits).length === targetNames.size) break;
      } else if (version !== "v10") {
        sawLockedEncryptedRow = true;
      }
    }
  }

  if (Object.keys(hits).length === 0 && sawLockedEncryptedRow && store.deferredInspection) {
    markChromiumStoreEncrypted(store, CHROMIUM_ENCRYPTED_NOTE, options);
  }
  return hits;
}

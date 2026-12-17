/**
 * OpenCode Go session resolution (cookie + workspace) and dashboard fetch.
 *
 * Independent implementation: nothing here calls another tool's code. The
 * session cookie is the only credential Pi cannot provide, so it is resolved
 * from, in order:
 *   1. `OPENCODE_GO_AUTH_COOKIE` in the environment;
 *   2. `~/.config/pi-quota/opencode-cookie` (0600, written only by an explicit
 *      `piquota auth opencode --paste`);
 *   3. a local browser's cookie store, read read-only (see src/browser/cookies.js).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { discoverCookieStores, findCookiesInStore, findCookiesInStoreAsync, isSqliteAvailable } from "../browser/cookies.js";
import { findRecentWorkspaceIdsAsync } from "../browser/history.js";
import { resolveStateDir, writeFileAtomically } from "../fs-utils.js";
import { redact, requestJson } from "../http.js";
import { remainingTimeoutMs } from "../model.js";
import { parseGoDashboard, parseGoMeters, findWorkspaceIds } from "./dashboard.js";

export const OPENCODE_ORIGIN = "https://opencode.ai";
export const OPENCODE_COOKIE_HOST = "opencode.ai";
export const OPENCODE_COOKIE_NAME = "auth";
export const OPENCODE_COOKIE_NAMES = ["__Host-console_session", OPENCODE_COOKIE_NAME];

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const ORG_PROBE_CONCURRENCY = 3;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {{ path: string, workspacePath: string, legacyWorkspacePath: string }}
 */
export function configPaths(options = {}) {
  const env = options.env ?? process.env;
  const explicitXdg = options.env && options.env !== process.env ? options.env.XDG_CONFIG_HOME : undefined;
  const configRoot =
    explicitXdg || (options.home ? join(options.home, ".config") : (env.XDG_CONFIG_HOME || join(homedir(), ".config")));
  const base = join(configRoot, "pi-quota");
  const stateDir = resolveStateDir(options);
  return {
    path: join(base, "opencode-cookie"),
    workspacePath: join(stateDir, "opencode-workspace"),
    legacyWorkspacePath: join(base, "opencode-workspace"),
  };
}

/**
 * @param {string} path
 * @returns {string | null}
 */
function readTrimmed(path) {
  try {
    const value = readFileSync(path, { encoding: "utf-8", flag: "r" }).trim();
    return value === "" ? null : value;
  } catch {
    return null;
  }
}

/**
 * @param {string} path
 * @param {string} value
 * @returns {{ ok: boolean, error?: string }}
 */
export function writeSecretFile(path, value) {
  try {
    writeFileAtomically(path, value.trim() + "\n", { mode: 0o600, dirMode: 0o700 });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: /** @type {{ message?: string }} */ (error)?.message ?? String(error) };
  }
}

/**
 * @typedef {{
 *   found: boolean,
 *   value?: string,
 *   origin: "env" | "config" | "browser" | null,
 *   detail: string,
 *   encryptedOnly: boolean,
 *   encryptedKind?: "dpapi" | "secret-service" | null,
 *   storeCount: number,
 *   name?: string,
 * }} CookieResolution
 */

/**
 * Check direct (non-browser) cookie sources: environment variable, config file,
 * or explicit `allowBrowser: false`. Returns `null` when browser lookup should run.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   allowBrowser?: boolean,
 * }} options
 * @returns {CookieResolution | null}
 */
function resolveCookieDirect(options) {
  const env = options.env ?? process.env;
  const paths = configPaths(options);

  const fromEnv = env.OPENCODE_GO_AUTH_COOKIE?.trim();
  if (fromEnv) {
    return { found: true, value: fromEnv, origin: "env", detail: "OPENCODE_GO_AUTH_COOKIE", encryptedOnly: false, storeCount: 0 };
  }

  const fromConfig = readTrimmed(paths.path);
  if (fromConfig) {
    return { found: true, value: fromConfig, origin: "config", detail: paths.path, encryptedOnly: false, storeCount: 0 };
  }

  if (options.allowBrowser === false) {
    return { found: false, origin: null, detail: "browser lookup disabled", encryptedOnly: false, storeCount: 0 };
  }

  return null;
}

/**
 * Build a pure accumulator shared by `resolveCookie` and `resolveCookieAsync`
 * so sync and async browser selection stay strictly identical.
 *
 * @param {number} storeCount
 */
function createBrowserCookieSelector(storeCount) {
  let readableScanned = 0;
  let encryptedSeen = false;
  let encryptedWindowsSeen = false;
  let sqliteUnavailable = false;
  /** @type {string[]} */
  const encryptedNotes = [];
  /** @type {CookieResolution | null} */
  let partialMatch = null;

  /** @param {import("../browser/cookies.js").CookieStore} store */
  const recordEncryptedStore = (store) => {
    encryptedSeen = true;
    const isWindowsDpapi =
      store.profile.startsWith("windows:") || /dpapi/i.test(store.note ?? "");
    if (isWindowsDpapi) {
      encryptedWindowsSeen = true;
    }
    if (store.note && !encryptedNotes.includes(store.note)) {
      encryptedNotes.push(store.note);
    }
  };

  return {
    /** @param {import("../browser/cookies.js").CookieStore} store @param {boolean} sqliteAvailable */
    shouldScan(store, sqliteAvailable) {
      if (!sqliteAvailable) {
        sqliteUnavailable = true;
        return false;
      }
      if (store.readability === "encrypted") {
        recordEncryptedStore(store);
        return false;
      }
      return store.readability === "plaintext";
    },
    /**
     * Record hits from one scanned store. Returns a full resolution immediately
     * when both cookies are present, or `null` to continue scanning.
     *
     * @param {import("../browser/cookies.js").CookieStore} store
     * @param {Record<string, string>} hits
     * @returns {CookieResolution | null}
     */
    recordHits(store, hits) {
      if (store.readability === "encrypted") {
        recordEncryptedStore(store);
        return null;
      }
      readableScanned += 1;
      if (hits[OPENCODE_COOKIE_NAME] && hits["__Host-console_session"]) {
        return {
          found: true,
          value: `__Host-console_session=${hits["__Host-console_session"]}; ${OPENCODE_COOKIE_NAME}=${hits[OPENCODE_COOKIE_NAME]}`,
          origin: "browser",
          detail: `${store.browser} ${store.profile}`,
          encryptedOnly: false,
          storeCount,
        };
      }
      if (!partialMatch && (hits[OPENCODE_COOKIE_NAME] || hits["__Host-console_session"])) {
        const cookieName = hits[OPENCODE_COOKIE_NAME] ? OPENCODE_COOKIE_NAME : "__Host-console_session";
        partialMatch = {
          found: true,
          value: `${cookieName}=${hits[cookieName]}`,
          origin: "browser",
          detail: `${store.browser} ${store.profile}`,
          encryptedOnly: false,
          storeCount,
          name: cookieName,
        };
      }
      return null;
    },
    /** @returns {CookieResolution} */
    finalize() {
      if (partialMatch) return partialMatch;
      const encryptedOnly = readableScanned === 0 && !sqliteUnavailable && encryptedSeen;
      const encryptedKind = encryptedOnly ? (encryptedWindowsSeen ? "dpapi" : "secret-service") : null;
      const encryptedDetail = encryptedWindowsSeen
        ? "only encrypted Chromium stores found (DPAPI is unavailable from WSL)"
        : (encryptedNotes[0] ??
          "only encrypted Linux Chromium stores found (unlock Secret Service Safe Storage or run: piquota auth opencode)");
      return {
        found: false,
        origin: null,
        detail:
          storeCount === 0
            ? "no browser cookie store found"
            : readableScanned === 0 && sqliteUnavailable
              ? "node:sqlite requires Node >= 22.5"
              : encryptedOnly
                ? encryptedDetail
                : `no "${OPENCODE_COOKIE_NAMES.join("\" or \"")}" cookie for ${OPENCODE_COOKIE_HOST} in ${readableScanned} readable store(s)`,
        encryptedOnly,
        ...(encryptedKind ? { encryptedKind } : {}),
        storeCount,
      };
    },
  };
}

/**
 * Resolve the session cookie without ever writing it anywhere new.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   stores?: import("../browser/cookies.js").CookieStore[],
 *   allowBrowser?: boolean,
 *   sqliteAvailable?: boolean,
 *   now?: number,
 *   secretTool?: (args: string[]) => string | null,
 * }} [options]
 * @returns {CookieResolution}
 */
export function resolveCookie(options = {}) {
  const direct = resolveCookieDirect(options);
  if (direct) return direct;

  const stores = options.stores ?? discoverCookieStores(options);
  const sqliteAvailable = options.sqliteAvailable ?? isSqliteAvailable();
  const selector = createBrowserCookieSelector(stores.length);
  for (const store of stores) {
    if (!selector.shouldScan(store, sqliteAvailable)) continue;
    const hits = findCookiesInStore(store, {
      host: OPENCODE_COOKIE_HOST,
      names: OPENCODE_COOKIE_NAMES,
      now: options.now,
      secretTool: options.secretTool,
    });
    const full = selector.recordHits(store, hits);
    if (full) return full;
  }
  return selector.finalize();
}

/**
 * Asynchronous counterpart to `resolveCookie` that copies browser cookie
 * databases and queries Secret Service asynchronously so sibling HTTP
 * providers are never blocked.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   stores?: import("../browser/cookies.js").CookieStore[],
 *   allowBrowser?: boolean,
 *   sqliteAvailable?: boolean,
 *   now?: number,
 *   secretTool?: (args: string[]) => string | null,
 * }} [options]
 * @returns {Promise<CookieResolution>}
 */
export async function resolveCookieAsync(options = {}) {
  const direct = resolveCookieDirect(options);
  if (direct) return direct;

  const stores = options.stores ?? discoverCookieStores(options);
  const sqliteAvailable = options.sqliteAvailable ?? isSqliteAvailable();
  const selector = createBrowserCookieSelector(stores.length);
  for (const store of stores) {
    if (!selector.shouldScan(store, sqliteAvailable)) continue;
    const hits = await findCookiesInStoreAsync(store, {
      host: OPENCODE_COOKIE_HOST,
      names: OPENCODE_COOKIE_NAMES,
      now: options.now,
      secretTool: options.secretTool,
    });
    const full = selector.recordHits(store, hits);
    if (full) return full;
  }
  return selector.finalize();
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {string | null}
 */
export function resolveWorkspaceIdFromConfig(options = {}) {
  const env = options.env ?? process.env;
  const fromEnv = env.OPENCODE_GO_WORKSPACE_ID?.trim();
  if (fromEnv) return fromEnv;
  const paths = configPaths(options);
  return readTrimmed(paths.workspacePath) ?? readTrimmed(paths.legacyWorkspacePath);
}

/**
 * Read an HTML page body up to `maxBytes` UTF-8 bytes without buffering an
 * unbounded payload into memory.
 *
 * @param {Response | { body?: ReadableStream<Uint8Array> | null, text: () => Promise<string> }} response
 * @param {number} maxBytes
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
async function readBoundedPageText(response, maxBytes) {
  const body = response?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - totalBytes;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released or closed.
      }
    }
    const text = totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString("utf-8") : "";
    return { text, truncated };
  }

  const raw = await response.text();
  if (Buffer.byteLength(raw, "utf-8") > maxBytes) {
    return {
      text: Buffer.from(raw, "utf-8").subarray(0, maxBytes).toString("utf-8"),
      truncated: true,
    };
  }
  return { text: raw, truncated: false };
}

/**
 * Fetch a page with the session cookie.
 *
 * @param {string} url
 * @param {{ cookie: string, cookieName?: string, fetchFn?: typeof fetch, timeoutMs?: number, deadlineMs?: number }} options
 * @returns {Promise<{ ok: boolean, status: number, html: string, redirected: boolean, location?: string | null, error?: string }>}
 */
async function fetchPage(url, options) {
  const timeoutMs = remainingTimeoutMs(options.deadlineMs, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (timeoutMs <= 0) {
    return { ok: false, status: 0, html: "", redirected: false, error: "request timed out" };
  }
  const fetchFn = options.fetchFn ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        Cookie: toCookieHeader(options.cookie, options.cookieName),
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": USER_AGENT,
      },
      signal: controller.signal,
    });
    const rawLocation = response.headers?.get?.("location") ?? null;
    const location = rawLocation ? rawLocation.replace(/[?#].*$/, "") : null;
    const redirected = response.status >= 300 && response.status < 400;
    if (redirected) {
      response.body?.cancel?.().catch?.(() => {});
      return {
        ok: false,
        status: response.status,
        html: "",
        redirected: true,
        location,
        error: location ? `redirected to ${redact(location)}` : `HTTP ${response.status}`,
      };
    }
    if (!response.ok) {
      response.body?.cancel?.().catch?.(() => {});
      return { ok: false, status: response.status, html: "", redirected: false, error: `HTTP ${response.status}` };
    }
    const { text: html, truncated } = await readBoundedPageText(response, MAX_PAGE_BYTES);
    if (truncated) {
      return {
        ok: false,
        status: response.status,
        html: "",
        redirected: false,
        error: "response body exceeded size limit",
      };
    }
    return { ok: true, status: response.status, html, redirected: false };
  } catch (error) {
    const name = /** @type {{ name?: string }} */ (error)?.name;
    const message = /** @type {{ message?: string, cause?: { code?: string } }} */ (error)?.message ?? String(error);
    const code = /** @type {{ cause?: { code?: string } }} */ (error)?.cause?.code;
    const detail = redact(code ? `${message} (${code})` : message);
    const isTimeout = controller.signal.aborted || name === "AbortError" || name === "TimeoutError";
    return {
      ok: false,
      status: 0,
      html: "",
      redirected: false,
      error: isTimeout ? "request timed out" : `request failed: ${detail}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Discover the workspace id.
 *
 * opencode.ai serves the workspace app only at `/workspace/<id>/...`: there is
 * no listing route (`/workspace` answers 404 even authenticated), so the id is
 * observed rather than requested. Order:
 *   1. the cached id;
 *   2. Firefox history, because the OAuth flow lands on `/workspace/<id>`;
 *   3. any id referenced by the authenticated console page.
 *
 * @param {{ cookie: string, cookieName?: string, fetchFn?: typeof fetch, timeoutMs?: number, deadlineMs?: number, home?: string, env?: Record<string, string | undefined>, allowBrowser?: boolean, history?: { ids: string[], profile: string | null } }} options
 * @returns {Promise<{ workspaceId: string | null, origin?: string, error?: string }>}
 */
export async function discoverWorkspaceId(options) {
  const known = resolveWorkspaceIdFromConfig(options);
  if (known) return { workspaceId: known, origin: "config" };

  if (options.history !== undefined || options.allowBrowser !== false) {
    const history = options.history ?? await findRecentWorkspaceIdsAsync(options);
    if (history.ids.length > 0) {
      const paths = configPaths(options);
      writeSecretFile(paths.workspacePath, history.ids[0]);
      return { workspaceId: history.ids[0], origin: `firefox history (${history.profile ?? "unknown"})` };
    }
  }

  const isSameOriginLocation = (loc) => {
    if (loc.startsWith("/") && !loc.startsWith("//")) return true;
    try {
      return new URL(loc).hostname.toLowerCase() === OPENCODE_COOKIE_HOST;
    } catch {
      return false;
    }
  };

  for (const candidate of [`${OPENCODE_ORIGIN}/console/`, `${OPENCODE_ORIGIN}/`]) {
    if (remainingTimeoutMs(options.deadlineMs, options.timeoutMs) <= 0) break;
    const page = await fetchPage(candidate, options);
    if (page.redirected && page.location && isSameOriginLocation(page.location)) {
      const redirectIds = findWorkspaceIds(page.location);
      if (redirectIds.length > 0) {
        const paths = configPaths(options);
        writeSecretFile(paths.workspacePath, redirectIds[0]);
        return { workspaceId: redirectIds[0], origin: `redirect ${candidate}` };
      }
    }
    if (!page.ok) {
      if (page.status === 401 || page.status === 403) break;
      continue;
    }
    const ids = findWorkspaceIds(page.html);
    if (ids.length > 0) {
      const paths = configPaths(options);
      writeSecretFile(paths.workspacePath, ids[0]);
      return { workspaceId: ids[0], origin: `page ${candidate}` };
    }
  }

  return {
    workspaceId: null,
    error:
      "no workspace id found; finish the login so the browser lands on /workspace/<id>, " +
      "then re-run, or set OPENCODE_GO_WORKSPACE_ID",
  };
}

/**
 * Format a supplied cookie value for an OpenCode request.
 *
 * @param {string} cookie
 * @param {string} [cookieName]
 * @returns {string}
 */
export function toCookieHeader(cookie, cookieName) {
  const value = cookie.trim();
  const eq = value.indexOf("=");
  if (eq > 0) {
    const name = value.slice(0, eq);
    const rest = value.slice(eq + 1);
    // Recognize `name=value` pairs without mistaking trailing Base64 `=` / `==`
    // padding on a raw token for an already-formatted Cookie header.
    if (/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) && rest.length > 0 && !/^=+$/.test(rest)) {
      return value;
    }
  }
  if (cookieName) return `${cookieName}=${value}`;
  return `__Host-console_session=${value}; auth=${value}`;
}

/**
 * Fetch Go quota meters from the Console API.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number,
 *   deadlineMs?: number,
 *   now?: number,
 *   cookie?: string,
 *   cookieName?: string,
 *   cookieOrigin?: string,
 *   workspaceId?: string,
 *   stores?: import("../browser/cookies.js").CookieStore[],
 *   allowBrowser?: boolean,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   windows: import("../model.js").QuotaWindow[],
 *   workspaceId: string | null,
 *   discoveredWorkspaceId?: string | null,
 *   planHint: string | null,
 *   strategies: string[],
 *   cookieOrigin: string,
 *   authError?: boolean,
 *   error: string | null,
 * }>}
 */
export async function fetchGoStatusApi(options = {}) {
  const deadlineMs = options.deadlineMs ?? (Date.now() + remainingTimeoutMs(undefined, options.timeoutMs));
  const cookie = options.cookie !== undefined
    ? {
        found: Boolean(options.cookie),
        value: options.cookie,
        origin: options.cookieOrigin ?? "provided",
        name: options.cookieName,
      }
    : await resolveCookieAsync(options);
  if (!cookie.found || !cookie.value) {
    return {
      ok: false, windows: [], workspaceId: null, discoveredWorkspaceId: null, planHint: null, strategies: [], cookieOrigin: "none",
      error: `no OpenCode session cookie: ${cookie.detail ?? "not found"}`,
    };
  }

  const headers = {
    Cookie: toCookieHeader(cookie.value, cookie.name),
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
  const existingWorkspaceId = resolveWorkspaceIdFromConfig(options);
  const ids = [];
  for (const id of [options.workspaceId, existingWorkspaceId]) {
    if (id && !ids.includes(id)) ids.push(id);
  }

  const errors = [];
  let sawAuthError = false;
  /** @type {string | null} */
  let authErrorMessage = null;
  /** @type {string | null} */
  let orgsError = null;
  /** @type {string | null} */
  let discoveredWorkspaceId = null;

  const tryStatus = async (orgId) => {
    const budgetMs = remainingTimeoutMs(deadlineMs, options.timeoutMs);
    if (budgetMs <= 0) {
      errors.push("request timed out");
      return null;
    }
    const response = await requestJson(`${OPENCODE_ORIGIN}/console/api/go/status`, {
      fetchFn: options.fetchFn,
      timeoutMs: budgetMs,
      headers: { ...headers, "x-org-id": orgId },
    });
    if (!response.ok) {
      // HTTP 401 on /go/status indicates a rejected/expired session cookie;
      // HTTP 403 can be org-scoped (e.g. stale cached workspace or an org
      // without Go access), so continue probing /console/api/orgs and sibling orgs.
      const errText = response.error ?? `HTTP ${response.status}`;
      if (response.status === 401) {
        sawAuthError = true;
        authErrorMessage = errText;
      }
      errors.push(errText);
      return null;
    }
    const body = response.body && typeof response.body === "object" ? response.body : null;
    const access = body && "access" in body && body.access && typeof body.access === "object" ? body.access : null;
    const meters = access && "meters" in access ? access.meters : null;
    const endsAt = access && "endsAt" in access ? access.endsAt : null;
    const windows = parseGoMeters(meters, { now: options.now, endsAt });
    if (windows.length === 0) {
      errors.push("Console API returned no Go usage meters");
      return null;
    }
    if (orgId !== existingWorkspaceId) {
      writeSecretFile(configPaths(options).workspacePath, orgId);
    }
    return {
      ok: true, windows, workspaceId: orgId, planHint: "Go subscription", strategies: ["console-api"],
      cookieOrigin: String(cookie.origin), error: null,
    };
  };

  for (const orgId of ids) {
    const result = await tryStatus(orgId);
    if (result) return result;
    if (sawAuthError || remainingTimeoutMs(deadlineMs, options.timeoutMs) <= 0) {
      return {
        ok: false, windows: [], workspaceId: null, discoveredWorkspaceId: null, planHint: null, strategies: [],
        cookieOrigin: String(cookie.origin), authError: sawAuthError,
        error: authErrorMessage ?? errors[0] ?? "Console API request failed",
      };
    }
  }

  const orgsBudgetMs = remainingTimeoutMs(deadlineMs, options.timeoutMs);
  if (orgsBudgetMs <= 0) {
    return {
      ok: false, windows: [], workspaceId: null, discoveredWorkspaceId: null, planHint: null, strategies: [],
      cookieOrigin: String(cookie.origin), authError: sawAuthError,
      error: authErrorMessage ?? errors[0] ?? "request timed out",
    };
  }
  const orgs = await requestJson(`${OPENCODE_ORIGIN}/console/api/orgs`, {
    fetchFn: options.fetchFn,
    timeoutMs: orgsBudgetMs,
    headers,
  });
  if (orgs.ok && Array.isArray(orgs.body)) {
    /** @type {string[]} */
    const candidateOrgIds = [];
    /** @type {string | null} */
    let firstOrgId = null;
    for (const org of orgs.body) {
      const orgId = org && typeof org === "object" && typeof org.id === "string" ? org.id.trim() : null;
      if (!orgId) continue;
      if (!firstOrgId) firstOrgId = orgId;
      if (ids.includes(orgId) || candidateOrgIds.includes(orgId)) continue;
      candidateOrgIds.push(orgId);
    }
    discoveredWorkspaceId = candidateOrgIds[0] ?? firstOrgId ?? null;
    for (let index = 0; index < candidateOrgIds.length; index += ORG_PROBE_CONCURRENCY) {
      if (sawAuthError || remainingTimeoutMs(deadlineMs, options.timeoutMs) <= 0) break;
      const batch = candidateOrgIds.slice(index, index + ORG_PROBE_CONCURRENCY);
      const results = await Promise.all(batch.map((orgId) => tryStatus(orgId)));
      const hit = results.find(Boolean);
      if (hit) return hit;
    }
  } else {
    const errText = orgs.error ?? `HTTP ${orgs.status}`;
    if (orgs.authError) {
      sawAuthError = true;
      authErrorMessage = errText;
    }
    orgsError = errText;
    errors.push(errText);
  }

  return {
    ok: false, windows: [], workspaceId: null, discoveredWorkspaceId, planHint: null, strategies: [],
    cookieOrigin: String(cookie.origin), authError: sawAuthError,
    error: authErrorMessage ?? orgsError ?? errors[0] ?? "Console API returned no organizations",
  };
}

/**
 * Read the Go plan windows for one account.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number,
 *   deadlineMs?: number,
 *   now?: number,
 *   cookie?: string,
 *   cookieName?: string,
 *   cookieOrigin?: string,
 *   cookieDetail?: string,
 *   workspaceId?: string,
 *   stores?: import("../browser/cookies.js").CookieStore[],
 *   allowBrowser?: boolean,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   windows: import("../model.js").QuotaWindow[],
 *   workspaceId: string | null,
 *   planHint: string | null,
 *   strategies: string[],
 *   cookieOrigin: string,
 *   error: string | null,
 * }>}
 */
export async function readGoPlan(options = {}) {
  const now = options.now ?? Date.now();
  const deadlineMs = options.deadlineMs ?? (Date.now() + remainingTimeoutMs(undefined, options.timeoutMs));
  const cookie = options.cookie !== undefined
    ? {
        found: Boolean(options.cookie),
        value: options.cookie,
        origin: options.cookieOrigin ?? "provided",
        detail: options.cookieDetail ?? "provided",
        encryptedOnly: false,
        storeCount: 0,
        name: options.cookieName,
      }
    : await resolveCookieAsync(options);
  if (!cookie.found || !cookie.value) {
    return {
      ok: false,
      windows: [],
      workspaceId: null,
      planHint: null,
      strategies: [],
      cookieOrigin: "none",
      error: `no ${OPENCODE_COOKIE_NAME} cookie: ${cookie.detail}`,
    };
  }

  const apiResult = await fetchGoStatusApi({
    ...options,
    deadlineMs,
    cookie: cookie.value,
    cookieName: cookie.name,
    cookieOrigin: String(cookie.origin),
  });
  if (apiResult.ok) return apiResult;
  if (apiResult.authError) {
    return {
      ok: false,
      windows: [],
      workspaceId: null,
      planHint: null,
      strategies: [],
      cookieOrigin: String(cookie.origin),
      error: `session rejected (${apiResult.error}); the cookie is missing or expired`,
    };
  }
  if (remainingTimeoutMs(deadlineMs, options.timeoutMs) <= 0) {
    return {
      ok: false,
      windows: [],
      workspaceId: null,
      planHint: null,
      strategies: [],
      cookieOrigin: String(cookie.origin),
      error: apiResult.error ?? "request timed out",
    };
  }

  const workspace = options.workspaceId
    ? { workspaceId: options.workspaceId }
    : apiResult.discoveredWorkspaceId
      ? { workspaceId: apiResult.discoveredWorkspaceId, origin: "console-api-orgs" }
      : await discoverWorkspaceId({ ...options, deadlineMs, cookie: cookie.value, cookieName: cookie.name });
  if (!workspace.workspaceId) {
    return {
      ok: false,
      windows: [],
      workspaceId: null,
      planHint: null,
      strategies: [],
      cookieOrigin: String(cookie.origin),
      error: `session found (${cookie.detail}) but no workspace id: ${workspace.error ?? "unknown"}`,
    };
  }

  const url = `${OPENCODE_ORIGIN}/workspace/${encodeURIComponent(workspace.workspaceId)}/go`;
  const page = await fetchPage(url, { ...options, deadlineMs, cookie: cookie.value, cookieName: cookie.name });
  if (!page.ok) {
    return {
      ok: false,
      windows: [],
      workspaceId: workspace.workspaceId,
      planHint: null,
      strategies: [],
      cookieOrigin: String(cookie.origin),
      error: page.redirected
        ? `session rejected (${page.error}); the cookie is missing or expired`
        : `dashboard request failed (${page.error})`,
    };
  }

  const parsed = parseGoDashboard(page.html, { now });
  if (parsed.windows.length === 0) {
    return {
      ok: false,
      windows: [],
      workspaceId: workspace.workspaceId,
      planHint: parsed.planHint,
      strategies: parsed.strategies,
      cookieOrigin: String(cookie.origin),
      error: "dashboard HTML fetched but no usage windows matched (page layout may have changed)",
    };
  }

  return {
    ok: true,
    windows: parsed.windows,
    workspaceId: workspace.workspaceId,
    planHint: parsed.planHint,
    strategies: parsed.strategies,
    cookieOrigin: String(cookie.origin),
    error: null,
  };
}

/**
 * Auth subcommands: OpenCode session capture and credential status inspection.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { loadAgyCredential } from "../../auth/agy-auth.js";
import { describeClaudeCodeSource } from "../../auth/claude-code-auth.js";
import { describeStore, loadCodexCliCredential, loadPiCredentials, resolveAuthPaths } from "../../auth/pi-auth.js";
import { discoverCookieStores, findCookie, isSqliteAvailable } from "../../browser/cookies.js";
import { redact } from "../../http.js";
import { humanReset } from "../../model.js";
import {
  OPENCODE_COOKIE_NAME,
  OPENCODE_COOKIE_NAMES,
  configPaths,
  discoverWorkspaceId,
  readGoPlan,
  resolveCookie,
  writeSecretFile,
} from "../../opencode/session.js";
import { err, out, sleep } from "../output.js";

const OPENCODE_LOGIN_URL = "https://opencode.ai/auth";
const MAX_PASTE_BYTES = 16 * 1024;
const UNSAFE_BROWSER_URL_RE = /[\r\n&|^%<>"!]/;
const WSL_WINDOWS_FIREFOX = [
  "/mnt/c/Program Files/Mozilla Firefox/firefox.exe",
  "/mnt/c/Program Files (x86)/Mozilla Firefox/firefox.exe",
];

/**
 * Candidate native Windows Firefox paths.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
function nativeWindowsFirefoxPaths(env) {
  const candidates = [
    "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    "C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe",
  ];
  if (env.LOCALAPPDATA) {
    candidates.push(join(env.LOCALAPPDATA, "Mozilla Firefox", "firefox.exe"));
  }
  return candidates;
}

function spawnDetached(command, args) {
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a login URL before launching a browser (especially Windows
 * `cmd /c start`), allowing only `http:` / `https:` and rejecting CR/LF and
 * Windows `cmd.exe` metacharacters.
 *
 * @param {unknown} rawUrl
 * @returns {{ ok: true, url: string } | { ok: false, error: string }}
 */
function validateLoginUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    return { ok: false, error: "invalid login URL: expected a non-empty http(s) URL" };
  }
  if (UNSAFE_BROWSER_URL_RE.test(rawUrl)) {
    return { ok: false, error: "invalid login URL: contains disallowed control or shell metacharacters" };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "invalid login URL: malformed URL" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: `invalid login URL: unsupported protocol "${parsed.protocol}"` };
  }
  if (UNSAFE_BROWSER_URL_RE.test(parsed.href)) {
    return { ok: false, error: "invalid login URL: contains disallowed control or shell metacharacters" };
  }
  return { ok: true, url: parsed.href };
}

/**
 * Launch Firefox (or the native Windows browser) at the login URL. Returns how it was launched.
 *
 * @param {string} url
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {{ launched: boolean, via: string, error?: string }}
 */
export function openLogin(url, options = {}) {
  const validated = validateLoginUrl(url);
  if (!validated.ok) {
    return { launched: false, via: "none", error: validated.error };
  }
  const safeUrl = validated.url;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  if (platform === "win32") {
    for (const candidate of nativeWindowsFirefoxPaths(env)) {
      if (!existsSync(candidate)) continue;
      if (spawnDetached(candidate, [safeUrl])) return { launched: true, via: `Windows Firefox (${candidate})` };
    }
    if (spawnDetached("cmd", ["/c", "start", "", safeUrl])) {
      return { launched: true, via: "Windows default browser (cmd /c start)" };
    }
    return { launched: false, via: "none", error: "could not launch a Windows browser" };
  }

  for (const candidate of WSL_WINDOWS_FIREFOX) {
    if (!existsSync(candidate)) continue;
    if (spawnDetached(candidate, [safeUrl])) return { launched: true, via: `Windows Firefox (${candidate})` };
  }
  if (platform === "darwin" || existsSync("/Applications/Firefox.app")) {
    const launched = spawnSync("open", ["-a", "Firefox", safeUrl], { stdio: "ignore", detached: true, timeout: 5000 });
    if (!launched.error && launched.status === 0) return { launched: true, via: "macOS Firefox (open -a Firefox)" };
  }
  for (const command of ["firefox", "firefox-esr", "firefox-bin"]) {
    const result = spawnSync("which", [command], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    });
    if (result.status !== 0) continue;
    if (spawnDetached(command, [safeUrl])) return { launched: true, via: `Firefox (${command})` };
  }
  return { launched: false, via: "none", error: "no Firefox binary found" };
}

/**
 * @param {{
 *   stores?: import("../../browser/cookies.js").CookieStore[],
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   fetchFn?: typeof fetch,
 * }} [options]
 * @returns {Promise<number>}
 */
export async function verifyGoPlan(options = {}) {
  const cookie = resolveCookie({
    stores: options.stores,
    env: options.env,
    home: options.home,
    allowBrowser: true,
  });
  if (!cookie.found || !cookie.value) {
    err(`no opencode.ai session found (${redact(cookie.detail)})`);
    return 1;
  }

  const workspace = await discoverWorkspaceId({
    cookie: cookie.value,
    cookieName: cookie.name,
    stores: options.stores,
    env: options.env,
    home: options.home,
    fetchFn: options.fetchFn,
  });
  if (!workspace.workspaceId) {
    err(`session found but no workspace id (${redact(workspace.error ?? "unknown")})`);
    return 1;
  }
  out(`  workspace: ${workspace.workspaceId}${workspace.origin ? ` (from ${redact(workspace.origin)})` : ""}`);

  const plan = await readGoPlan({
    cookie: cookie.value,
    cookieName: cookie.name,
    workspaceId: workspace.workspaceId,
    env: options.env,
    home: options.home,
    fetchFn: options.fetchFn,
  });
  if (!plan.ok) {
    err(`  dashboard read failed: ${redact(plan.error ?? "unknown")}`);
    return 1;
  }
  out("  Go plan windows:");
  for (const window of plan.windows) {
    const remaining = window.remainingPercent === null ? "n/a" : `${Math.round(window.remainingPercent)}% left`;
    const reset = window.resetsInSec === null ? "" : ` · ${humanReset(window.resetsInSec)}`;
    out(`    ${window.label.padEnd(16)} ${remaining}${reset}`);
  }
  return 0;
}

/**
 * @param {string[]} argv
 * @param {{
 *   sqliteAvailable?: boolean,
 *   stdin?: AsyncIterable<Buffer | string>,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 * }} [options]
 * @returns {Promise<number>}
 */
export async function authOpenCode(argv, options = {}) {
  const paste = argv.includes("--paste");
  const noBrowser = argv.includes("--no-browser");
  let waitSeconds = 180;
  const waitIndex = argv.indexOf("--wait");
  if (waitIndex >= 0) {
    const rawWait = argv[waitIndex + 1];
    const parsedWait = typeof rawWait === "string" && rawWait.trim() !== "" ? Number(rawWait) : NaN;
    if (!Number.isFinite(parsedWait) || parsedWait <= 0) {
      err(
        `invalid value for --wait: ${rawWait === undefined || rawWait.trim() === "" ? "(missing)" : rawWait} (expected a positive number of seconds)`,
      );
      return 2;
    }
    waitSeconds = parsedWait;
  }

  const paths = configPaths({ env: options.env, home: options.home });
  out("OpenCode Go session");
  out(`  config file: ${redact(paths.path)}`);

  if (paste) {
    const input = options.stdin ?? process.stdin;
    /** @type {Buffer[]} */
    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of input) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf-8");
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_PASTE_BYTES) {
        err(`pasted cookie exceeds maximum size of ${MAX_PASTE_BYTES} bytes`);
        return 2;
      }
      chunks.push(buf);
    }
    const value = Buffer.concat(chunks, totalBytes).toString("utf-8").trim();
    if (value === "") {
      err("no cookie received on stdin");
      return 2;
    }
    if (/[\r\n]/.test(value)) {
      err("invalid cookie: must be a single line without CR or LF characters");
      return 2;
    }
    const written = writeSecretFile(paths.path, value);
    if (!written.ok) {
      err(`could not write ${redact(paths.path)}: ${redact(written.error ?? "unknown")}`);
      return 2;
    }
    out(`  stored (0600): ${redact(paths.path)}`);
    return verifyGoPlan({ env: options.env, home: options.home });
  }

  const sqliteAvailable = options.sqliteAvailable ?? isSqliteAvailable();
  if (!sqliteAvailable) {
    err("");
    err("Automatic browser cookie capture requires Node.js >= 22.5 (node:sqlite is unavailable in this runtime).");
    err("Upgrade Node.js to >= 22.5 or paste the cookie manually instead:");
    err("  piquota auth opencode --paste   (get `auth` for opencode.ai from your browser devtools)");
    return 2;
  }

  const env = options.env ?? process.env;
  const home = options.home;
  const stores = discoverCookieStores({ env, home, inspectReadability: true });
  out("  browser stores found:");
  if (stores.length === 0) {
    out("    (none)");
  }
  for (const store of stores) {
    const readable = store.readability === "plaintext";
    const statusLabel = readable ? "readable " : store.readability === "unknown" ? "UNREADABLE" : "ENCRYPTED";
    out(`    ${statusLabel} ${store.browser} ${redact(store.profile)}`);
    if (!readable && store.note) out(`              ${redact(store.note)}`);
  }

  const before = resolveCookie({ env, home, allowBrowser: false });
  if (before.found) {
    out(`  a session is already available via ${before.origin} (${redact(before.detail)})`);
  }

  const readableStores = stores.filter((store) => store.readability === "plaintext");
  if (readableStores.length === 0) {
    err("");
    err("No readable browser cookie store found. Log in with Firefox or Linux Chromium, or paste the cookie:");
    err("  piquota auth opencode --paste   (get `auth` for opencode.ai from your browser devtools)");
    return 2;
  }

  out("");
  if (!noBrowser) {
    const opened = openLogin(OPENCODE_LOGIN_URL);
    out(opened.launched ? `  opened ${OPENCODE_LOGIN_URL} in ${opened.via}` : `  could not launch a browser (${opened.error})`);
    if (!opened.launched) out(`  open manually: ${OPENCODE_LOGIN_URL}`);
  } else {
    out(`  open this URL in your browser: ${OPENCODE_LOGIN_URL}`);
  }
  out("  log in with GitHub, Google or Apple, then click Authorize on the consent screen.");
  out(`  Waiting up to ${waitSeconds}s for the session...`);

  const deadline = Date.now() + waitSeconds * 1000;
  let found = null;
  while (Date.now() < deadline) {
    await sleep(3);
    for (const name of OPENCODE_COOKIE_NAMES) {
      const hit = findCookie({ host: "opencode.ai", name, stores: readableStores });
      if (hit.found && hit.value) {
        found = { ...hit, name, cookie: `${name}=${hit.value}` };
        break;
      }
    }
    if (found) break;
  }

  if (!found) {
    err("");
    err(`No "${OPENCODE_COOKIE_NAME}" cookie for opencode.ai appeared within ${waitSeconds}s.`);
    err("Check that you completed the login in your browser, then re-run this command.");
    return 1;
  }

  out(`  session captured from ${found.store?.browser} ${redact(found.store?.profile ?? "")}`);
  out("  the cookie is read live from the browser store; it is not copied anywhere");
  const code = await verifyGoPlan({
    stores: readableStores,
    home: options.home,
    env: { ...(options.env ?? process.env), OPENCODE_GO_AUTH_COOKIE: found.cookie },
  });
  if (code !== 0) {
    out("");
    out("If the workspace id could not be found, open https://opencode.ai/ once in your browser");
    out("(the app lands on /workspace/<id>), then run: piquota auth opencode");
  }
  return code;
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {Promise<number>}
 */
export async function authStatus(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home;
  out("Credential sources");
  const paths = resolveAuthPaths({ env, home });
  for (const path of paths) {
    const store = describeStore(path);
    out(`  pi store   ${redact(path)} (${store.sizeBytes ?? "?"} bytes)`);
  }
  const loaded = loadPiCredentials({ paths, env, home });
  if (loaded.credentials.length > 0) {
    out(`  pi entries ${loaded.credentials.map((c) => c.family).join(", ")}`);
  }
  const claudeCode = describeClaudeCodeSource({ env, home });
  out(
    `  claude cli ${claudeCode.ok && claudeCode.path ? `${redact(claudeCode.path)} (${claudeCode.plan ?? "oauth"})` : "not found"}`,
  );
  const codexCli = loadCodexCliCredential({ env, home });
  out(`  codex cli  ${codexCli ? `${redact(codexCli.source)} (${codexCli.planType ?? "oauth"})` : "not found"}`);
  const agyCli = loadAgyCredential({ env, home });
  out(`  agy cli    ${agyCli ? redact(agyCli.source) : "not found"}`);
  const hasOpenCodeKey =
    loaded.credentials.some((c) => c.family === "opencode-go" && Boolean(c.key || c.access)) ||
    Boolean(env.OPENCODE_API_KEY);
  const stores = discoverCookieStores({ env, home, inspectReadability: true });
  const cookie = resolveCookie({ stores, env, home });
  out(
    `  opencode   ${hasOpenCodeKey ? "API key configured (GET /zen/go/v1/usage)" : "no API key"}` +
      ` · ${cookie.found ? `cookie via ${cookie.origin} — ${redact(cookie.detail)}` : `no cookie (${redact(cookie.detail)})`}`,
  );
  const ocPaths = configPaths({ env, home });
  const workspaceCached = existsSync(ocPaths.workspacePath) || existsSync(ocPaths.legacyWorkspacePath);
  out(`  workspace  ${workspaceCached ? "cached" : "not cached"}`);

  out("  browser stores:");
  for (const store of stores) {
    const statusLabel =
      store.readability === "plaintext" ? "readable " : store.readability === "unknown" ? "UNREADABLE" : "ENCRYPTED";
    out(`    ${statusLabel} ${store.browser} ${redact(store.profile)}`);
    if (store.readability !== "plaintext" && store.note) out(`              ${redact(store.note)}`);
  }
  return 0;
}

/**
 * @param {string} sub
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
export async function runAuthCommand(sub, argv) {
  if (sub === "opencode") return authOpenCode(argv);
  if (sub === "status") return authStatus();
  err(`unknown auth action: ${sub}`);
  return 2;
}

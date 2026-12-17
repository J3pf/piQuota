/**
 * auth.json parsing tests. All fixtures contain plainly fake tokens.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  checkFreshness,
  expiresInMinutes,
  loadCodexCliCredential,
  loadPiCredentials,
  normalizeCodexSourceMode,
  normalizeCredential,
  readAuthStore,
  resolveAuthPaths,
} from "../src/auth/pi-auth.js";
import { extractChatGptAccountId, extractChatGptPlanType, extractEmail, decodeJwtPayload } from "../src/auth/jwt.js";
import { clearAgyBinaryCache, resolveAgyBinary } from "../src/auth/agy-auth.js";
import { makeFakeJwt } from "./helpers.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-auth.json", import.meta.url));

test("readAuthStore normalizes all four Pi providers", () => {
  const { credentials, warnings } = readAuthStore(FIXTURE);
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    credentials.map((credential) => credential.family).sort(),
    ["antigravity", "claude", "codex", "opencode-go"],
  );

  const byFamily = Object.fromEntries(credentials.map((credential) => [credential.family, credential]));
  assert.equal(byFamily.codex.kind, "oauth");
  assert.equal(byFamily.codex.accountId, "acct_fixture");
  assert.equal(byFamily.codex.label, "Codex (Pi)");
  assert.equal(byFamily.claude.access.startsWith("sk-ant-oat"), true);
  assert.equal(byFamily.antigravity.projectId, "fixture-project");
  assert.equal(byFamily["opencode-go"].kind, "api_key");
  assert.equal(byFamily["opencode-go"].label, "OpenCode Go (Pi)");
});

test("stored credentials never carry an unknown provider", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-quota-auth-"));
  const path = join(directory, "auth.json");
  writeFileSync(
    path,
    JSON.stringify({
      "some-other-provider": { type: "oauth", access: "not-ours" },
      anthropic: { type: "oauth", access: "sk-ant-oat01-fake", refresh: "sk-ant-ort01-fake" },
    }),
  );
  const { credentials } = readAuthStore(path);
  assert.equal(credentials.length, 1);
  assert.equal(credentials[0].family, "claude");
});

test("an unreadable or corrupt store degrades with a warning instead of throwing", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-quota-auth-"));
  const broken = join(directory, "auth.json");
  writeFileSync(broken, "{ not json");
  const result = readAuthStore(broken);
  assert.deepEqual(result.credentials, []);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /invalid JSON/);

  const missing = readAuthStore(join(directory, "nope.json"));
  assert.equal(missing.warnings.length, 1);
});

test("Codex identity is read from the JWT payload, never verified", () => {
  const access = makeFakeJwt({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_from_jwt", chatgpt_plan_type: "pro" },
    "https://api.openai.com/profile": { email: "fixture@example.com" },
    exp: 1_893_456_000,
  });
  assert.equal(extractChatGptAccountId(access), "acct_from_jwt");
  assert.equal(extractChatGptPlanType(access), "pro");
  assert.equal(extractEmail(access), "fixture@example.com");
  assert.equal(decodeJwtPayload(access)?.exp, 1_893_456_000);
  assert.equal(decodeJwtPayload("not-a-jwt"), null);

  const credential = normalizeCredential("openai-codex", { type: "oauth", access, refresh: "rt.1.fake" }, "/tmp/auth.json");
  assert.ok(credential);
  assert.equal(credential.accountId, "acct_from_jwt");
  assert.equal(credential.planType, "pro");
  assert.equal(credential.expiresAtMs, 1_893_456_000_000);
});

test("identity never exposes the token and is stable for the same account", () => {
  const access = "sk-ant-oat01-FAKE-fixture-token";
  const first = normalizeCredential("anthropic", { type: "oauth", access }, "/a/auth.json");
  const second = normalizeCredential("anthropic", { type: "oauth", access }, "/b/auth.json");
  assert.ok(first && second);
  assert.equal(first.identity, second.identity);
  assert.equal(first.identity.includes(access), false);
});

test("accounts present in two stores are de-duplicated, not doubled", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-quota-auth-"));
  const linuxHome = join(directory, "linux", ".pi", "agent");
  const windowsHome = join(directory, "windows", ".pi", "agent");
  for (const home of [linuxHome, windowsHome]) {
    writeFileSync(join(mkdirp(home), "auth.json"), JSON.stringify({
      anthropic: { type: "oauth", access: "sk-ant-oat01-FAKE-shared", refresh: "sk-ant-ort01-FAKE-shared" },
    }));
  }

  const result = loadPiCredentials({ paths: [join(linuxHome, "auth.json"), join(windowsHome, "auth.json")] });
  assert.equal(result.credentials.length, 1);
  assert.equal(result.paths.length, 2);
});

test("resolveAuthPaths honours an explicit override and does not scan the Windows drive", () => {
  const paths = resolveAuthPaths({
    env: { PI_AUTH_PATH: "/explicit/auth.json", PI_QUOTA_AUTH_PATH: "/explicit/primary.json" },
    home: "/home/fixture",
    usersRoot: "/mnt/c/Users",
  });
  assert.deepEqual(paths, ["/explicit/primary.json", "/explicit/auth.json"]);
});

test("freshness is derived from the stored expiry and never refreshes", () => {
  const credential = normalizeCredential("anthropic", {
    type: "oauth",
    access: "sk-ant-oat01-fake",
    expires: 1_000_000_000_000,
  }, "/tmp/auth.json");
  assert.ok(credential);
  const expired = checkFreshness(credential, 2_000_000_000_000);
  assert.equal(expired.fresh, false);
  assert.ok((expired.expiresInMin ?? 0) < 0);

  const withoutExpiry = normalizeCredential("opencode-go", { type: "api_key", key: "sk-fake" }, "/tmp/auth.json");
  assert.ok(withoutExpiry);
  assert.equal(checkFreshness(withoutExpiry).fresh, true);
});

test("loadCodexCliCredential honours CODEX_HOME and PI_QUOTA_CODEX_SOURCE without reading refresh_token", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-codex-home-"));
  const codexHome = join(dir, "custom-codex");
  mkdirSync(codexHome, { recursive: true });
  const access = makeFakeJwt({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_codex_home", chatgpt_plan_type: "plus" },
    "https://api.openai.com/profile": { email: "codex-home@example.com" },
    exp: 1_893_456_000,
  });
  writeFileSync(
    join(codexHome, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: access, refresh_token: "rt_never_exposed", account_id: "acct_codex_home" },
    }),
  );

  assert.equal(normalizeCodexSourceMode("cli"), "codex-cli");
  assert.equal(normalizeCodexSourceMode("pi"), "pi");
  assert.equal(normalizeCodexSourceMode(undefined), "auto");

  const cred = loadCodexCliCredential({ home: dir, env: { CODEX_HOME: codexHome } });
  assert.ok(cred);
  assert.equal(cred.source, join(codexHome, "auth.json"));
  assert.equal(cred.sourceKind, "codex-cli");
  assert.equal(cred.accountId, "acct_codex_home");
  assert.equal(cred.refresh, undefined);
  assert.equal(JSON.stringify(cred).includes("rt_never_exposed"), false);

  assert.equal(loadCodexCliCredential({ home: dir, env: { CODEX_HOME: codexHome, PI_QUOTA_CODEX_SOURCE: "pi" } }), null);
});

test("decodeJwtPayload requires three segments and extractors accept pre-decoded payloads", () => {
  const payload = {
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_predecoded", chatgpt_plan_type: "team" },
    "https://api.openai.com/profile": { email: "predecoded@example.com" },
    exp: 1_893_456_000,
  };
  const jwt = makeFakeJwt(payload);
  const twoPart = jwt.split(".").slice(0, 2).join(".");
  const fourPart = `${jwt}.extra`;
  assert.equal(decodeJwtPayload(twoPart), null);
  assert.equal(decodeJwtPayload(fourPart), null);

  const decoded = decodeJwtPayload(jwt);
  assert.ok(decoded);
  assert.equal(extractChatGptAccountId(decoded), "acct_predecoded");
  assert.equal(extractChatGptPlanType(decoded), "team");
  assert.equal(extractEmail(decoded), "predecoded@example.com");
});

test("loadPiCredentials prefers fresher expiresAtMs when the same account appears in multiple stores", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-dedup-fresh-"));
  const storeA = join(dir, "store-a.json");
  const storeB = join(dir, "store-b.json");
  const NOW = 1_800_000_000_000;

  writeFileSync(
    storeA,
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "codex-expired-token",
        expires: NOW - 60_000,
        accountId: "acct_shared",
      },
    }),
  );
  writeFileSync(
    storeB,
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "codex-fresh-token",
        expires: NOW + 3_600_000,
        accountId: "acct_shared",
      },
    }),
  );

  const result = loadPiCredentials({ paths: [storeA, storeB], now: NOW });
  assert.equal(result.credentials.length, 1);
  assert.equal(result.credentials[0].access, "codex-fresh-token");
  assert.equal(result.credentials[0].source, storeB);

  // Reverse order: fresh first must not be overwritten by older duplicate.
  const reverse = loadPiCredentials({ paths: [storeB, storeA], now: NOW });
  assert.equal(reverse.credentials.length, 1);
  assert.equal(reverse.credentials[0].access, "codex-fresh-token");
  assert.equal(reverse.credentials[0].source, storeB);
});

test("expiresInMinutes never returns 0 across (-30s, +30s) and normalizeCredential omits Claude/Codex refresh tokens", () => {
  const NOW = 1_800_000_000_000;
  assert.equal(expiresInMinutes(NOW + 1, NOW), 1);
  assert.equal(expiresInMinutes(NOW + 29_999, NOW), 1);
  assert.equal(expiresInMinutes(NOW, NOW), -1);
  assert.equal(expiresInMinutes(NOW - 1, NOW), -1);
  assert.equal(expiresInMinutes(NOW - 29_999, NOW), -1);
  assert.equal(expiresInMinutes(NOW + 120_000, NOW), 2);
  assert.equal(expiresInMinutes(NOW - 120_000, NOW), -2);
  assert.equal(expiresInMinutes(null, NOW), null);

  const almostExpired = normalizeCredential(
    "anthropic",
    { type: "oauth", access: "sk-ant-oat01-fake", refresh: "sk-ant-ort01-ROTATING", expires: NOW + 15_000 },
    "/tmp/auth.json",
  );
  assert.ok(almostExpired);
  assert.equal(almostExpired.refresh, undefined, "Claude refresh token must never be retained in memory");
  assert.equal(JSON.stringify(almostExpired).includes("sk-ant-ort01-ROTATING"), false);
  const freshCheck = checkFreshness(almostExpired, NOW);
  assert.equal(freshCheck.fresh, true);
  assert.equal(freshCheck.expiresInMin, 1);

  const justExpired = normalizeCredential(
    "openai-codex",
    { type: "oauth", access: "codex-access", refresh: "rt.1.ROTATING", expires: NOW - 15_000 },
    "/tmp/auth.json",
  );
  assert.ok(justExpired);
  assert.equal(justExpired.refresh, undefined, "Codex refresh token must never be retained in memory");
  assert.equal(JSON.stringify(justExpired).includes("rt.1.ROTATING"), false);
  const expiredCheck = checkFreshness(justExpired, NOW);
  assert.equal(expiredCheck.fresh, false);
  assert.equal(expiredCheck.expiresInMin, -1);

  // Non-rotating / required refresh tokens (antigravity, copilot) are preserved.
  const agy = normalizeCredential("antigravity", { type: "oauth", access: "ya29.fake", refresh: "1//KEEP" }, "/tmp/auth.json");
  assert.equal(agy?.refresh, "1//KEEP");
  const copilot = normalizeCredential("github-copilot", { type: "oauth", access: "tid=1", refresh: "ghu_KEEP" }, "/tmp/auth.json");
  assert.equal(copilot?.refresh, "ghu_KEEP");
});

test("L2-5 & P2-3: Copilot/Antigravity dedup uses refresh token + family alias, and resolveAgyBinary memoizes with cache clear", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-l25-"));
  try {
    const storeA = join(dir, "linux.json");
    const storeB = join(dir, "wsl.json");
    const NOW = 1_800_000_000_000;

    writeFileSync(
      storeA,
      JSON.stringify({
        "github-copilot": { type: "oauth", access: "tid=old_access", refresh: "ghu_SHARED_REFRESH", expires: NOW - 60_000 },
        antigravity: { type: "oauth", access: "ya29.old_access", refresh: "1//SHARED_AGY_REFRESH", expires: NOW - 60_000 },
      }),
    );
    writeFileSync(
      storeB,
      JSON.stringify({
        copilot: { type: "oauth", access: "tid=new_access", refresh: "ghu_SHARED_REFRESH", expires: NOW + 3_600_000 },
        antigravity: { type: "oauth", access: "ya29.new_access", refresh: "1//SHARED_AGY_REFRESH", expires: NOW + 3_600_000 },
      }),
    );

    const loaded = loadPiCredentials({ paths: [storeA, storeB], now: NOW });
    const copilots = loaded.credentials.filter((c) => c.family === "copilot");
    const agys = loaded.credentials.filter((c) => c.family === "antigravity");
    assert.equal(copilots.length, 1, "github-copilot and copilot aliases with same refresh token must deduplicate");
    assert.equal(copilots[0].access, "tid=new_access");
    assert.equal(agys.length, 1, "antigravity entries with same refresh token and rotated access must deduplicate");
    assert.equal(agys[0].access, "ya29.new_access");

    // P2-3: resolveAgyBinary caches misses/hits by (PATH, home, platform) and clearAgyBinaryCache invalidates.
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const opts = { env: { PATH: binDir }, home: dir, platform: "linux" };
    assert.equal(resolveAgyBinary(opts), null);
    const agyPath = join(binDir, "agy");
    writeFileSync(agyPath, "#!/bin/sh\nexit 0\n");
    chmodSync(agyPath, 0o755);
    assert.equal(resolveAgyBinary(opts), null, "memoized miss should hold within TTL");
    clearAgyBinaryCache();
    assert.equal(resolveAgyBinary(opts), agyPath, "after clearAgyBinaryCache, newly installed agy is found");
  } finally {
    clearAgyBinaryCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * @param {string} path
 * @returns {string}
 */
function mkdirp(path) {
  mkdirSync(path, { recursive: true });
  return path;
}

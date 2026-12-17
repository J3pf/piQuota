/**
 * Claude Code CLI credential source.
 *
 * The `pi-claude-code-provider` package never stores anything in Pi's auth store:
 * it drives the installed `claude` executable, which owns
 * `~/.claude/.credentials.json`. These tests pin the read-only contract for that
 * second Claude source, using synthetic files only.
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  claudeCodeCandidatePaths,
  claudeCodeProfilePaths,
  describeClaudeCodeSource,
  loadClaudeCodeCredential,
  loadClaudeCodeCredentialAsync,
  KEYCHAIN_SERVICE,
  OAUTH_REFRESH_LOCK_NAME,
  readClaudeCodeKeychainAsync,
  readClaudeCodeProfile,
  recoverStaleClaudeLock,
  resolveClaudeCodeCredentialPaths,
} from "../src/auth/claude-code-auth.js";

const FAKE_ACCESS = "sk-ant-oat01-FAKE-claude-code-access";
const FAKE_REFRESH = "sk-ant-ort01-FAKE-claude-code-refresh";
const EXPIRES_AT_MS = 1_893_456_000_000;

/**
 * A synthetic Claude Code home: `.claude/.credentials.json` plus `.claude.json`.
 *
 * @param {{ access?: string, refresh?: string, expiresAt?: number | null, subscriptionType?: string }} [options]
 * @returns {{ home: string, credentialsPath: string, profilePath: string }}
 */
function makeClaudeCodeHome(options = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-code-"));
  const dir = join(home, ".claude");
  mkdirSync(dir, { recursive: true });

  const oauth = {
    accessToken: options.access ?? FAKE_ACCESS,
    refreshToken: options.refresh ?? FAKE_REFRESH,
    expiresAt: options.expiresAt === undefined ? EXPIRES_AT_MS : options.expiresAt,
    refreshTokenExpiresAt: EXPIRES_AT_MS,
    scopes: ["user:inference", "user:profile", "user:sessions:claude_code"],
    subscriptionType: options.subscriptionType ?? "pro",
    rateLimitTier: "default_claude_ai",
  };

  const credentialsPath = join(dir, ".credentials.json");
  writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: oauth }, null, 2));

  const profilePath = join(home, ".claude.json");
  writeFileSync(
    profilePath,
    JSON.stringify({
      oauthAccount: {
        emailAddress: "fixture@example.com",
        displayName: "Fixture",
        organizationType: "claude_pro",
      },
      userID: "fixture-user-id",
      projects: { "/a/really/long/project/path": { history: [] } },
    }),
  );

  // Tests must never scan the developer's real /mnt/c/Users.
  const usersRoot = join(home, "no-windows-profiles");
  return { home, usersRoot, credentialsPath, profilePath };
}

test("the credential file is discovered at ~/.claude/.credentials.json", () => {
  const { credentialsPath, home, usersRoot } = makeClaudeCodeHome();
  assert.deepEqual(resolveClaudeCodeCredentialPaths({ home, usersRoot, env: {}, platform: "linux" }), [credentialsPath]);
});

test("CLAUDE_CONFIG_DIR relocates the credential file, as Claude Code itself does", () => {
  const { credentialsPath, home, usersRoot } = makeClaudeCodeHome();
  const nested = join(home, "custom-config");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, ".credentials.json"), readFileSync(credentialsPath, "utf-8"));

  const paths = resolveClaudeCodeCredentialPaths({ home, usersRoot, env: { CLAUDE_CONFIG_DIR: nested }, platform: "linux" });
  assert.deepEqual(paths, [join(nested, ".credentials.json")]);
});

test("an explicit override is the only candidate, and is used verbatim", () => {
  const { credentialsPath, home, usersRoot } = makeClaudeCodeHome();
  const env = { PI_QUOTA_CLAUDE_CODE_CREDENTIALS: join(home, "relocated.json") };

  assert.deepEqual(claudeCodeCandidatePaths({ home, usersRoot, env, platform: "linux" }), [join(home, "relocated.json")]);
  assert.deepEqual(resolveClaudeCodeCredentialPaths({ home, usersRoot, env, platform: "linux" }), [], "a missing override yields nothing");

  writeFileSync(join(home, "relocated.json"), readFileSync(credentialsPath, "utf-8"));
  assert.deepEqual(resolveClaudeCodeCredentialPaths({ home, usersRoot, env, platform: "linux" }), [join(home, "relocated.json")]);
});

test("only existing files are offered as candidates", () => {
  const empty = mkdtempSync(join(tmpdir(), "pi-quota-no-claude-"));
  const usersRoot = join(empty, "no-windows-profiles");
  assert.deepEqual(resolveClaudeCodeCredentialPaths({ home: empty, usersRoot, env: {}, platform: "linux" }), []);
  assert.deepEqual(claudeCodeCandidatePaths({ home: empty, usersRoot, env: {}, platform: "linux" }), [join(empty, ".claude", ".credentials.json")]);
});

test("a readable store yields an access token, an expiry and the subscription plan", () => {
  const { credentialsPath, home, usersRoot } = makeClaudeCodeHome();
  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux" });

  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential.provider, "claude-code");
  assert.equal(loaded.credential.family, "claude");
  assert.equal(loaded.credential.label, "Claude (Pi)");
  assert.equal(loaded.credential.sourceKind, "claude-code");
  assert.equal(loaded.credential.source, credentialsPath);
  assert.equal(loaded.credential.access, FAKE_ACCESS);
  assert.equal(loaded.credential.expiresAtMs, EXPIRES_AT_MS);
  assert.equal(loaded.credential.planType, "pro");
  assert.equal(loaded.credential.kind, "oauth");
});

test("the refresh token is never carried, so nothing downstream can rotate it", () => {
  const { home, usersRoot } = makeClaudeCodeHome();
  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux" });

  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential.refresh, undefined);
  assert.equal(JSON.stringify(loaded).includes(FAKE_REFRESH), false, "the refresh token must not leave the reader");
});

test("reading the store never writes to it", () => {
  const { credentialsPath, home, usersRoot } = makeClaudeCodeHome();
  const before = readFileSync(credentialsPath);
  chmodSync(credentialsPath, 0o400);

  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux" });
  assert.equal(loaded.ok, true);

  chmodSync(credentialsPath, 0o600);
  assert.deepEqual(readFileSync(credentialsPath), before, "the Claude Code store must stay byte-identical");
});

test("the account e-mail is read from Claude Code's own profile, never from the token", () => {
  const { home, usersRoot } = makeClaudeCodeHome();
  const profile = readClaudeCodeProfile({ home, usersRoot, env: {} });

  assert.equal(profile.email, "fixture@example.com");
  assert.equal(profile.displayName, "Fixture");
  assert.equal(profile.organizationType, "claude_pro");

  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux" });
  assert.equal(loaded.credential.email, "fixture@example.com");
  assert.equal(loaded.credential.identity, "fixture@example.com");
});

test("a huge Claude Code profile is never echoed back, only its account fields", () => {
  const { home, usersRoot } = makeClaudeCodeHome();
  const profile = readClaudeCodeProfile({ home, usersRoot, env: {} });
  assert.equal(JSON.stringify(profile).includes("/a/really/long/project/path"), false);
  assert.equal(Object.keys(profile).sort().join(","), "displayName,email,organizationType");
});

test("a missing store degrades with an actionable message instead of throwing", () => {
  const empty = mkdtempSync(join(tmpdir(), "pi-quota-no-claude-"));
  const loaded = loadClaudeCodeCredential({ home: empty, usersRoot: join(empty, "no-windows-profiles"), env: {}, platform: "linux" });

  assert.equal(loaded.ok, false);
  assert.equal(loaded.credential, null);
  assert.match(loaded.error, /Claude Code/);
  assert.match(loaded.error, /\.claude\/\.credentials\.json/);
});

test("a corrupt store degrades instead of throwing", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-bad-claude-"));
  const usersRoot = join(home, "no-windows-profiles");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), "{ this is not json");

  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux" });
  assert.equal(loaded.ok, false);
  assert.match(loaded.error, /cannot parse/);
});

test("a store without an access token degrades instead of reporting an empty account", () => {
  const { home, usersRoot } = makeClaudeCodeHome({ access: "" });
  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux" });
  assert.equal(loaded.ok, false);
  assert.match(loaded.error, /no Claude Code access token/);
});

test("a store with no expiry still loads, so freshness is simply unknown", () => {
  const { home, usersRoot } = makeClaudeCodeHome({ expiresAt: null });
  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux" });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential.expiresAtMs, null);
});

const FIXED_NOW = 1_800_000_000_000;

test("describeClaudeCodeSource reports paths and never token material", () => {
  const { credentialsPath, home, usersRoot } = makeClaudeCodeHome();
  const described = describeClaudeCodeSource({ home, usersRoot, env: {}, platform: "linux", now: FIXED_NOW });

  assert.equal(described.ok, true);
  assert.equal(described.path, credentialsPath);
  assert.equal(described.paths.includes(credentialsPath), true);
  assert.equal(described.hasAccessToken, true);
  assert.equal(described.hasRefreshToken, true);
  assert.equal(described.expiresInMin, Math.round((EXPIRES_AT_MS - FIXED_NOW) / 60000));
  assert.equal(described.expiresInMin > 0, true);
  assert.equal(JSON.stringify(described).includes(FAKE_ACCESS), false);
  assert.equal(JSON.stringify(described).includes(FAKE_REFRESH), false);
});

test("describeClaudeCodeSource explains an empty search without throwing", () => {
  const empty = mkdtempSync(join(tmpdir(), "pi-quota-no-claude-"));
  const described = describeClaudeCodeSource({ home: empty, usersRoot: join(empty, "no-windows-profiles"), env: {}, platform: "linux", now: FIXED_NOW });
  assert.equal(described.ok, false);
  assert.deepEqual(described.paths, []);
  assert.match(described.error, /Claude Code/);
});

test("default loadClaudeCodeCredential is strictly read-only and reports a stale lock without deleting it", () => {
  const { home, usersRoot } = makeClaudeCodeHome();
  const claudeDir = join(home, ".claude");
  const lockDir = join(claudeDir, OAUTH_REFRESH_LOCK_NAME);
  mkdirSync(lockDir);
  const tenMinutesAgo = (FIXED_NOW - 600_000) / 1000;
  utimesSync(lockDir, tenMinutesAgo, tenMinutesAgo);

  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux", now: FIXED_NOW });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.recoveredLock, null);
  assert.equal(loaded.staleLock?.lockPath, lockDir);
  assert.ok((loaded.staleLock?.ageMs ?? 0) >= 599_000);
  assert.equal(existsSync(lockDir), true, "default read-only load must never mutate ~/.claude/");

  const described = describeClaudeCodeSource({ home, usersRoot, env: {}, platform: "linux", now: FIXED_NOW });
  assert.equal(described.hasStaleLock, true);
  assert.ok((described.lockAgeSec ?? 0) >= 599);
});

test("an abandoned .oauth_refresh.lock is cleaned up when recoverStaleLock is explicitly enabled", () => {
  const { home, usersRoot } = makeClaudeCodeHome();
  const claudeDir = join(home, ".claude");
  const lockDir = join(claudeDir, OAUTH_REFRESH_LOCK_NAME);
  mkdirSync(lockDir);
  const tenMinutesAgo = (FIXED_NOW - 600_000) / 1000;
  utimesSync(lockDir, tenMinutesAgo, tenMinutesAgo);

  assert.equal(existsSync(lockDir), true);

  const loaded = loadClaudeCodeCredential({
    home,
    usersRoot,
    env: {},
    platform: "linux",
    now: FIXED_NOW,
    recoverStaleLock: true,
  });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.recoveredLock?.recovered, true);
  assert.equal(loaded.staleLock, null);
  assert.equal(existsSync(lockDir), false, "the stale lock directory must be deleted when opted in");
});

test("a recent .oauth_refresh.lock (< staleMs) is not removed even when recoverStaleLock is enabled", () => {
  const { home, usersRoot } = makeClaudeCodeHome();
  const claudeDir = join(home, ".claude");
  const lockDir = join(claudeDir, OAUTH_REFRESH_LOCK_NAME);
  mkdirSync(lockDir);
  const thirtySecondsAgo = (FIXED_NOW - 30_000) / 1000;
  utimesSync(lockDir, thirtySecondsAgo, thirtySecondsAgo);

  assert.equal(existsSync(lockDir), true);

  const loaded = loadClaudeCodeCredential({
    home,
    usersRoot,
    env: {},
    platform: "linux",
    now: FIXED_NOW,
    staleMs: 120_000,
    recoverStaleLock: true,
  });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.recoveredLock, null);
  assert.equal(existsSync(lockDir), true, "a fresh lock must be preserved");
});


// --- macOS Keychain source -------------------------------------------------

const keychainBlob = (oauth = {}) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: FAKE_ACCESS,
      refreshToken: FAKE_REFRESH,
      expiresAt: EXPIRES_AT_MS,
      subscriptionType: "pro",
      rateLimitTier: "default_claude_ai",
      ...oauth,
    },
  });

test("keychain: darwin with no credentials file falls back to the Keychain item", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-keychain-"));
  const loaded = loadClaudeCodeCredential({ home, env: {}, platform: "darwin", keychainReader: () => keychainBlob() });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential.access, FAKE_ACCESS);
  assert.equal(loaded.credential.planType, "pro");
  assert.equal(loaded.credential.source, `macOS Keychain (${KEYCHAIN_SERVICE})`);
  assert.equal(JSON.stringify(loaded).includes(FAKE_REFRESH), false, "refresh token must not be carried");
});

test("keychain: a credentials file still wins over the Keychain", () => {
  const { home } = makeClaudeCodeHome({ access: "from-file" });
  const loaded = loadClaudeCodeCredential({ home, env: {}, platform: "darwin", keychainReader: () => keychainBlob() });
  assert.equal(loaded.credential.access, "from-file");
});

test("keychain: ignored off darwin, with an explicit path, or with a relocated config dir", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-keychain-"));
  const reader = () => keychainBlob();
  assert.equal(loadClaudeCodeCredential({ home, env: {}, platform: "linux", usersRoot: join(home, "none"), keychainReader: reader }).ok, false);
  assert.equal(loadClaudeCodeCredential({ home, env: { CLAUDE_CONFIG_DIR: join(home, "x") }, platform: "darwin", keychainReader: reader }).ok, false);
  assert.equal(loadClaudeCodeCredential({ home, env: {}, platform: "darwin", paths: [], keychainReader: reader }).ok, false);
});

test("keychain: unreadable or malformed items degrade into a message, never a throw", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-keychain-"));
  for (const keychainReader of [() => null, () => "not json", () => "{}", () => keychainBlob({ accessToken: "" })]) {
    const loaded = loadClaudeCodeCredential({ home, env: {}, platform: "darwin", keychainReader });
    assert.equal(loaded.ok, false);
    assert.match(loaded.error, /Keychain/);
  }
});

test("keychain: describeClaudeCodeSource reports presence only, never token values", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-keychain-"));
  const described = describeClaudeCodeSource({ home, env: {}, platform: "darwin", keychainReader: () => keychainBlob() });
  assert.equal(described.ok, true);
  assert.equal(described.hasAccessToken, true);
  assert.equal(described.hasRefreshToken, true);
  assert.equal(described.plan, "pro");
  assert.equal(JSON.stringify(described).includes(FAKE_ACCESS), false);
});

test("keychain: hex-encoded output from security find-generic-password -w is decoded and parsed", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-keychain-hex-"));
  const hexPayload = Buffer.from(keychainBlob({ expiresAt: Math.floor(EXPIRES_AT_MS / 1000) }), "utf-8").toString("hex");
  const loaded = loadClaudeCodeCredential({ home, env: {}, platform: "darwin", keychainReader: () => hexPayload });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential.access, FAKE_ACCESS);
  assert.equal(loaded.credential.expiresAtMs, EXPIRES_AT_MS);
});

test("recoverStaleClaudeLock refuses to remove a regular file at .oauth_refresh.lock", () => {
  const { home, usersRoot } = makeClaudeCodeHome();
  const lockFile = join(home, ".claude", OAUTH_REFRESH_LOCK_NAME);
  writeFileSync(lockFile, "not-a-directory", "utf-8");
  const tenMinutesAgo = (FIXED_NOW - 600_000) / 1000;
  utimesSync(lockFile, tenMinutesAgo, tenMinutesAgo);

  const loaded = loadClaudeCodeCredential({
    home,
    usersRoot,
    env: {},
    platform: "linux",
    now: FIXED_NOW,
    recoverStaleLock: true,
  });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.recoveredLock, null);
  assert.equal(existsSync(lockFile), true, "non-directory lock path must never be recursively deleted");
});

test("Linux credentials file with sibling mcpOAuth reads claudeAiOauth accessToken and expiresAt intact", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-mcp-"));
  const usersRoot = join(home, "no-windows-profiles");
  const claudeDir = join(home, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  const credPath = join(claudeDir, ".credentials.json");
  writeFileSync(
    credPath,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: FAKE_ACCESS,
        refreshToken: FAKE_REFRESH,
        expiresAt: EXPIRES_AT_MS,
        subscriptionType: "pro",
        rateLimitTier: "default_claude_ai",
      },
      mcpOAuth: {
        "example|1234": {
          serverName: "example",
          accessToken: "mcp-token-must-never-be-used",
          refreshToken: "mcp-refresh-must-never-be-used",
          expiresAt: EXPIRES_AT_MS + 999_999,
        },
      },
    }),
  );

  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux" });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential.access, FAKE_ACCESS);
  assert.equal(loaded.credential.expiresAtMs, EXPIRES_AT_MS);
  assert.equal(loaded.credential.planType, "pro");
  assert.equal(loaded.credential.rateLimitTier, "default_claude_ai");
  assert.equal(JSON.stringify(loaded).includes("mcp-token-must-never-be-used"), false);

  const described = describeClaudeCodeSource({ home, usersRoot, env: {}, platform: "linux", now: EXPIRES_AT_MS - 3_600_000 });
  assert.equal(described.ok, true);
  assert.equal(described.hasAccessToken, true);
  assert.equal(described.hasRefreshToken, true);
  assert.equal(described.expiresInMin, 60);
  assert.equal(described.plan, "pro");
});

test("Linux credentials file with empty claudeAiOauth tokens and populated mcpOAuth reports missing access token without leaking mcpOAuth", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-empty-mcp-"));
  const usersRoot = join(home, "no-windows-profiles");
  const claudeDir = join(home, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  const credPath = join(claudeDir, ".credentials.json");
  writeFileSync(
    credPath,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "",
        refreshToken: "",
        expiresAt: 0,
        refreshTokenExpiresAt: EXPIRES_AT_MS,
        scopes: ["user:inference"],
        subscriptionType: "pro",
        rateLimitTier: "default_claude_ai",
      },
      mcpOAuth: {
        "lovable|90f57e40d8583ff0": {
          serverName: "lovable",
          accessToken: "mcp-token-not-claude-ai",
          expiresAt: EXPIRES_AT_MS,
        },
      },
    }),
  );

  const loaded = loadClaudeCodeCredential({ home, usersRoot, env: {}, platform: "linux" });
  assert.equal(loaded.ok, false);
  assert.match(loaded.error, /no Claude Code access token/);
  assert.equal(JSON.stringify(loaded).includes("mcp-token-not-claude-ai"), false);

  const described = describeClaudeCodeSource({ home, usersRoot, env: {}, platform: "linux" });
  assert.equal(described.ok, false);
  assert.equal(described.path, credPath);
  assert.equal(described.hasAccessToken, false);
  assert.equal(described.hasRefreshToken, false);
  assert.equal(described.expiresInMin, null);
  assert.equal(described.plan, "pro");
  assert.match(described.error ?? "", /no Claude Code access token/);
});

test("an empty stub in the first Claude Code path falls through to the next candidate store or Keychain", () => {
  const home = mkdtempSync(join(tmpdir(), "pi-quota-claude-fallthrough-"));
  const stubPath = join(home, "stub.json");
  const validPath = join(home, "valid.json");
  writeFileSync(
    stubPath,
    JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0, subscriptionType: "pro" } }),
  );
  writeFileSync(
    validPath,
    JSON.stringify({ claudeAiOauth: { accessToken: FAKE_ACCESS, refreshToken: FAKE_REFRESH, expiresAt: EXPIRES_AT_MS, subscriptionType: "max" } }),
  );

  const loaded = loadClaudeCodeCredential({ paths: [stubPath, validPath], env: {}, platform: "linux" });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential.source, validPath);
  assert.equal(loaded.credential.access, FAKE_ACCESS);
  assert.equal(loaded.credential.planType, "max");

  const described = describeClaudeCodeSource({ paths: [stubPath, validPath], env: {}, platform: "linux", now: EXPIRES_AT_MS - 1_800_000 });
  assert.equal(described.ok, true);
  assert.equal(described.path, validPath);
  assert.equal(described.hasAccessToken, true);
  assert.equal(described.expiresInMin, 30);

  // On macOS, an empty stub file falls through to Keychain.
  const darwinHome = mkdtempSync(join(tmpdir(), "pi-quota-claude-darwin-stub-"));
  mkdirSync(join(darwinHome, ".claude"), { recursive: true });
  writeFileSync(
    join(darwinHome, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "", expiresAt: 0, subscriptionType: "pro" } }),
  );
  const fromKeychain = loadClaudeCodeCredential({ home: darwinHome, env: {}, platform: "darwin", keychainReader: () => keychainBlob() });
  assert.equal(fromKeychain.ok, true);
  assert.equal(fromKeychain.credential.source, `macOS Keychain (${KEYCHAIN_SERVICE})`);
});

test("expired Claude Code file credentials fall through to fresher files or Keychain, and remain fallback if none are fresh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-claude-expired-fallthrough-"));
  const expiredPath = join(dir, "expired.json");
  const freshPath = join(dir, "fresh.json");
  writeFileSync(
    expiredPath,
    JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-expired", expiresAt: FIXED_NOW - 60_000, subscriptionType: "pro" } }),
  );
  writeFileSync(
    freshPath,
    JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-fresh", expiresAt: FIXED_NOW + 3_600_000, subscriptionType: "max" } }),
  );

  // Fresh second file beats expired first file.
  const loaded = loadClaudeCodeCredential({ paths: [expiredPath, freshPath], env: {}, platform: "linux", now: FIXED_NOW });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential.access, "sk-ant-fresh");
  assert.equal(loaded.credential.source, freshPath);

  // When only expired file exists, it is returned as fallback instead of failing.
  const onlyExpired = loadClaudeCodeCredential({ paths: [expiredPath], env: {}, platform: "linux", now: FIXED_NOW });
  assert.equal(onlyExpired.ok, true);
  assert.equal(onlyExpired.credential.access, "sk-ant-expired");

  // On macOS, an expired ~/.claude/.credentials.json falls through to a fresh Keychain item (sync and async).
  const darwinHome = mkdtempSync(join(tmpdir(), "pi-quota-claude-darwin-expired-"));
  mkdirSync(join(darwinHome, ".claude"), { recursive: true });
  writeFileSync(
    join(darwinHome, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-file-expired", expiresAt: FIXED_NOW - 60_000, subscriptionType: "pro" } }),
  );
  const fromKeychainSync = loadClaudeCodeCredential({
    home: darwinHome,
    env: {},
    platform: "darwin",
    now: FIXED_NOW,
    keychainReader: () => keychainBlob({ accessToken: "sk-ant-keychain-fresh", expiresAt: FIXED_NOW + 3_600_000 }),
  });
  assert.equal(fromKeychainSync.ok, true);
  assert.equal(fromKeychainSync.credential.access, "sk-ant-keychain-fresh");
  assert.equal(fromKeychainSync.credential.source, `macOS Keychain (${KEYCHAIN_SERVICE})`);

  const fromKeychainAsync = await loadClaudeCodeCredentialAsync({
    home: darwinHome,
    env: {},
    platform: "darwin",
    now: FIXED_NOW,
    keychainReader: async () => keychainBlob({ accessToken: "sk-ant-keychain-async", expiresAt: FIXED_NOW + 3_600_000 }),
  });
  assert.equal(fromKeychainAsync.ok, true);
  assert.equal(fromKeychainAsync.credential.access, "sk-ant-keychain-async");
  assert.equal(fromKeychainAsync.credential.source, `macOS Keychain (${KEYCHAIN_SERVICE})`);

  const directAsync = await readClaudeCodeKeychainAsync({
    keychainReader: async () => keychainBlob({ accessToken: "sk-ant-direct-async" }),
  });
  assert.equal(directAsync.ok, true);
});

test("stale .oauth_refresh.lock is inspected/recovered on macOS Keychain with empty paths and reported if recovery fails", () => {
  // 1. macOS Keychain-only setup (no .credentials.json file, paths === []) still detects and recovers lock.
  const macHome = mkdtempSync(join(tmpdir(), "pi-quota-claude-mac-lock-"));
  const claudeDir = join(macHome, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  const lockDir = join(claudeDir, OAUTH_REFRESH_LOCK_NAME);
  mkdirSync(lockDir);
  const tenMinutesAgo = (FIXED_NOW - 600_000) / 1000;
  utimesSync(lockDir, tenMinutesAgo, tenMinutesAgo);

  const inspected = loadClaudeCodeCredential({
    home: macHome,
    env: {},
    platform: "darwin",
    now: FIXED_NOW,
    keychainReader: () => keychainBlob({ expiresAt: FIXED_NOW + 3_600_000 }),
  });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.paths.length, 0);
  assert.equal(inspected.staleLock?.lockPath, lockDir);
  assert.equal(existsSync(lockDir), true);

  // 2. When recovery fails (non-empty lock directory -> ENOTEMPTY), staleLock is still reported.
  writeFileSync(join(lockDir, "held"), "1");
  utimesSync(lockDir, tenMinutesAgo, tenMinutesAgo);
  const failedRecovery = loadClaudeCodeCredential({
    home: macHome,
    env: {},
    platform: "darwin",
    now: FIXED_NOW,
    recoverStaleLock: true,
    keychainReader: () => keychainBlob({ expiresAt: FIXED_NOW + 3_600_000 }),
  });
  assert.equal(failedRecovery.ok, true);
  assert.equal(failedRecovery.recoveredLock, null);
  assert.equal(failedRecovery.staleLock?.lockPath, lockDir);
  assert.equal(existsSync(lockDir), true);
});

test("large ~/.claude.json fast-path ignores nested prompt history and handles top-level null oauthAccount", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-claude-large-profile-"));
  const padding = "x".repeat(70_000);

  // 1. Nested "oauthAccount" inside prompt history string must be ignored in favor of real top-level key.
  const nestedPath = join(dir, "nested.claude.json");
  writeFileSync(
    nestedPath,
    JSON.stringify({
      projects: {
        "/work": {
          history: [padding, '{"oauthAccount": {"emailAddress": "fake-in-history@example.com"}}'],
        },
      },
      oauthAccount: {
        emailAddress: "real-top-level@example.com",
        displayName: "Real User",
        organizationType: "claude_max",
      },
    }),
  );
  const realProfile = readClaudeCodeProfile({ profilePath: nestedPath });
  assert.equal(realProfile.email, "real-top-level@example.com");
  assert.equal(realProfile.displayName, "Real User");

  // 2. Top-level "oauthAccount": null must NOT skip forward into "projects".
  const nullPath = join(dir, "null.claude.json");
  writeFileSync(
    nullPath,
    JSON.stringify({
      oauthAccount: null,
      projects: {
        emailAddress: "projects-not-account@example.com",
        padding,
      },
    }),
  );
  assert.deepEqual(readClaudeCodeProfile({ profilePath: nullPath }), {});

  // 3. Sibling .claude.json next to a relocated credential path is checked before default home.
  const wslHome = join(dir, "wsl-user");
  const wslClaudeDir = join(wslHome, ".claude");
  mkdirSync(wslClaudeDir, { recursive: true });
  const wslCredPath = join(wslClaudeDir, ".credentials.json");
  writeFileSync(
    wslCredPath,
    JSON.stringify({ claudeAiOauth: { accessToken: FAKE_ACCESS, expiresAt: EXPIRES_AT_MS, subscriptionType: "pro" } }),
  );
  writeFileSync(
    join(wslHome, ".claude.json"),
    JSON.stringify({ oauthAccount: { emailAddress: "wsl-sibling@example.com" } }),
  );
  const candidates = claudeCodeProfilePaths({ home: join(dir, "other-home"), env: {}, credentialPath: wslCredPath });
  assert.equal(candidates.includes(join(wslHome, ".claude.json")), true);
  const loaded = loadClaudeCodeCredential({
    home: join(dir, "other-home"),
    paths: [wslCredPath],
    env: {},
    platform: "linux",
    now: FIXED_NOW,
  });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.credential.email, "wsl-sibling@example.com");
});

test("L2-1, L2-4, L2-9 & P2-4: Keychain storeFound/timeout, multi-dir lock inspection, and deferred profile read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-claude-l2-"));

  // L2-1: storeFound distinguishes missing Keychain item (false) from corrupt/incomplete item (true).
  const missingKc = loadClaudeCodeCredential({ home: dir, env: {}, platform: "darwin", keychainReader: () => null });
  assert.equal(missingKc.ok, false);
  assert.equal(missingKc.storeFound, false);

  for (const reader of [() => "{broken", () => "{}", () => keychainBlob({ accessToken: "" })]) {
    const corruptKc = loadClaudeCodeCredential({ home: dir, env: {}, platform: "darwin", keychainReader: reader });
    assert.equal(corruptKc.ok, false);
    assert.equal(corruptKc.storeFound, true);
  }

  // L2-4: Keychain timeout surfaces transient timeout error (storeFound: true) and normalizes invalid timeoutMs.
  let seenTimeout = null;
  const timedOutKc = await readClaudeCodeKeychainAsync({
    timeoutMs: 0,
    runCommandAsync: async (_cmd, _args, opts) => {
      seenTimeout = opts?.timeoutMs ?? null;
      return { status: null, stdout: "", stderr: "", error: "ETIMEDOUT", timedOut: true };
    },
  });
  assert.equal(seenTimeout, 10_000, "non-positive timeoutMs must fall back to 10000ms default");
  assert.equal(timedOutKc.ok, false);
  assert.equal(timedOutKc.storeFound, true);
  assert.match(timedOutKc.error, /macOS Keychain lookup timed out after 10000ms/);

  // L2-9: describeClaudeCodeSource checks ALL unique parent dirs of paths for .oauth_refresh.lock.
  const dirA = join(dir, "storeA", ".claude");
  const dirB = join(dir, "storeB", ".claude");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const credA = join(dirA, ".credentials.json");
  const credB = join(dirB, ".credentials.json");
  writeFileSync(credA, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-expired-a", expiresAt: FIXED_NOW - 60_000 } }));
  writeFileSync(credB, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-fresh-b", expiresAt: FIXED_NOW + 3_600_000 } }));
  const lockInB = join(dirB, OAUTH_REFRESH_LOCK_NAME);
  mkdirSync(lockInB);
  const tenMinAgo = (FIXED_NOW - 600_000) / 1000;
  utimesSync(lockInB, tenMinAgo, tenMinAgo);

  const described = describeClaudeCodeSource({ paths: [credA, credB], env: {}, platform: "linux", now: FIXED_NOW });
  assert.equal(described.ok, true);
  assert.equal(described.path, credB);
  assert.equal(described.hasStaleLock, true, "stale lock in paths[1] parent dir must be detected");
  assert.ok((described.lockAgeSec ?? 0) >= 599);

  // P2-4: deferred profile read uses winner's profile (storeB) without relying on discarded expired storeA.
  writeFileSync(join(dir, "storeA", ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "expired-a@example.com" } }));
  writeFileSync(join(dir, "storeB", ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "winner-b@example.com" } }));
  const winner = loadClaudeCodeCredential({ paths: [credA, credB], home: join(dir, "empty-home"), env: {}, platform: "linux", now: FIXED_NOW });
  assert.equal(winner.ok, true);
  assert.equal(winner.credential.access, "sk-ant-fresh-b");
  assert.equal(winner.credential.email, "winner-b@example.com");
});

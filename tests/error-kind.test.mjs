/**
 * errorKind classification tests.
 *
 * The renderer relies on these categories being mutually exclusive and
 * stable across providers: a token-expired message must always read as
 * `expired`, never as `auth`, so the user is told what to do.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { errorKind, errorCaption, errorGlyph, isRecoverableError, ERROR_KINDS } from "../src/providers/error-kind.js";
import { isAuthFailure, isThrottled } from "../src/providers/backoff.js";
import { isTransientError } from "../src/sticky.js";

test("errorKind: missing-credential messages from every provider classify as 'missing'", () => {
  assert.equal(errorKind("no claude credential in the Pi store or from the Claude Code CLI"), "missing");
  assert.equal(errorKind("no codex credential in the Pi store"), "missing");
  assert.equal(errorKind("no antigravity credential in the Pi store"), "missing");
  assert.equal(errorKind("Pi store has no anthropic access token; run /login anthropic in Pi"), "missing");
  assert.equal(errorKind("Pi store has no openai-codex access token; run /login openai-codex in Pi"), "missing");
  assert.equal(errorKind('no "auth" cookie for opencode.ai in 0 readable store(s)'), "missing");
  assert.equal(errorKind("Pi store has no antigravity credential; run /login antigravity in Pi"), "missing");
});

test("errorKind: token-expired messages classify as 'expired', not 'auth'", () => {
  assert.equal(errorKind("Claude Code token expired or rejected; run `claude` once to refresh it"), "expired");
  assert.equal(errorKind("Codex token expired or rejected; use any Codex model in Pi to refresh it"), "expired");
  assert.equal(errorKind("Antigravity token rejected; run /login antigravity in Pi"), "expired");
  assert.equal(errorKind("token -5m"), "expired");
  assert.equal(errorKind("token 5m"), "unknown", "positive token lifetime must not classify as expired");
  assert.equal(errorKind("token 45m"), "unknown", "positive token lifetime must not classify as expired");
  assert.equal(errorKind("token EXPIRED"), "expired");
  assert.equal(errorKind("OpenRouter API key expired"), "expired");
});

test("errorKind: auth-shaped 401/403 messages classify as 'auth'", () => {
  assert.equal(errorKind("Claude usage request failed: HTTP 401"), "auth");
  assert.equal(errorKind("OpenCode Zen probe failed: HTTP 403"), "auth");
  assert.equal(errorKind("HTTP 401 Unauthorized"), "auth");
  assert.equal(errorKind("invalid_grant"), "auth");
});

test("errorKind: 429 and our own backoff message classify as 'throttle'", () => {
  assert.equal(errorKind("Claude usage request failed: rate limited (HTTP 429); retry in 12s"), "throttle");
  assert.equal(errorKind("backing off after a throttle: next attempt in 240s"), "throttle");
  assert.equal(errorKind("throttle detected upstream"), "throttle");
});

test("errorKind: 5xx, timeouts and socket errors classify as 'transient'", () => {
  assert.equal(errorKind("Claude usage request failed: HTTP 502"), "transient");
  assert.equal(errorKind("Antigravity quota request failed: fetch failed"), "transient");
  assert.equal(errorKind("upstream timed out"), "transient");
  assert.equal(errorKind("ECONNRESET while reading body"), "transient");
  assert.equal(errorKind("ENOTFOUND chatgpt.com"), "transient");
  assert.equal(errorKind("socket hang up"), "transient");
});

test("errorKind: anything else falls back to 'unknown', never crashes on null/empty", () => {
  assert.equal(errorKind(null), "unknown");
  assert.equal(errorKind(undefined), "unknown");
  assert.equal(errorKind(""), "unknown");
  assert.equal(errorKind("API shape may have changed"), "unknown");
});

test("errorKind: every category appears at least once in the public list", () => {
  assert.deepEqual(ERROR_KINDS, ["transient", "throttle", "expired", "auth", "missing", "unknown"]);
});

test("isRecoverableError: only transient and throttle qualify", () => {
  assert.equal(isRecoverableError("Claude usage request failed: HTTP 502"), true);
  assert.equal(isRecoverableError("Claude usage request failed: rate limited (HTTP 429); retry in 12s"), true);
  assert.equal(isRecoverableError("token expired"), false);
  assert.equal(isRecoverableError("HTTP 401"), false);
  assert.equal(isRecoverableError("no claude credential in the Pi store"), false);
  assert.equal(isRecoverableError("API shape may have changed"), false);
  assert.equal(isRecoverableError(null), false);
});

test("errorGlyph: each kind paints a different glyph so the line is readable on mono", () => {
  assert.equal(errorGlyph("HTTP 502"), "~");
  assert.equal(errorGlyph("HTTP 429"), "…");
  assert.equal(errorGlyph("token expired"), "!");
  assert.equal(errorGlyph("HTTP 401"), "!");
  assert.equal(errorGlyph("no claude credential in the Pi store"), "·");
  assert.equal(errorGlyph(null), "?");
  assert.notEqual(errorGlyph("HTTP 502"), errorGlyph("HTTP 429"));
  assert.notEqual(errorGlyph("HTTP 502"), errorGlyph("token expired"));
});

test("errorCaption: each kind has a short user-facing description", () => {
  assert.equal(errorCaption("HTTP 502"), "upstream temporarily unavailable");
  assert.equal(errorCaption("HTTP 429"), "rate-limited upstream");
  assert.equal(errorCaption("token expired"), "token expired");
  assert.equal(errorCaption("HTTP 401"), "credential rejected");
  assert.equal(errorCaption("no claude credential in the Pi store"), "not configured");
  assert.equal(errorCaption("anything else"), "unavailable");
  assert.equal(errorCaption(null), "no data");
});

test("errorKind and isAuthFailure classify copilot, openrouter, claude-code, and agy messages accurately", () => {
  assert.equal(errorKind("Pi store has no github-copilot token; run /login github-copilot in Pi"), "missing");
  assert.equal(errorKind("Pi store has no openrouter API key; configure openrouter in Pi"), "missing");
  assert.equal(errorKind("Claude Code store has no access token; run `claude` once to sign in (/tmp/.credentials.json)"), "missing");
  assert.equal(errorKind("no Claude Code access token in /tmp/.credentials.json; run `claude` once to sign in"), "missing");

  assert.equal(errorKind("GitHub Copilot token expired or rejected; run /login github-copilot in Pi"), "expired");
  assert.equal(isAuthFailure("GitHub Copilot token expired or rejected; run /login github-copilot in Pi"), true);

  assert.equal(errorKind("OpenRouter API key rejected; check your openrouter key in Pi"), "auth");
  assert.equal(isAuthFailure("OpenRouter API key rejected; check your openrouter key in Pi"), true);

  assert.equal(errorKind("agy is not signed in (Error: not logged in); run `agy` once in a terminal to authenticate"), "auth");
  assert.equal(isAuthFailure("agy is not signed in (Error: not logged in); run `agy` once in a terminal to authenticate"), true);

  assert.equal(errorKind("GitHub Actions gh CLI timed out after 15000ms; retry or increase --timeout."), "transient");
  assert.equal(isRecoverableError("GitHub Actions gh CLI timed out after 15000ms; retry or increase --timeout."), true);
});

test("isAuthFailure recognizes OpenCode Zen rejection and API key expiry patterns matching errorKind", () => {
  for (const message of [
    "OpenCode credential rejected by OpenCode Zen",
    "credential rejected by zen; reconnect OpenCode in Pi",
    "credential rejected by zen",
    "reconnect OpenCode in Pi to continue",
    "OpenRouter API key expired",
    "access token refresh failed: invalid_grant",
    "access token unusable",
    "access token is missing",
  ]) {
    assert.equal(isAuthFailure(message), true, `expected auth failure: ${message}`);
    assert.equal(isTransientError(`${message} (socket closed)`), false, `auth failure must supersede transient: ${message}`);
  }
  assert.equal(errorKind("credential rejected by OpenCode Zen"), "expired");
  assert.equal(errorKind("credential rejected by zen"), "expired");
  assert.equal(errorKind("reconnect OpenCode in Pi"), "expired");
  assert.equal(errorKind("access token refresh failed"), "auth");
  assert.equal(errorKind("access token refresh failed: HTTP 400: invalid_grant"), "auth");
  assert.equal(errorKind("access token unusable"), "auth");
  assert.equal(errorKind("access token is missing"), "missing");
});

test("errorKind and backoff classify transient OAuth refresh failures and 403 rate limits accurately", () => {
  for (const transientRefresh of [
    "Antigravity access token refresh failed: token refresh failed: timed out after 15000ms",
    "Antigravity access token refresh failed: fetch failed: ENOTFOUND oauth2.googleapis.com",
    "Antigravity access token refresh failed: HTTP 503",
    "access token refresh failed (socket closed)",
  ]) {
    assert.equal(errorKind(transientRefresh), "transient", `expected transient: ${transientRefresh}`);
    assert.equal(isRecoverableError(transientRefresh), true, `expected recoverable: ${transientRefresh}`);
    assert.equal(isAuthFailure(transientRefresh), false, `must not be auth failure: ${transientRefresh}`);
    assert.equal(isTransientError(transientRefresh), true, `sticky must treat as transient: ${transientRefresh}`);
  }

  for (const oauthRejection of [
    "Antigravity access token refresh failed: token refresh failed: HTTP 400: invalid_grant",
    "Antigravity access token refresh failed: token refresh failed: HTTP 401",
    "Antigravity access token refresh failed: token refresh failed: revoked",
    "Antigravity access token refresh failed: token refresh failed: HTTP 400: Bad Request",
  ]) {
    assert.equal(errorKind(oauthRejection), "auth", `expected auth: ${oauthRejection}`);
    assert.equal(isRecoverableError(oauthRejection), false, `must not be recoverable: ${oauthRejection}`);
    assert.equal(isAuthFailure(oauthRejection), true, `expected auth failure: ${oauthRejection}`);
  }

  for (const rateLimit403 of [
    "GitHub API rate limit exceeded (403)",
    "HTTP 403: API rate limit exceeded",
    "Antigravity access token refresh failed: rate limited (HTTP 429)",
  ]) {
    assert.equal(errorKind(rateLimit403), "throttle", `expected throttle: ${rateLimit403}`);
    assert.equal(isThrottled(rateLimit403), true, `expected throttled: ${rateLimit403}`);
    assert.equal(isAuthFailure(rateLimit403), false, `403 rate limit must not be auth failure: ${rateLimit403}`);
    assert.equal(isRecoverableError(rateLimit403), true, `403 rate limit must be recoverable: ${rateLimit403}`);
  }
});

test("L2-2: errorKind classifies gh auth, billing access denial, claudeAiOauth/Keychain missing, and missing agy CLI", () => {
  for (const authMsg of [
    "GitHub Actions: gh CLI is not authenticated; run `gh auth login`",
    "provider CLI is not logged in",
    "GitHub denied organization billing access for org acme",
  ]) {
    assert.equal(errorKind(authMsg), "auth", `expected auth: ${authMsg}`);
    assert.equal(isAuthFailure(authMsg), true, `expected isAuthFailure: ${authMsg}`);
  }

  for (const missingMsg of [
    '/tmp/.credentials.json has no claudeAiOauth block; run `claude` once to sign in',
    'no "Claude Code-credentials" item in the macOS Keychain (or access was denied)',
    "agy CLI was not found on PATH",
  ]) {
    assert.equal(errorKind(missingMsg), "missing", `expected missing: ${missingMsg}`);
    assert.equal(isAuthFailure(missingMsg), true, `expected isAuthFailure for missing: ${missingMsg}`);
  }
});

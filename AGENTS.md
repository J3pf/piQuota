# AGENTS.md

Instructions, architecture rules, and testing guidelines for AI coding agents working on `piQuota`.

## Project Overview

`piQuota` is a standalone, zero-dependency quota monitor for AI providers configured in the [Pi Coding Agent](https://github.com/earendil-works/pi) ecosystem. It aggregates real-time quota, reset countdowns, and subscription tiers across multiple AI providers (Claude, OpenAI Codex, Antigravity, OpenCode Go, GitHub Copilot, OpenRouter, and GitHub Actions) across multiple surfaces:
- **Terminal CLI**: `piquota` (boxed widget, compact line, status, `--watch`, `--notify`, `--incidents`, `--no-history`, `--explain --json`, JSON with `recommended`, `sparkline`, `recentBurnPctPerHour`, and `resetCredits`, plus optional `PI_QUOTA_PACE_WORKDAYS` weekly pacing).
- **Smart Headroom Routing**: `piquota recommend [families...] [--json]` deterministically ranking active configured providers by remaining headroom, burn pace, recent velocity, snapshot freshness, and active vendor incidents.
- **MCP Server (stdio)**: `piquota mcp` zero-dependency newline-delimited JSON-RPC 2.0 server exposing strictly read-only, redacted tools (`get_quota`, `recommend_provider`, `explain_diagnostics`, `check_incidents`) and resources (`piquota://quota/current`, `piquota://diagnostics`) for Claude Code, Codex, Cursor, and Pi.
- **Waybar Module**: `piquota --waybar` emitting Pango-escaped `{ text, tooltip, class, percentage }` JSON.
- **Passive Statusline Ingestion**: `piquota ingest <claude-statusline|agy-statusline>` capturing stdin rate-limit snapshots without touching credential stores.
- **Pi TUI Extension**: `/quota`, custom editor rail widget, and gentle-pi sidebar integration.
- **Omarchy Bar Panel**: `piquota omarchy` (and single-process `--sync-omarchy`) publishing Omarchy 4 `pi-*.json` usage records and provider SVG icons for Omarchy's desktop Agents bar.
- **JSON & External Integrations**: `piquota --json` structured quota feed for `rp-host` and automation tools.

### Core Philosophy
1. **Credentials Pi Already Owns**: Do not duplicate authentication or invent new login workflows when credentials already exist in `~/.pi/agent/auth.json`, `~/.claude/.credentials.json`, `~/.codex/auth.json`, or `~/.local/share/opencode/auth.json`. When the account lives inside a vendor CLI instead (Google's `agy`, which is what `@estebanforge/pi-antigravity-bridge` and other ACP clients use), ask that CLI for the numbers (`agy --print /usage`) rather than reading or refreshing its credential store.
2. **Strict Read-Only Guarantee**: Never mutate credential files on disk.
3. **Zero Runtime Dependencies**: Written entirely in vanilla ES Modules targeting Node.js `>=20.0.0` using native `node:fs`, global `fetch`, and lazy-loaded `node:sqlite` (required only on Node.js `>=22.5.0` for the optional OpenCode Go browser cookie/history fallback).

## Setup & Dev Environment

- **Prerequisites**: Node.js `>=20.0.0`.
- **Dependencies**: No external npm packages. `npm install` does not fetch any third-party production or dev runtime packages.
- **Development symlink**:
  ```bash
  ./install.sh --link
  ```
  This creates a symlink from `~/.local/bin/piquota` pointing directly to your working checkout.
- **Running the CLI locally**:
  ```bash
  node bin/piquota.js
  node bin/piquota.js --json
  node bin/piquota.js --explain
  ```

## Testing Instructions

The project uses Node.js's built-in test runner (`node:test` and `node:assert/strict`).

- **Run all tests**:
  ```bash
  npm test
  # or directly:
  node --test tests/*.test.mjs
  ```
- **Run a single test file**:
  ```bash
  node --test tests/args.test.mjs
  node --test tests/extension.test.mjs
  ```
- **Run a specific test by name**:
  ```bash
  node --test --test-name-pattern="rail" tests/rail-patch.test.mjs
  ```
- **Documentation integrity tests**:
  ```bash
  node --test tests/docs.test.mjs
  ```
  `tests/docs.test.mjs` verifies markdown tables, code fences, relative links, anchor links, and published test counters across documentation.

### Test Invariants
- Tests must **never access live external network services**. All HTTP requests are mocked or intercepted.
- SQLite operations in tests run against temporary, synthetic in-memory or fixture databases.
- All tests must pass cleanly before any code is committed.

## Hard Architectural Rules & Guarantees

Any modification to this codebase MUST uphold these non-negotiable guarantees:

1. **Read-Only Credential Access**:
   - `~/.pi/agent/auth.json` is opened strictly with `flag: "r"`. It must never be written, synced, or modified.
   - `~/.claude/.credentials.json`, `~/.codex/auth.json`, and `~/.local/share/opencode/auth.json` are opened strictly read-only.
2. **Token Refresh Invariants**:
   - **Antigravity**: Access tokens may be refreshed in memory using Google's public client, because Google refresh tokens do not rotate. The refreshed token must NEVER be written back to disk.
   - **Claude and Codex**: NEVER refresh access tokens. Both Anthropic and OpenAI rotate refresh tokens; refreshing a token would invalidate the credentials owned by external CLI tools.
   - **Claude Code & Codex CLI Stores**: The refresh token from `~/.claude/.credentials.json` or `~/.codex/auth.json` is never loaded into memory.
3. **Zero Secret Leakage**:
   - Never print, log, cache, or transmit tokens, refresh tokens, session keys, or API keys.
   - Redact email addresses and identity markers in exported JSON artifacts via `src/http.js:redact`.
4. **Filesystem Boundaries**:
   - Caches and state files are restricted to `~/.cache/pi-quota/` (`usage.json`, `last-good.json`, `backoff.json`, `backoff/<key>.json`, `fetch.lock`, `incidents.json`) and `~/.local/state/pi-quota/` (`antigravity-projects.json`, `history.json`, `omarchy-assets-sync.json`, `opencode-workspace`, `statusline/{claude,antigravity}.json`, `notify-state.json`).
   - File writes must be atomic (exclusive temp file with `flag: "wx"` and random nonce, cleaned up on error, then `renameSync`).
   - Explicit opt-in exception (Omarchy): `piquota omarchy` (and `--sync-omarchy`) may write (and remove stale) `pi-*.json` records in Omarchy's agents usage directory (`${XDG_STATE_HOME:-~/.local/state}/omarchy/agents/usage/` or `PI_QUOTA_OMARCHY_DIR`), atomically, and additively install missing non-prefixed provider SVG icons (`antigravity.svg`, `claude.svg`, `codex.svg`, `copilot.svg`, `github-actions.svg`, `opencode-go.svg`, `openrouter.svg`) into `omarchy-bar` agent plugins (never overwriting existing SVGs, and skipped when `PI_QUOTA_OMARCHY_DIR` redirects output without an explicit `home`). Records contain plan names, percentages, window labels, reset times, staleness metadata (`limitsStale`, `limitsFetchedAt`), `resetCredits`, prepaid USD balances (`balance`), pay-as-you-go `spend`, and redacted multi-account `accounts[]`, never tokens or raw email/account identifiers. Omarchy 4's native records (`claude.json`, `codex.json`, `agy.json`, `copilot.json`, `opencode.json`, `openrouter.json`) are never modified and are automatically deduplicated unless `PI_QUOTA_OMARCHY_ALL=1` or `--all` is set. Set `PI_QUOTA_OMARCHY_SYNC=0` (or `false`/`no`/`off`) to opt out of automatic `--sync-omarchy` refreshes from the Pi TUI extension on Omarchy desktops.
   - Explicit opt-in exception (stale lock recovery): abandoned Claude Code `.oauth_refresh.lock` directories are never removed during default read-only runs; removal requires explicit opt-in via `PI_QUOTA_RECOVER_STALE_LOCK=1`.
5. **Graceful Degradation**:
   - Provider failures (network timeouts, 401s, 429 rate limits, malformed payloads) must degrade gracefully into typed error states (`isTransient`, `isAuthFailure`, `isThrottled`, `notConfigured`), never throwing unhandled exceptions that crash the CLI or the Pi TUI.

## Code Conventions

- **Module System**: Pure ES Modules (`"type": "module"` in `package.json`). Use `.js` for source, `.mjs` for tests, and `.ts` for Pi extensions.
- **Node Built-ins**: Use `node:` protocol imports (e.g., `import fs from "node:fs"`).
- **Commit Messages**: Strictly follow [Conventional Commits](https://www.conventionalcommits.org/) (e.g., `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `perf:`). **Always include a detailed commit body/description** explaining *why* the change was made and the technical approach taken; never use bare one-line commit summaries.
- **Attribution Policy**: **Never add "Co-Authored-By", AI signatures, or AI tool attribution** in commits, PR descriptions, or source code.

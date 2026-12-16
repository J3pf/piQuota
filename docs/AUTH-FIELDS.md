# Credential inventory

Every credential this project touches, and the policy that follows from it.
Field **names** only; values never appear in code, logs, tests or artifacts.

## Sources

| Source | Path | Access |
| --- | --- | --- |
| Pi provider store | `$PI_QUOTA_AUTH_PATH` / `$PI_AUTH_PATH`, else `$HOME/.pi/agent/auth.json` | read-only (`flag: "r"`) |
| Pi store (WSL) | `/mnt/c/Users/<profile>/.pi/agent/auth.json` | read-only, auto-discovered, de-duplicated against the Linux store |
| Claude Code CLI store | `$PI_QUOTA_CLAUDE_CODE_CREDENTIALS`, else `$CLAUDE_CONFIG_DIR/.credentials.json`, else `$HOME/.claude/.credentials.json` (plus `Claude Code-credentials` in macOS Keychain when the file is absent) | read-only (`flag: "r"` / `security find-generic-password`); the second Claude source |
| Claude Code profile | `$CLAUDE_CONFIG_DIR/.claude.json`, else `$HOME/.claude.json` | read-only; only `oauthAccount.emailAddress`, `displayName` and `organizationType` are read, never project history |
| Codex CLI store | `$PI_QUOTA_CODEX_AUTH_PATH`, else `$CODEX_HOME/auth.json`, else `$HOME/.codex/auth.json` | read-only (`flag: "r"`); used in `auto` mode when Pi has no `openai-codex` entry, Pi's token is expired while the CLI token is active, or Pi fails auth (401/403); `refresh_token` is never read |
| Antigravity CLI (`agy`) | `$PI_QUOTA_AGY_BIN`, else `agy` on `PATH` (then `~/.local/bin`, `~/.gemini/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`) | never opened: the binary is executed as `agy --print /usage --output-format json`, which burns zero tokens, and only its stdout is parsed; the CLI owns the Google session |
| OpenCode Go API key | `auth.json` (`opencode-go` / `opencode`), else `$OPENCODE_API_KEY`, else `${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json` | read-only (`flag: "r"`); primary source for `GET /zen/go/v1/usage` |
| opencode.ai session | `OPENCODE_GO_AUTH_COOKIE`, else `${XDG_CONFIG_HOME:-~/.config}/pi-quota/opencode-cookie`, else a local browser cookie database (Firefox, or Chromium/Chrome/Edge/Brave on Linux) | read-only fallback; browser databases are copied to a temp dir first |

Nothing else is read. `~/.shuvquota.env` is no longer used: the project does not
depend on any other tool's configuration.

Two stores holding the same account collapse into one entry: de-duplication is by
`family` plus identity (`accountId` → `email` → `projectId` → a truncated SHA-256
fingerprint of the secret). The fingerprint is one-way and is only a stable key.

## Pi entry schema

```jsonc
{
  "openai-codex":   { "type": "oauth",   "access": "<JWT>", "refresh": "rt.1...", "expires": 1789…, "accountId": "…" },
  "anthropic":      { "type": "oauth",   "refresh": "sk-ant-ort01…", "access": "sk-ant-oat01…", "expires": 1789… },
  "antigravity":    { "type": "oauth",   "refresh": "1//0…", "access": "ya29.…", "expires": 1789…, "projectId": "…", "email": "…" },
  "opencode-go":    { "type": "api_key", "key": "sk-…" },
  "github-copilot": { "type": "oauth",   "refresh": "ghu_…", "access": "tid=…", "expires": 1789… },
  "openrouter":     { "type": "api_key", "key": "sk-or-v1-…" }
}
```

`expires` is epoch **milliseconds** (values above `1e11` are ms, below are
seconds).

### Claude Code entry schema

```jsonc
{
  "claudeAiOauth": {
    "accessToken": "sk-ant-oat01…",
    "refreshToken": "sk-ant-ort01…",        // presence checked, value never read
    "expiresAt": 1789273564505,             // access token expiry, epoch ms
    "refreshTokenExpiresAt": 1791828826505, // never read
    "scopes": ["user:inference", "user:profile", "user:sessions:claude_code"],
    "subscriptionType": "pro",
    "rateLimitTier": "default_claude_ai"
  }
}
```

`~/.claude.json` is read for the account identity only: `oauthAccount.emailAddress`,
`displayName` and `organizationType`. That file also holds project history and
session state, and none of it is read or echoed.

| Field | Read by | Purpose | Written? |
| --- | --- | --- | --- |
| `accessToken` | `claude-code-auth.js` | `Authorization: Bearer` against `api.anthropic.com/api/oauth/usage` | **no** |
| `refreshToken` | `claude-code-auth.js` | presence reported as a boolean in `--explain`; the value is never placed on the credential | **no** |
| `expiresAt` | `claude-code-auth.js` | freshness warning | **no** |
| `refreshTokenExpiresAt` | — | deliberately not read | **no** |
| `subscriptionType` | `claude-code-auth.js` | the card's plan label | **no** |
| `rateLimitTier` | `claude-code-auth.js` | diagnostics | **no** |
| `oauthAccount.emailAddress` | `claude-code-auth.js` | display identity, redacted in artifacts | **no** |

## Field usage

| Field | Read by | Purpose | Written? |
| --- | --- | --- | --- |
| `type` | `pi-auth.js` | choose the `oauth` / `api_key` shape | no |
| `access` | every provider | `Authorization: Bearer` | no |
| `refresh` | `pi-auth.js`, `antigravity-oauth.js` | presence check; Antigravity in-memory refresh | **no** |
| `expires` | `pi-auth.js` | countdown, and the decision to refresh Antigravity | no |
| `accountId` | Codex | `chatgpt-account-id` header, display identity | no |
| `projectId` | Antigravity | `{ project }` body field, display identity | no |
| `email` | all | display identity, redacted in artifacts | no |
| `key` | OpenCode Go | Zen validity probe, identity fingerprint | no |

Codex JWT **payload** only (signature never verified, token never disclosed):
`https://api.openai.com/auth.chatgpt_account_id`, `…chatgpt_plan_type`,
`https://api.openai.com/profile.email`, `exp`.

> These claim keys contain dots, so the reader navigates an explicit key list
> (`src/auth/jwt.js`) and never a dotted path.

## Environment overrides

| Variable | Effect |
| --- | --- |
| `PI_QUOTA_AUTH_PATH`, `PI_AUTH_PATH` | replace the Pi store path |
| `PI_QUOTA_CLAUDE_CODE_CREDENTIALS` | replace the Claude Code credential file |
| `PI_QUOTA_CLAUDE_SOURCE` | `auto` (default, prefers Claude Code CLI and falls back to Pi's `anthropic` entry on auth failure), `claude-code`, or `pi` |
| `PI_QUOTA_RECOVER_STALE_LOCK` | opt-in (`1`/`true`/`yes`/`on`) to remove abandoned Claude Code `.oauth_refresh.lock` directories; disabled by default to preserve strict read-only behaviour |
| `PI_QUOTA_CODEX_SOURCE`, `PI_QUOTA_CODEX_AUTH_PATH`, `CODEX_HOME` | `auto` (default, prefers active token and falls back to Codex CLI on expiry/401/403), `codex-cli`, or `pi`; override the Codex CLI store path or home |
| `PI_QUOTA_AGY_BIN`, `PI_QUOTA_ANTIGRAVITY_SOURCE` | path to the `agy` binary; `auto` (default, prefers the `agy` CLI when installed and falls back to Pi's `antigravity` entry if `agy` is missing or fails), `agy` (CLI only), `pi` (never use the CLI), or `both` (query both sources in parallel) |
| `CLAUDE_CONFIG_DIR` | Claude Code's own relocation variable, honoured as-is |
| `OPENCODE_API_KEY` | supply the OpenCode Go API key directly (`GET /zen/go/v1/usage`) |
| `OPENCODE_GO_AUTH_COOKIE`, `OPENCODE_GO_WORKSPACE_ID` | supply the opencode.ai session directly (fallback) |
| `PI_QUOTA_COPILOT`, `PI_QUOTA_OPENROUTER` | force-enable GitHub Copilot or OpenRouter even when absent from `auth.json` |
| `PI_QUOTA_GITHUB_ACTIONS` | opt-in (`1`/`true`/`yes`/`on`) to include GitHub Actions org minutes in default runs |
| `PI_QUOTA_GITHUB_ORG` | GitHub organization queried for Actions billing usage (defaults to the authenticated `gh api /user` login when unset) |
| `PI_QUOTA_GITHUB_ACTIONS_MINUTES` | positive integer monthly Actions allowance override (required for unsupported plans) |
| `PI_QUOTA_GITHUB_ACTIONS_REPOS` | optional comma-separated repository names used only to filter attribution |
| `PI_QUOTA_STATUSLINE_TTL_SEC` | freshness TTL in seconds for passive statusline snapshots under `~/.local/state/pi-quota/statusline/` (default `180`) |
| `PI_QUOTA_PACE_WORKDAYS` | opt-in (`1`/`true`/`yes`/`on`) to compute burn-rate pace for weekly (`>= 5d`) windows against UTC Monday–Friday working time instead of 7-day calendar time |
| `PI_QUOTA_NOTIFY_THRESHOLDS` | comma-separated percentage thresholds (`1..100`) for `--notify` desktop alerts (default `80,95,100`) |
| `PI_QUOTA_OMARCHY_DIR` | override Omarchy Agents usage output directory (default `${XDG_STATE_HOME:-~/.local/state}/omarchy/agents/usage`) |
| `PI_QUOTA_OMARCHY_SYNC` | set to `0`/`false`/`no`/`off` to disable automatic `--sync-omarchy` refreshes from the Pi TUI extension on Omarchy desktops |
| `PI_QUOTA_OMARCHY_ALL` | opt-in (`1`/`true`/`yes`/`on`) to bypass Omarchy 4 6-provider native deduplication (equivalent to `piquota omarchy --all`) |
| `PI_QUOTA_OMARCHY_SKIP` | explicit comma-separated family skip list for `piquota omarchy` |
| `PI_QUOTA_GENTLE_PI_DIR` | override the `gentle-pi` package root inspected/patched by `piquota gentle-pi` |
| `PI_QUOTA_STATE_DIR` | override the state directory used by `antigravity-projects.json` (default `${XDG_STATE_HOME:-~/.local/state}/pi-quota`) |
| `PI_QUOTA_BIN` | explicit path to the `piquota` CLI executable invoked by the Pi TUI extension |
| `PI_QUOTA_REFRESH_MS` | Pi TUI background poll interval in milliseconds (default `300000`, clamped to `10000..86400000`) |
| `PI_QUOTA_EVENT_DEBOUNCE_MS` | Pi TUI post-turn `agent_end` refresh debounce in milliseconds (default `1500`, clamped to `0..60000`) |
| `ANTIGRAVITY_CLIENT_ID`, `ANTIGRAVITY_CLIENT_SECRET` | override the public Google client |
| `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` | relocate cache, state, cookie/workspace files (`pi-quota` subdirs), and the OpenCode CLI credential store (`${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json`) |
| `NO_COLOR`, `TERM=dumb` | drop ANSI colour from every surface |

## Refresh policy

| Provider | Rotates `refresh`? | Refresh here? | On expiry |
| --- | --- | --- | --- |
| Claude (Pi's `anthropic` entry) | yes | **never** | degrade: *use any Claude model in Pi to refresh it* |
| Claude (Claude Code CLI) | yes | **never, and the token is not even carried** | degrade: *run `claude` once to refresh it* |
| Codex (Pi or `~/.codex/auth.json`) | yes | **never** | degrade: *use any Codex model in Pi or run `codex` to refresh it* |
| Antigravity | no | **yes, in memory only** | transparent; nothing is preserved to disk |
| OpenCode Go | n/a (API key) | n/a | n/a |
| GitHub Copilot | no (`refresh` is long-lived GitHub OAuth token) | **never** | degrade: *run `/login github-copilot` in Pi* |
| OpenRouter | n/a (API key) | n/a | n/a |

Claude and OpenAI rotate the refresh token. Refreshing them here would invalidate
Pi's stored copy and break Pi, so the provider degrades with an instruction
instead.

The Claude Code store gets a stronger rule than "do not refresh": its refresh token
is **never read into memory at all**, so no later code path can act on it. `--explain`
reports only whether one is present (`refresh token present: yes (never read, never
used)`). Rotating it behind the CLI's back would sign the installed `claude` out.
Abandoned `.oauth_refresh.lock` directories in the Claude Code config dir are never
removed during normal read-only runs; set `PI_QUOTA_RECOVER_STALE_LOCK=1` only when
you explicitly opt in to stale-lock recovery. Google does not rotate this refresh token, which is what makes the
Antigravity refresh safe; the client used is Google's public Antigravity desktop
client, resolved from `ANTIGRAVITY_CLIENT_ID`/`SECRET`, else the installed
`pi-antigravity` package, else the recorded fallback.

## The opencode.ai session cookie (fallback)

Pi's `opencode-go` API key queries `GET https://opencode.ai/zen/go/v1/usage`
directly for the `5h`, `weekly`, and `monthly` Go quota windows. When no API key
is configured (or the direct endpoint is unavailable), `piQuota` falls back to
the authenticated Console status API (`/console/api/go/status`) and workspace SSR
page (`/workspace/<id>/go`) using the `auth` / `__Host-console_session` cookie
for `opencode.ai`.

| Aspect | Behaviour |
| --- | --- |
| Where it is read from | environment → `${XDG_CONFIG_HOME:-~/.config}/pi-quota/opencode-cookie` (0600) → live browser store |
| How the browser store is read | the database (plus `-wal`/`-shm`) is copied to a private temp dir and opened read-only; the browser's own file is never opened by us |
| Which browsers work | Firefox anywhere (plaintext). Chromium, Google Chrome, Microsoft Edge, and Brave on **Linux** (decrypted in memory via Secret Service / libsecret or v10 peanuts fallback). Chromium on **Windows** encrypts values with DPAPI, which WSL cannot use, so those stores are reported as `ENCRYPTED` |
| Logged? | never; the cookie is not printed, cached, or written anywhere except that 0600 file when explicitly pasted |
| Workspace id | discovered from the authenticated workspace page and cached in `${XDG_STATE_HOME:-~/.local/state}/pi-quota/opencode-workspace` (not a secret; read-only legacy fallback from `${XDG_CONFIG_HOME:-~/.config}/pi-quota/opencode-workspace`) |

## What leaves the machine

Only read-only quota queries to the upstream provider APIs leave this machine
(using the respective provider's own credential, including Codex's optional
`GET chatgpt.com/backend-api/wham/rate-limit-reset-credits` lookup for
`resetCredits`). When `--incidents` is enabled
and a provider suffers a transient failure, piQuota also checks public
Statuspage.io JSON endpoints (`status.anthropic.com`, `status.openai.com`,
`www.githubstatus.com`) with zero credentials or headers sent and caches the
status for 5 minutes at `~/.cache/pi-quota/incidents.json`. Passive statusline
snapshots (`piquota ingest`) read stdin locally without opening any credential
file and persist sanitized windows under `~/.local/state/pi-quota/statusline/`.
Rolling history samples (`~/.local/state/pi-quota/history.json`, max 48 samples
per window, bypassed via `--no-history`) store only timestamps, used percentages,
and redaction-safe account keys so `sparkline` and `recentBurnPctPerHour` never
persist raw emails or tokens. Local outputs (`piquota --json` with `recommended`,
`piquota recommend [--json]`, `piquota mcp` over stdio JSON-RPC 2.0,
`piquota --waybar`, `piquota --explain --json`,
`~/.cache/pi-quota/usage.json`, `~/.cache/pi-quota/last-good.json`,
`~/.local/state/pi-quota/notify-state.json`, and `piquota omarchy`) emit
percentages, window labels, reset timestamps, plan names, `resetCredits`,
`sparkline`/`recentBurnPctPerHour`, and optional spend/balance
summaries; no token, refresh token, cookie, session key, or raw e-mail address
is ever written to exported JSON, MCP responses, cache/state files, desktop
notifications, or external records (e-mail addresses are redacted in `--json`,
`usage.json`, and `last-good.json`, and hashed with SHA-256 when keying
`antigravity-projects.json` and multi-account `history.json` entries).

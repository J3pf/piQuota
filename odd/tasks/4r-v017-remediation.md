# ODD Feature Logbook — Full 4R Remediation (pre-v0.17.0)

- **Branch**: `feat/v0.17-mcp-routing-history` (base `37db32a`)
- **Source Report**: `/home/luisc/.gemini/antigravity-cli/brain/1fb090e8-5e62-4299-9b79-3c4def2e4dec/4r_audit_report_v017.md`
- **Engram Mirror**: `odd/4r-v017-remediation/tasks`

## Specs

- **S1** (Core Security, Redaction, Shared Utils, Auth, Providers & Engine Hardening): Remediate `P1-04`, `P1-05`, `P1-06` (HTTP + `model.js`), `P1-09` (`exec.js`), `P1-12` (`expiresInMin` & calendar-month `windowSeconds`), `P2-03`, `RISK-010`, `REL-010`, `RES-010`, `RES-011` (`incidents.js`), `RES-012` (`http.js`), `READ-001` (`engine.js`), `READ-004` (`claude-code-auth.js`), `READ-006` (`resolveStateDir`/`resolveCacheDir`/`buildGroupAccountSuffixes`), `READ-008`, `READ-009` (`resolveClaudeCredentials`, `formatOverage`), `READ-010` (`asRecord`, `isTruthyFlag`, `SECONDS_EPOCH_CEILING`, `remainingTimeoutMs`, `ALL_FAMILIES`, `computeWindowPace`), `READ-011` (`normalizeClaudeSourceMode`), and `REL-013` (`tests/exec.test.mjs`).
- **S2** (State Stores, Caching, Browser/OpenCode Safety, Omarchy, Routing, Renderers & MCP): Remediate `P1-01`, `P1-07`, `P1-08` (`mcp/server.js`), `P1-09` (`mcp/server.js`), `P1-10`, `P1-12` (`clearCache`, MCP warm-cache `checkIncidents`), `P2-01`, `P2-02` (`opencode-workspace` state path), `RISK-008`, `REL-009` (`waybar.js`, `notify.js`), `REL-012`, `RES-011` (`cache.js`, `publish.js`), `READ-001` (`mcp/server.js`, `cookies.js`), `READ-002` (`panel.js` code-point clip/len), `READ-003` (shared `src/report.js` pipeline), `READ-004` (`src/browser/sqlite-util.js`, `session.js`, `cookies.js` sync/async dedup), `READ-006`, `READ-008`, `READ-010` (`theme.js` `FAMILY_SHORT`, `panel.js` hoisted helpers, `ingest.js` Agy window dedup).
- **S3** (CLI, Explain, Auth Command, Rail-Patch, Pi TUI Extension, Packaging, Systemd & Docs): Remediate `P1-02`, `P1-03`, `P1-06` (`explain.js`), `P1-08` (`explain.js`), `P1-11`, `P1-12` (CLI warm-cache `--incidents`), `P2-02` (`install.sh`, `auth.js`), `P2-04`, `RISK-002`, `RISK-009`, `RISK-011`, `REL-009` (`quota-panel.ts`), `REL-011`, `REL-013` (`tests/rail-patch.test.mjs`), `RES-012` (`args.js`, `piquota-omarchy.service`), `READ-003` (`bin/piquota.js`), `READ-006` (`rail-patch.js`), `READ-007`, `READ-008` (`quota-panel.ts`), `READ-009` (`tests/docs.test.mjs`), `READ-011` (`args.js`).
- **S4** (Cross-Suite Verification & Independent Verifier): Run full `bash -n install.sh`, `npm run test:check-only`, `npm test`, `node --no-experimental-strip-types --test tests/*.test.mjs`, `tests/docs.test.mjs`, live CLI smoke checks, and an independent read-only verifier over `37db32a..HEAD` (`Risk: item 2, 3, 4`).

## Tasks

- [x] **T1** (`S1`) — Route: delegated (`writer`, parallelism/preparation for >250 LOC core layer) — Core security, redaction, shared utils, auth, providers & engine hardening — Commit: `68bf7b3` (495/495 pass; 455 pass / 40 TS-skipped on Node 20 compat)
- [x] **T2** (`S2`) — Route: delegated (`writer`, parallel with T3, disjoint edit surface) — State stores, caching, browser/OpenCode safety, Omarchy, routing, renderers & MCP — Commit: `3accd1c` (214/214 focused tests pass)
- [x] **T3** (`S3`) — Route: delegated (`writer`, parallel with T2, disjoint edit surface) — CLI, explain, auth command, rail-patch, Pi TUI extension, packaging, systemd & docs — Commit: `26c63c0` (106/106 focused tests pass; full suite 519/519 pass, 475 pass / 44 TS-skipped on Node 20 compat)
- [x] **T4** (`S4`) — Route: inline checks + independent `research` verifier (Verification trigger: Risk items 2, 3, 4) — Full verification, verifier-defect remediation (transient Antigravity refresh sticky recovery, redacted `source` matching in `sticky.js` & `buildGroupAccountSuffixes`, `quota-panel.ts` `errorKind` parity, `PI_QUOTA_GITHUB_ORG` doc sync), and logbook closure — Commit: recorded in T4 commit (521/521 pass; 476 pass / 45 TS-skipped on Node 20 compat)

## Log

- **L1** (2026-12-16): User request verbatim: `"si hagamos todo el reporte!"` (following `"hagamos 4r review de Todo El proyecto primero"` and presentation of `4r_audit_report_v017.md` covering Tier 1, Tier 2, and Tier 3 across R1–R4).
- **L2** (2026-12-16): Independent read-only verifier (`b8981736`) verified `37db32a..26c63c0` (`S2`/`S4`/`AGENTS.md` PASS; flagged 4 small loopholes in `S1`/`S3`: Antigravity transient refresh `expiresInMin`, `buildGroupAccountSuffixes` `redact(source)` + `sticky.js` redacted `source` match, `quota-panel.ts` `errorKind` parity, and `KoralisSoft` doc leftovers). All 4 fixed with regression tests; full suite green at 521/521 pass (476 pass / 45 TS-skipped under `--no-experimental-strip-types`).

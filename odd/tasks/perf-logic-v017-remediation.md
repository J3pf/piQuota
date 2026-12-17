# ODD Feature Logbook — Full Performance & Business-Logic Remediation (pre-v0.17.0)

- **Branch**: `feat/v0.17-mcp-routing-history` (base `c31e26d`)
- **Source Report**: `/home/luisc/.gemini/antigravity-cli/brain/1fb090e8-5e62-4299-9b79-3c4def2e4dec/perf_logic_audit_report_v017.md`
- **Engram Mirror**: `odd/perf-logic-v017-remediation/tasks`
- **Deferred intentionally**: `L4-9` (`install.sh` `PI_QUOTA_REF=v0.17.0` vs `package.json` `0.16.0`) — deferred per user instruction `"pero sin hacer versión todavia"` until the `v0.17.0` release bump.

## Specs

- **S1** (Wave 1 — Engine, Auth, Backoff, HTTP, Exec & Model Math): Remediate `P2-1`..`P2-6`, `L2-1`..`L2-9`, plus `model.js` daily `windowFromSeconds` (`L3-10`) and `humanReset` `!Number.isFinite` (`L4-10`).
- **S2** (Wave 2 — Startup, Cache, Locks, Sticky, History, Notify & CLI): Remediate `P1-1`..`P1-7` and `L1-1`..`L1-10`.
- **S3** (Wave 3 — Providers, Browser SQLite, OpenCode & Statusline): Remediate `P3-1`..`P3-6` and `L3-1`..`L3-11`.
- **S4** (Wave 4 — MCP, Routing, Renderers, Omarchy 4, Pi TUI, Rail-Patch & Systemd/Installer): Remediate `P4-1`..`P4-3`, `L4-1`..`L4-8`, `L4-10`..`L4-15`.
- **S5** (Wave 5 — Seam Check, Benchmarks & Independent Verification): Reconcile `README.md` test count, run full `bash -n install.sh`, `npm run test:check-only`, `npm test`, `node --no-experimental-strip-types --test tests/*.test.mjs`, CLI cold-start benchmarks, and an independent read-only verifier over `c31e26d..HEAD`.

## Tasks

- [x] **T1** (`S1`) — Route: delegated (`jd-round1-fixer`, Wave 1 core foundation) — Engine, Auth, Backoff, HTTP, Exec & Model Math (`15` findings + `model.js` helpers) — Commit: `7709547` (525/525 non-docs pass; 480 pass / 45 TS-skipped on Node 20 compat)
- [x] **T2** (`S2`) — Route: delegated (`jd-round1-fixer`, parallel Wave 2 with T3 & T4, disjoint edit surface) — Cache, Report, Sticky, History, Notify & CLI (`17` findings) — Commit: `d957c97` (89/89 focused tests pass; +10 tests)
- [x] **T3** (`S3`) — Route: delegated (`jd-round1-fixer`, parallel Wave 3 with T2 & T4, disjoint edit surface) — Providers, Browser SQLite, OpenCode & Statusline (`17` findings) — Commit: `4046de8` (139/139 focused tests pass; +8 tests)
- [x] **T4** (`S4`) — Route: delegated (`jd-round1-fixer`, parallel Wave 4 with T2 & T3, disjoint edit surface) — MCP, Routing, Renderers, Omarchy 4, Pi TUI, Rail-Patch & Systemd (`17` findings; `L4-9` deferred to release) — Commit: `4c44133` (193/193 focused tests pass; +9 tests; full seam check 558/558 pass)
- [x] **T5** (`S5`) — Route: inline seam checks + independent `research` verifier (Verification trigger: Risk items 2, 3, 4) — Full verification, benchmarks, `bin/piquota.js` explicit `requestedFamilies` seam fix for `L4-3`, and logbook closure — Commit: recorded in T5 commit (559/559 pass; 512 pass / 47 TS-skipped on Node 20 compat)

## Log

- **L1** (2026-12-16): User request verbatim: `"Todos si son reales por orden en olas"` (following `"pero sin hacer versión todavia"` and presentation of `perf_logic_audit_report_v017.md` with 67 verified findings).
- **L2** (2026-12-16): Independent read-only verifier (`d65dc5aa`) verified `c31e26d..4c44133` (`S1`/`S2`/`S3`/`AGENTS.md` PASS; flagged 1 CLI seam defect in `S4`/`S5`: `bin/piquota.js:571,631` omitted `{ families: requestedFamilies }` when calling `recommendProvider()`, causing explicit `piquota recommend github-actions` to discard `github-actions`). Fixed in `bin/piquota.js` with regression test in `tests/args.test.mjs`; full suite 559/559 pass (512 pass / 47 TS-skipped under `--no-experimental-strip-types`).

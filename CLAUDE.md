# `kaillera-next` Agent Instructions (`CLAUDE.md`)

> [!IMPORTANT]
> **Active Redesign Phase:** `0` *(must match `activePhase` in `governance/gates.json` — verified by CI K5).*
> **Locked Architecture:** [docs/adr.md](docs/adr.md) (ADR v3.1). Code, schemas, and executable tests are the Single Source of Truth for what the system does; `docs/adr.md` records locked decisions and why.

## Architecture Overview (Transitioning from V1 to V2)

- **Governance & Ledgers (`governance/`):** Owner-locked `gates.json`, `contracts.json`, `retire.json`, `design-matrix.json`, and `invariant-retirement-map.json` drive every phase boundary and CI check.
- **V2 Target Layout (Phases 1A–3):** Flat pure-ESM layout across `shared/` (Zod v4 + binary wire codec), `core/` (C11 `kn_host.c` + `kn_rollback.c` 12-slot full-copy ring + `SoftFloat 3e`, zero RetroArch/Asyncify/EmulatorJS), `worker/` (Cloudflare Workers Paid + `RoomDO`/`LobbyDO` + Hono + Zod v4 + Drizzle D1/DO SQLite + R2 3-lifecycle storage + SFU), `web/` (pure ESM client, zero `window.*` globals, Hybrid SAB Worker + `AudioWorklet`), and `tools/training/` (isolated offline Python ML validated via `z.toJSONSchema()`).
- **Frozen V1 Production (Retired in Phase 3):** `server/`, `build/`, `deploy/static/worker.js`, `web/static/*.js`, and `web/src/` remain frozen until `v1` rooms drain to zero after Phase 2 cutover. Any edit to frozen v1 monoliths requires the `v1-fix` PR label (K3).

## Non-Negotiable Rules (ADR v3.1 K1–K6)

1. **Stop on Red Ledger or Failed Gate:** Treat every decision, threshold, and exit gate in `docs/adr.md` and `governance/gates.json` as immutable. **If any measurement, ledger check, or exit gate fails, stop immediately and return the decision to the owner (`@kwilson21`)** — never bypass, weaken, delete a test, or self-authorize a fallback.
2. **Owner-Locked Paths (K1):** `.github/CODEOWNERS` requires owner review on `docs/adr.md`, `governance/*.json`, `.github/workflows/`, `package.json`, `package-lock.json`, and `.github/CODEOWNERS`. Never add npm dependencies outside the allowlist in `governance/gates.json`.
3. **Path Guards (K3):**
   - **No Encore work before completion:** Encore UI, 7-slot FIFO queue, lobby/room chat UI, and Smash Remix Encore ROM patch are strictly blocked until `activePhase === "complete"` (see [docs/encore.md](docs/encore.md)).
   - **Frozen v1 monoliths:** Do not edit frozen v1 files (`web/static/netplay-rollback.js`, `web/static/netplay-streaming.js`, `web/static/play.js`, `server/src/**`, `build/**`) unless the PR explicitly carries the `v1-fix` label.
   - **EmulatorJS deletion gate:** Deleting `web/static/ejs/**` is blocked until gates `G1`–`G5` are `"pass"` in `governance/gates.json`.
4. **Zero Silent Skips & Negative Controls (K4):** Required ROM and secret suites fail red when `KN_ROM` or secrets are missing — never skip green. Every major gate ships a seeded negative-control mutant proving the test turns red on a bug. Self-hosted Mac ROM runner jobs run strictly on branches of this repository (never fork PRs).
5. **V2 Code Architecture & Boundaries (D11, D20):**
   - Pure ES Modules, strict TypeScript 7, zero `window.*` globals, zero explicit `any` in v2 paths.
   - Named import boundaries enforced by CI (`npm run boundaries:check`): `shared/` imports zero browser/provider code; `web/netcode/` imports zero DOM; `worker/domain/` imports zero Hono/CF bindings.
   - No non-test source file >500 LOC outside the frozen `loc500Allowlist` in `governance/gates.json`.
6. **Netplay & Determinism Invariants:**
   - Exact stick matching (zero stick tolerance); no mid-match auto-resync (non-blocking notice + opt-in manual resync only).
   - Fixed input delay per attempt (`MIN_DELAY=1`, `MAX_DELAY=12`, solo=`0`); 12-slot full-copy `split-rdram` ring.
   - Real two-player ROM verification (`tests/rb-two-player.mjs` on Mac ROM runner) runs automatically when netplay/core paths change.
7. **Scheduled-Job Health (K6):** Keep scheduled job health stamps (`governance/job-health/*.json`) green; PRs fail if any active scheduled job failed or is overdue.

## Testing, Worktree & Deploy Conventions

- **Domain-Named Tests & Mutants:** Name new unit tests and K4 negative-control mutants after the domain/invariant they verify (e.g., `v2-og-seo-privacy.mutant.test.ts`), never after PR or slice numbers (`pr1a`, `pr3b`, etc.). Prefer typed test seams/options over raw source-text `replace()` mutations so refactors do not cause false breaks.
- **Worktree & Pre-Commit Hygiene:** When using a temporary worktree with a symlinked `node_modules`, never run `git add -A` (it stages the `node_modules` symlink); stage explicit paths, keep `node_modules` linked during `git commit` for the `oxlint` hook, then `rm -f node_modules` before `git push`. Always chain local verification commands with `set -euo pipefail`, and restore manual K4 mutant edits in memory rather than `git checkout -- <file>` on uncommitted changes.
- **Cloudflare Worker Deploys:** Never run `wrangler deploy` without explicit owner (`@kwilson21`) approval, and never deploy without staging the attested Core WASM artifacts and running `KN_REQUIRE_CORE=1 npm run build` (see `.agents/skills/deploy-v2-worker/SKILL.md`).

## V2 Agent Edit & Verification Loop

1. **Scope & Impact:** After editing V2 files, run `npm run impact:select -- --working-tree` to print the exact impacted test subset fastest-first (or omit `--working-tree` to diff `origin/main...HEAD`; fails closed to full suite on config/unmapped files).
2. **Regression & Completeness Gate:** Before opening a PR, run `npm run promotion:full` (Tabu/oscillation guard on churned/reverted files + $\epsilon$-dominance multi-objective metrics against `tests/v2-metrics-baseline.json` + zero-orphan-module coverage check ensuring every new V2 `.ts` file reaches an automated test).
3. **K4 Mutant Proof & Bench Rigor:** Ship a K4 negative-control mutant for new invariants, and use `npm run bench:msprt -- --baseline <a.json> --candidate <b.json>` (always-valid paired mSPRT) for performance claims rather than fixed-seed majority voting.
4. **Coupled Refactors:** Run `npm run decoupling:plan` (exact weighted MFAS cut order) before refactoring coupled subsystems, and keep every non-test V2 source file <=500 LOC.

## Commands

```bash
npm run gov:check            # K2 governance ledgers (gates, contracts, retire, allowlists, 500-LOC, invariant map)
npm run design-matrix:check  # Axiomatic design-matrix SCC & import-boundary citation check
npm run boundaries:check     # D20 import-graph boundaries, zero window.* & zero explicit any in v2
npm run sql:check            # D4 portable SQL subset check
npm run instructions:check   # K5 AGENTS.md <-> CLAUDE.md <-> governance/gates.json sync check
npm run jobs:check           # K6 scheduled-job health check
npm run impact:select        # Print fail-closed V2 impact-graph suites (add -- --working-tree for local edits)
npm run impact:backtest      # Historical recall & V1 false-trigger backtest since 2026-12-01
npm run metrics:emit         # Emit deterministic V2 metrics snapshot JSON
npm run promotion:check      # V2 Tabu + zero-orphan coverage guard (fast, no metrics rerun)
npm run promotion:full       # Tabu + zero-orphan + epsilon-dominance V2 metrics gate
npm run decoupling:plan      # Exact weighted MFAS cut order for design-matrix SCC
npm run bench:msprt -- --baseline <a.json> --candidate <b.json>  # Paired mSPRT comparison
npm run check                # Format, lint (oxlint + anti-slop), typecheck, TS unit tests, build
just serve                   # Frozen v1 local server (http://localhost:27888)
just test-unit               # Frozen v1 server Python unit tests
```

## Instruction Sync Rule (K5)

`AGENTS.md` and `CLAUDE.md` must stay in sync with `docs/adr.md` and `governance/gates.json` (`activePhase`). Always update both files together when advancing phases.

# kaillera-next

Browser-based N64 netplay (SSB64 & Smash Remix) built on EmulatorJS (`mupen64plus-next` patched WASM core), WebRTC P2P data/media channels, and a Python FastAPI + Socket.IO signaling server.

## Architecture

- **`server/src/`** — Python FastAPI + python-socketio + uvloop signaling/room server (`:27888`). Ephemeral rooms in memory (optional Redis via `state.py`); persistent diagnostics, session logs, feedback, and retention in SQLite or Cloudflare D1 (`db.py`, `dbbackend/`, `migrations/`, `blobstore.py`).
- **`web/`** — Static HTML pages (`index.html`, `join.html`, `play.html`, `demo.html`, `admin.html`, `privacy.html`, `error.html`), plain JS engines in `web/static/` (`netplay-rollback.js`, `netplay-streaming.js`, `play.js`, `demo.js`, `admin.js`), and strict TypeScript modules in `web/src/` bundled via `esbuild` into `web/static/dist/*.js` (gitignored; exposed as `window.KNCore`, `window.KNState`, `window.KNSite`, etc.).
- **`build/`** — Patched `mupen64plus-next` WASM core build (`build.sh`, SoftFloat FPU, C rollback engine in `build/kn_rollback/`).
- **`deploy/`** — Render, VPS, and Cloudflare landing Worker (`deploy/static/worker.js`, `wrangler.landing.jsonc`).

## Commands

```bash
just serve          # Start local server (HTTP, no Redis) at http://localhost:27888
just dev            # Start Redis + server
just build          # Typecheck + TS tests + build web/static/dist/*.js bundles
just fmt            # Format Python (ruff) + JS/TS/CSS/HTML/JSON/YAML (oxfmt)
just lint           # Lint Python (ruff) + JS/TS (oxlint) + format check (oxfmt)
just test-unit      # Run server Python unit tests (non-Playwright)
npm run protocol    # Regenerate web/src/protocol.gen.ts from server/src/api/payloads.py
just two-player-test rom=/path/to/ssb64.z64   # Real 2-player rollback verification
```

Server unit tests: `just test-unit` (runs `scripts/browser_shard.py --unit` with `--noconftest -p no:playwright`).
TS tests: `npm run test:ts`.

## Critical Rules & Invariants

1. **Always build bundles after editing `web/src/`:** `web/static/dist/*.js` is gitignored. Run `npm run build` after fresh checkout or `web/src/` edits before starting the server or running browser tests.
2. **Netplay invariants ([docs/netplay-invariants.md](docs/netplay-invariants.md)):**
   - **I1 (No stall without a timeout):** Every tick-loop early-return waiting on external events must have a wall-clock deadline and recovery action.
   - **I2 (Reconnect starts clean):** All per-peer cleanup routes through `resetPeerState(slot, reason)`.
   - **R1–R6 (Rollback integrity):** Never tolerate prediction mismatches (exact stick matching; jitter is filtered at source via `KNShared.createStickDeadband`) and never auto-resync mid-match on invariant failures — fix root causes.
   - **Tick watchdog (`TICK-STUCK`):** Detection-only by design; do not add auto-recovery actions to it.
3. **Real two-player verification for netplay changes:** Any change touching the tick loop, sync, input, or WASM core must pass `tests/rb-two-player.mjs` with `JITTER=20`. Do not edit served files while a browser test is running (`version-guard.js` reloads pages on change).
4. **Core artifacts ship together:** `mupen64plus_next-wasm.data` and standalone `mupen64plus_next_libretro.{js,wasm}` must come from the same build.
5. **Frontend conventions:** `web/src/` uses strict TypeScript (`npm run protocol:check` keeps `protocol.gen.ts` synced with `server/src/api/payloads.py`). Plain scripts in `web/static/` use IIFEs + `window.*` globals (no ES modules — EmulatorJS patches browser globals).
6. **Versioning & deploy:** PRs are squash-merged using [conventional commits](https://www.conventionalcommits.org/) (`feat:` → minor, `fix:` → patch). Verified batches ship via `.github/workflows/version-bump.yml` (Tuesday schedule or manual dispatch), which bumps version/changelog, deploys Render, and deploys the Cloudflare landing Worker.

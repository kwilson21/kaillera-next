# Contributing to kaillera-next

Thanks for contributing! Bug reports, testing across devices/browsers, gamepad profiles, and pull requests are all welcome.

## Getting Started

### Prerequisites

- Python 3.11+ and [uv](https://docs.astral.sh/uv/)
- Node.js 22+
- [just](https://github.com/casey/just) (command runner)
- Optional: Docker (for local Redis)

### Setup & Local Dev

```bash
just setup          # Install Python + Node deps, build web bundles, install pre-commit
just serve          # Start server at http://localhost:27888/ (HTTP, no Redis)
```

For HTTPS setup (needed for WebRTC across devices) and deployment, see [README.md](README.md).

## Architecture Overview

- **Server (`server/src/`):** Python FastAPI + Socket.IO (`api/app.py`, `api/signaling.py`, `api/payloads.py`, `db.py`, `state.py`, `blobstore.py`, `retention.py`).
- **Frontend (`web/`):**
  - `web/src/` — Strict TypeScript modules bundled via esbuild (`npm run build`) into gitignored `web/static/dist/*.js` (`kn-core.js`, `kn-site.js`, `kn-landing.js`, `kn-join.js`, `kn-wake-art.js`).
  - `web/static/` — Plain IIFE scripts (`play.js`, `netplay-rollback.js`, `netplay-streaming.js`, `demo.js`, `admin.js`, `rollback-shadow-worker.js`). Plain scripts intentionally use IIFEs and `window.*` globals rather than ES modules for EmulatorJS compatibility.
  - Cross-module state flows through `window.KNState` (`web/src/kn-state.ts`).
- **WASM Core (`build/`):** Patched `mupen64plus-next` core with deterministic timing, SoftFloat FPU, and C-level rollback engine (`build/kn_rollback/`).

## Conventions & Checks

- **Python:** Formatted and linted with Ruff (`just fmt-py`, `just lint-py`).
- **JS/TS/CSS/HTML/JSON/YAML:** Formatted with `oxfmt` (`just fmt-js`) and linted with `oxlint` (`just lint-js`).
- **TypeScript & bundles:** Run `just build` (`typecheck` + `test:ts` + `build`). If you change `server/src/api/payloads.py`, regenerate `web/src/protocol.gen.ts` with `npm run protocol`.
- **Tests:**
  - TS unit tests: `npm run test:ts`
  - Server unit tests: `uv run --directory server --frozen --extra dev pytest --noconftest -p no:playwright`
  - Browser E2E tests: `uv run --directory server --frozen --extra dev pytest --browser chromium`
  - Two-player rollback test (requires SSB64 US ROM): `just two-player-test rom=/path/to/rom.z64`
- **Commit messages & PR titles:** PRs are squash-merged using [conventional commits](https://www.conventionalcommits.org/): `feat:` (minor bump), `fix:` (patch bump), `docs:`, `chore:`, `refactor:`, `test:` (no bump).

## License

By contributing, you agree that your contributions will be licensed under the [GPL-3.0 License](LICENSE).

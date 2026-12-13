---
name: deploy-v2-worker
description: >-
  Use this skill when deploying kaillera-next-v2 to Cloudflare Workers after explicit owner
  (@kwilson21) approval, or when verifying live assets, Core WASM files, OG cards, and room
  WebSockets on https://kaillera-next-v2.cloudflare-rxi8d.workers.dev.
---

# Deploy & Verify `kaillera-next-v2` (Cloudflare Workers)

> **Prerequisite:** Obtain explicit approval from `@kwilson21` before running `wrangler deploy`
> or applying any D1 migration.

## Steps

1. **Create a clean detached worktree off `origin/main`:**

   ```bash
   set -euo pipefail
   git fetch origin main
   git worktree add --detach ../deploy-v2 origin/main
   ln -s "$(pwd)/node_modules" ../deploy-v2/node_modules
   ```

2. **Stage the latest attested Core WASM build into `core/dist/`:**
   `core/dist/` is gitignored; deploying without it omits `/core/kn_core_webgl2.{mjs,wasm}` and
   breaks game start (`Importing a module script failed.`).

   ```bash
   set -euo pipefail
   cd ../deploy-v2
   RUN_ID=$(gh run list --workflow "Build Core WASM" --branch main --status success --limit 1 --json databaseId --jq '.[0].databaseId')
   gh run view "$RUN_ID" --json jobs --jq '.jobs[] | {name, conclusion}'
   ART_NAME=$(gh api "repos/kwilson21/kaillera-next/actions/runs/${RUN_ID}/artifacts" --jq '.artifacts[0].name')
   mkdir -p core/dist
   gh run download "$RUN_ID" -n "$ART_NAME" -D core/dist
   cat core/dist/core-manifest.json
   ```

   Verify `core/dist/kn_core_webgl2.mjs`, `core/dist/kn_core_webgl2.wasm`, and `core/dist/core-manifest.json` exist, that `repro-check` and `attest` succeeded on `$RUN_ID`, and check `git log <artifact-sha>..origin/main -- core/` is empty.

3. **Build with `KN_REQUIRE_CORE=1` and deploy:**

   ```bash
   set -euo pipefail
   cd ../deploy-v2
   KN_REQUIRE_CORE=1 npm run build
   ls -la web/dist/core
   npx wrangler deploy --config worker/wrangler.jsonc
   ```

4. **Verify live assets & headers on `https://kaillera-next-v2.cloudflare-rxi8d.workers.dev`:**
   - Verify HTTP `200`, expected `content-type`, non-zero byte length, and `cross-origin-resource-policy: same-origin` on COOP/COEP-isolated assets:
     - `/core/kn_core_webgl2.mjs` (`text/javascript`)
     - `/core/kn_core_webgl2.wasm` (`application/wasm`)
     - `/core/core-manifest.json` (`application/json`, current `abiVersion`)
     - `/workers/v2-core-worker.js` (`text/javascript`)
     - `/audio/sab-worklet-processor.js` (`text/javascript`)
   - Verify HTTP `200`, `content-type: image/jpeg`, and non-zero byte length (no `CORP: same-origin` requirement) on embeddable OG card assets:
     - `/static/og/cards/smash-remix-play.jpg` (`image/jpeg`)

5. **Run live room / OG / WS smoke check (and clean up):**
   - Production WS upgrades enforce `Origin: https://kaillera-next-v2.cloudflare-rxi8d.workers.dev` (`worker/src/index.ts`). Pass that `Origin` header from Node/CLI smoke clients.
   - Always send `{ type: "leave" }` at the end of a smoke check and confirm the room is gone from `GET /list` (zero ghost rooms left live).

6. **Remove the temporary deploy worktree:**

   ```bash
   git worktree remove --force ../deploy-v2
   ```

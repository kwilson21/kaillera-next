#!/usr/bin/env bash
set -euo pipefail

cd /app

# When RIVET_ENDPOINT is configured, serve against the self-hosted Rivet Engine.
# Otherwise run single-node local Rivet Actors backed by /app/worker/.open-orange volume.
if [ -n "${RIVET_ENDPOINT:-}" ]; then
  exec orange serve -c worker/wrangler.jsonc --ip 0.0.0.0 --port "${PORT:-8787}"
fi

exec orange dev -c worker/wrangler.jsonc --ip 0.0.0.0 --port "${PORT:-8787}" --json

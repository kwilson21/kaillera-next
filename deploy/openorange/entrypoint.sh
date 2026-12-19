#!/usr/bin/env bash
set -euo pipefail

cd /app

if [ "${ENVIRONMENT:-production}" != "development" ] && [ "${ENVIRONMENT:-production}" != "test" ]; then
  for var in TOKEN_SIGNING_SECRET IP_HASH_SALT ADMIN_KEY LIVEKIT_API_KEY LIVEKIT_API_SECRET FALLBACK_TURN_SECRET; do
    if [ -z "${!var:-}" ]; then
      echo "ERROR: ${var} is required when ENVIRONMENT=${ENVIRONMENT:-production}" >&2
      exit 1
    fi
  done
fi

# When RIVET_ENDPOINT is configured, serve against the self-hosted Rivet Engine.
# Otherwise run single-node local Rivet Actors backed by /app/worker/.open-orange volume.
if [ -n "${RIVET_ENDPOINT:-}" ]; then
  exec orange serve -c worker/wrangler.jsonc --ip 0.0.0.0 --port "${PORT:-8787}"
fi

exec orange dev -c worker/wrangler.jsonc --ip 0.0.0.0 --port "${PORT:-8787}" --json

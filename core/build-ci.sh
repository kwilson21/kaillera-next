#!/usr/bin/env bash
# core/build-ci.sh — Deterministic CI/local WebGL2 + null-video WASM build & export verifier.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${SCRIPT_DIR}/dist"

export LC_ALL=C
export TZ=UTC
if [[ -z "${SOURCE_DATE_EPOCH:-}" ]]; then
  if command -v git >/dev/null 2>&1 && git -C "${REPO_ROOT}" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    SOURCE_DATE_EPOCH="$(git -C "${REPO_ROOT}" log -1 --format=%ct 2>/dev/null || echo 0)"
  else
    SOURCE_DATE_EPOCH=0
  fi
fi
export SOURCE_DATE_EPOCH

bash "${SCRIPT_DIR}/build.sh" --webgl2
node "${SCRIPT_DIR}/verify-wasm-exports.mjs" "${DIST_DIR}/kn_core_webgl2.wasm" "${DIST_DIR}/kn_core_webgl2.mjs" --instantiate-mjs "${DIST_DIR}/kn_core_null_video_real.mjs"

ARTIFACTS=(
  "core-manifest.json"
  "kn_core_null_video_real.mjs"
  "kn_core_null_video_real.wasm"
  "kn_core_webgl2.mjs"
  "kn_core_webgl2.wasm"
)
(
  cd "${DIST_DIR}"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${ARTIFACTS[@]}" > SHA256SUMS
  else
    shasum -a 256 "${ARTIFACTS[@]}" > SHA256SUMS
  fi
)

echo "Generated ${DIST_DIR}/SHA256SUMS (SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH})."

#!/usr/bin/env bash
# core/build.sh — Clean v2 C11 core builder (ADR v3.1 D13)
#
# Modes:
#   --native-only      Build native shared library (`libkn_core_v2.so`) with host cc
#   --null-video-wasm  Build null-video headless ES module (`kn_core_null_video.{mjs,wasm}`) via emcc
#   --webgl2           Build full mupen64plus-libretro-nx WebGL2 + SoftFloat 3e WASM target
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DIST_DIR="${SCRIPT_DIR}/dist"
mkdir -p "${DIST_DIR}"

MUPEN_REPO="https://github.com/EmulatorJS/mupen64plus-libretro-nx.git"
MUPEN_SHA="4a3925d2861f17719586dffb178c1dd5339d3a68"
MODE="${1:---webgl2}"

if [[ "${MODE}" == "--native-only" ]]; then
  cc -std=c11 -O2 -Wall -Wextra -Werror -fPIC -shared \
    "${SCRIPT_DIR}/kn_rollback.c" \
    "${SCRIPT_DIR}/kn_page_hash.c" \
    "${SCRIPT_DIR}/kn_telemetry_watch.c" \
    "${SCRIPT_DIR}/kn_host.c" \
    "${SCRIPT_DIR}/kn_host_null_video.c" \
    -o "${DIST_DIR}/libkn_core_v2.so"
  echo "Built native v2 core library: ${DIST_DIR}/libkn_core_v2.so"
  exit 0
fi

if ! command -v emcc >/dev/null 2>&1; then
  echo "ERROR: emcc not found. Run inside core/Dockerfile or pass --native-only." >&2
  exit 1
fi

if [[ "${MODE}" == "--null-video-wasm" ]]; then
  emcc -std=c11 -O3 -Wall -Wextra -Werror \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker \
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=167772160 \
    "${SCRIPT_DIR}/kn_rollback.c" \
    "${SCRIPT_DIR}/kn_page_hash.c" \
    "${SCRIPT_DIR}/kn_telemetry_watch.c" \
    "${SCRIPT_DIR}/kn_host_null_video.c" \
    -o "${DIST_DIR}/kn_core_null_video.mjs"

  if command -v wasm-opt >/dev/null 2>&1; then
    wasm-opt --denan -O3 "${DIST_DIR}/kn_core_null_video.wasm" -o "${DIST_DIR}/kn_core_null_video.wasm"
  fi

  CORE_BUILD_ID="$(sha256sum "${DIST_DIR}/kn_core_null_video.wasm" "${DIST_DIR}/kn_core_null_video.mjs" | sha256sum | awk '{print $1}')"
  cat > "${DIST_DIR}/core-manifest.json" <<EOF
{
  "target": "null-video-wasm",
  "coreBuildId": "${CORE_BUILD_ID}",
  "abiVersion": 2,
  "ringSlots": 12,
  "maxDelay": 12
}
EOF
  echo "Built v2 WASM null-video target (coreBuildId=${CORE_BUILD_ID})."
  exit 0
fi

if [[ "${MODE}" == "--webgl2" ]]; then
  echo "ERROR: Full mupen64plus-libretro-nx (${MUPEN_SHA}) WebGL2 + SoftFloat 3e WASM link is pending Phase 1A Step 2; refusing to exit 0 without producing kn_core_webgl2.{mjs,wasm}." >&2
  echo "Use --native-only or --null-video-wasm for the currently wired targets." >&2
  exit 2
fi

echo "Unknown build mode: ${MODE} (expected --native-only, --null-video-wasm, or --webgl2)" >&2
exit 1

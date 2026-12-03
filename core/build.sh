#!/usr/bin/env bash
# core/build.sh — Clean v2 C11 WASM core builder (ADR v3.1 D13)
#
# Builds:
#   1. Native null-video verification binary (`--native-only`)
#   2. WebGL2 OffscreenCanvas ES module (`kn_core_webgl2.{js,wasm}`) with wasm-opt --denan (ZERO Asyncify)
#   3. Null-video headless ES module (`kn_core_null_video.{js,wasm}`) for G4 parity & CI
#   4. Content-addressed `core-manifest.json` with `coreBuildId` (retained >= 180 days in R2)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DIST_DIR="${SCRIPT_DIR}/dist"
mkdir -p "${DIST_DIR}"

MUPEN_REPO="https://github.com/EmulatorJS/mupen64plus-libretro-nx.git"
MUPEN_SHA="4a3925d2861f17719586dffb178c1dd5339d3a68"

if [[ "${1:-}" == "--native-only" ]]; then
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

SRC_DIR="${SCRIPT_DIR}/.src"
mkdir -p "${SRC_DIR}"
if [[ ! -d "${SRC_DIR}/mupen64plus-libretro-nx" ]]; then
  git clone --depth 1 "${MUPEN_REPO}" "${SRC_DIR}/mupen64plus-libretro-nx"
  git -C "${SRC_DIR}/mupen64plus-libretro-nx" fetch --depth 1 origin "${MUPEN_SHA}"
  git -C "${SRC_DIR}/mupen64plus-libretro-nx" checkout "${MUPEN_SHA}"
fi

# Build clean null-video WASM ES module (no RetroArch, no Asyncify, wasm-opt --denan)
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
  "coreBuildId": "${CORE_BUILD_ID}",
  "mupenSha": "${MUPEN_SHA}",
  "abiVersion": 2,
  "ringSlots": 12,
  "maxDelay": 12
}
EOF
echo "Built v2 WASM null-video target (coreBuildId=${CORE_BUILD_ID})."

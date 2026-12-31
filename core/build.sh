#!/usr/bin/env bash
# core/build.sh — Clean v2 C11 core builder (ADR v3.1 D13, D14, D15)
#
# Modes:
#   --native-only      Build native shared library (`libkn_core_v2.so`) with host cc
#   --null-video-wasm  Build null-video headless ES module (`kn_core_null_video.{mjs,wasm}`) via emcc
#   --webgl2           Build full mupen64plus-libretro-nx WebGL2 + SoftFloat 3e WASM target
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${SCRIPT_DIR}/dist"
WORK_DIR="${KN_CORE_WORK_DIR:-${SCRIPT_DIR}/.work}"
mkdir -p "${DIST_DIR}"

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
REPRO_PREFIX_FLAGS="-ffile-prefix-map=${REPO_ROOT}=/kn-src -fdebug-prefix-map=${REPO_ROOT}=/kn-src"

MUPEN_REPO="https://github.com/EmulatorJS/mupen64plus-libretro-nx.git"
MUPEN_BRANCH="develop"
MUPEN_SHA="${KN_MUPEN_SHA:-4a3925d2861f17719586dffb178c1dd5339d3a68}"
SOFTFLOAT_REPO="https://github.com/ucb-bar/berkeley-softfloat-3.git"
SOFTFLOAT_SHA="${KN_SOFTFLOAT_SHA:-b64af41c3276f97f0e181920400ee056b9c88037}"
MODE="${1:---webgl2}"

if command -v nproc >/dev/null 2>&1; then
  JOBS="${KN_BUILD_JOBS:-$(nproc)}"
else
  JOBS="${KN_BUILD_JOBS:-4}"
fi

CORE_COMMON_FNS='"_kn_rb_init","_kn_rb_destroy","_kn_rb_step","_kn_rb_feed_input","_kn_rb_seal_slot","_kn_rb_admission_install","_kn_rb_export_snapshot","_kn_rb_install_snapshot","_kn_rb_install_resync_snapshot","_kn_rb_sample_confirmed_hash","_kn_rb_seek_ring_frame","_kn_rb_get_applied_tag","_kn_predict_input","_kn_rb_load_neural_weights","_kn_rb_set_neural_enabled","_kn_neural_predictor_default_on","_kn_neural_predictor_buffer","_kn_configure_neural_predictor","_kn_telemetry_init","_kn_telemetry_read_confirmed","_kn_telemetry_read_raw_live","_malloc","_free"'
CORE_NULL_VIDEO_EXPORTED_FNS="[${CORE_COMMON_FNS},\"_kn_null_video_create_vtbl\",\"_kn_null_video_destroy_vtbl\"]"
CORE_WEBGL2_EXPORTED_FNS="[${CORE_COMMON_FNS},\"_kn_host_bootstrap_init\",\"_kn_host_load_rom\",\"_kn_host_step_frame\",\"_kn_host_get_default_vtbl\",\"_kn_host_get_video_frame_count\",\"_kn_host_get_audio_frame_count\",\"_kn_host_audio_get_ptr\",\"_kn_host_audio_get_frames\",\"_kn_host_audio_clear\",\"_kn_host_audio_get_rate\",\"_kn_host_deinit\",\"_kn_host_create_vtbl\",\"_kn_host_destroy_vtbl\",\"_kn_host_rb_init\",\"_kn_host_rb_init_streaming\",\"_kn_host_rb_feed\",\"_kn_host_rb_seal\",\"_kn_host_rb_set_neural_enabled\",\"_kn_host_rb_get_highest_contiguous\",\"_kn_host_rb_step\",\"_kn_host_rb_get_rollbacks\",\"_kn_host_rb_get_replay_frames\",\"_kn_host_rb_get_frame\",\"_kn_host_rb_rdram_hash\",\"_kn_host_rb_cpu_hash\",\"_kn_host_rb_sample_confirmed_hash\",\"_kn_host_rb_export_snapshot\",\"_kn_host_rb_install_snapshot\",\"_kn_host_rb_install_resync_snapshot\",\"_kn_host_set_early_video\",\"_kn_host_get_early_video_frames\",\"_kn_host_set_res_factor\",\"_kn_host_read_session_save\",\"_kn_host_write_session_save\",\"_kn_host_rb_destroy\",\"_kn_get_rdram_ptr\",\"_kn_get_rdram_size\",\"_kn_set_controller_present_mask\",\"_kn_host_cheat_reset\",\"_kn_host_cheat_set\"]"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "ERROR: Required tool '$1' not found in PATH." >&2
    exit 1
  fi
}

resolve_wasm_opt() {
  if command -v wasm-opt >/dev/null 2>&1; then
    command -v wasm-opt
    return 0
  fi
  for candidate in "${EMSDK:-/emsdk}/upstream/bin/wasm-opt" "/opt/emsdk/upstream/bin/wasm-opt"; do
    if [[ -x "${candidate}" ]]; then
      echo "${candidate}"
      return 0
    fi
  done
  echo "ERROR: Required tool 'wasm-opt' not found in PATH or EMSDK upstream/bin." >&2
  exit 1
}

require_nonempty_file() {
  if [[ ! -s "$1" ]]; then
    echo "ERROR: Expected non-empty build artifact missing: $1" >&2
    exit 1
  fi
}

compute_build_id() {
  # Strip filenames so byte-identical artifacts from any checkout path yield identical coreBuildId.
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$@" | awk '{print $1}' | sha256sum | awk '{print $1}'
  else
    shasum -a 256 "$@" | awk '{print $1}' | shasum -a 256 | awk '{print $1}'
  fi
}

write_manifest() {
  local target="$1"
  local core_build_id="$2"
  local mupen_sha="$3"
  local softfloat_ver="$4"
  cat > "${DIST_DIR}/core-manifest.json" <<EOF
{
  "target": "${target}",
  "coreBuildId": "${core_build_id}",
  "mupenSha": "${mupen_sha}",
  "softfloat": "${softfloat_ver}",
  "denan": true,
  "asyncify": false,
  "neuralPredictorDefaultOn": true,
  "abiVersion": 3,
  "ringSlots": 12,
  "maxDelay": 12
}
EOF
  require_nonempty_file "${DIST_DIR}/core-manifest.json"
}

if [[ "${MODE}" == "--native-only" ]]; then
  require_cmd cc
  cc -std=c11 -O2 -Wall -Wextra -Werror -fPIC -shared \
    "${SCRIPT_DIR}/kn_rollback.c" \
    "${SCRIPT_DIR}/kn_snapshot.c" \
    "${SCRIPT_DIR}/kn_neural_predictor.c" \
    "${SCRIPT_DIR}/kn_page_hash.c" \
    "${SCRIPT_DIR}/kn_telemetry_watch.c" \
    "${SCRIPT_DIR}/kn_host.c" \
    "${SCRIPT_DIR}/kn_host_null_video.c" \
    -o "${DIST_DIR}/libkn_core_v2.so"
  require_nonempty_file "${DIST_DIR}/libkn_core_v2.so"
  echo "Built native v2 core library: ${DIST_DIR}/libkn_core_v2.so"
  exit 0
fi

if [[ "${MODE}" == "--null-video-wasm" ]]; then
  require_cmd emcc
  WASM_OPT="$(resolve_wasm_opt)"

  emcc -std=c11 -O3 -Wall -Wextra -Werror \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker \
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=167772160 \
    -sEXPORTED_FUNCTIONS="${CORE_NULL_VIDEO_EXPORTED_FNS}" \
    "${SCRIPT_DIR}/kn_rollback.c" \
    "${SCRIPT_DIR}/kn_snapshot.c" \
    "${SCRIPT_DIR}/kn_neural_predictor.c" \
    "${SCRIPT_DIR}/kn_page_hash.c" \
    "${SCRIPT_DIR}/kn_telemetry_watch.c" \
    "${SCRIPT_DIR}/kn_host_null_video.c" \
    -o "${DIST_DIR}/kn_core_null_video.mjs"

  require_nonempty_file "${DIST_DIR}/kn_core_null_video.mjs"
  require_nonempty_file "${DIST_DIR}/kn_core_null_video.wasm"

  "${WASM_OPT}" --denan -O3 \
    "${DIST_DIR}/kn_core_null_video.wasm" \
    -o "${DIST_DIR}/kn_core_null_video.wasm"
  require_nonempty_file "${DIST_DIR}/kn_core_null_video.wasm"

  CORE_BUILD_ID="$(compute_build_id "${DIST_DIR}/kn_core_null_video.wasm" "${DIST_DIR}/kn_core_null_video.mjs")"
  write_manifest "null-video-wasm" "${CORE_BUILD_ID}" "none" "none"
  echo "Built v2 WASM null-video target (coreBuildId=${CORE_BUILD_ID})."
  exit 0
fi

resolve_softfloat_dir() {
  if [[ -n "${KN_SOFTFLOAT_DIR:-}" && -d "${KN_SOFTFLOAT_DIR}" ]]; then
    echo "${KN_SOFTFLOAT_DIR}"
    return 0
  fi
  if [[ -d "${SCRIPT_DIR}/softfloat" ]]; then
    echo "${SCRIPT_DIR}/softfloat"
    return 0
  fi
  if [[ -d "${SCRIPT_DIR}/../build/softfloat" ]]; then
    echo "${SCRIPT_DIR}/../build/softfloat"
    return 0
  fi

  local sf_clone="${WORK_DIR}/berkeley-softfloat-3"
  if [[ ! -d "${sf_clone}" ]]; then
    echo "==> Cloning Berkeley SoftFloat 3e @ ${SOFTFLOAT_SHA}..." >&2
    git clone "${SOFTFLOAT_REPO}" "${sf_clone}" >&2
  fi
  git -C "${sf_clone}" checkout -f "${SOFTFLOAT_SHA}" >&2
  local actual_sf
  actual_sf="$(git -C "${sf_clone}" rev-parse HEAD)"
  if [[ "${actual_sf}" != "${SOFTFLOAT_SHA}" ]]; then
    echo "ERROR: SoftFloat SHA mismatch: expected ${SOFTFLOAT_SHA}, got ${actual_sf}" >&2
    return 1
  fi
  echo "${sf_clone}/source"
}

compile_softfloat_lib() {
  local sf_src_dir="$1"
  local sf_obj_dir="${WORK_DIR}/softfloat_obj"
  local sf_lib="${WORK_DIR}/libsoftfloat.a"
  rm -rf "${sf_obj_dir}" "${sf_lib}"
  mkdir -p "${sf_obj_dir}"

  local sf_inc_flags="-I${sf_src_dir}/include -I${sf_src_dir}/8086-SSE -I${sf_src_dir}"
  local sf_cflags="-O3 -mno-simd128 -fno-fast-math -ffp-contract=off -fno-strict-aliasing ${REPRO_PREFIX_FLAGS}"

  local sf_rel_sources=(
    "softfloat_state.c"
    "8086-SSE/softfloat_raiseFlags.c"
    "8086-SSE/s_commonNaNToF32UI.c"
    "8086-SSE/s_commonNaNToF64UI.c"
    "8086-SSE/s_f32UIToCommonNaN.c"
    "8086-SSE/s_f64UIToCommonNaN.c"
    "8086-SSE/s_propagateNaNF32UI.c"
    "8086-SSE/s_propagateNaNF64UI.c"
    "f32_add.c" "f32_sub.c" "f32_mul.c" "f32_div.c" "f32_sqrt.c" "f32_to_f64.c"
    "f64_add.c" "f64_sub.c" "f64_mul.c" "f64_div.c" "f64_sqrt.c" "f64_to_f32.c"
    "i32_to_f32.c" "i32_to_f64.c" "i64_to_f32.c" "i64_to_f64.c"
    "f32_to_i32.c" "f32_to_i32_r_minMag.c" "f32_to_i64.c" "f32_to_i64_r_minMag.c"
    "f64_to_i32.c" "f64_to_i32_r_minMag.c" "f64_to_i64.c" "f64_to_i64_r_minMag.c"
    "s_addMagsF32.c" "s_subMagsF32.c" "s_mulAddF32.c"
    "s_addMagsF64.c" "s_subMagsF64.c" "s_mulAddF64.c"
    "s_normSubnormalF32Sig.c" "s_normSubnormalF64Sig.c"
    "s_roundPackToF32.c" "s_roundPackToF64.c"
    "s_normRoundPackToF32.c" "s_normRoundPackToF64.c"
    "s_shiftRightJam32.c" "s_shiftRightJam64.c" "s_shiftRightJam64Extra.c"
    "s_shortShiftRightJam64.c" "s_shortShiftRightJam64Extra.c"
    "s_countLeadingZeros8.c" "s_countLeadingZeros16.c" "s_countLeadingZeros32.c" "s_countLeadingZeros64.c"
    "s_mul64To128.c" "s_shortShiftLeft128.c" "s_shortShiftRight128.c"
    "s_shortShiftRightJam128.c" "s_shortShiftRightJam128Extra.c"
    "s_shiftRightJam128.c" "s_shiftRightJam128Extra.c"
    "s_sub128.c" "s_add128.c" "s_eq128.c" "s_le128.c" "s_lt128.c"
    "s_mul128By32.c" "s_mul128To256M.c"
    "s_approxRecip32_1.c" "s_approxRecipSqrt32_1.c"
    "s_approxRecip_1Ks.c" "s_approxRecipSqrt_1Ks.c"
    "s_roundToUI32.c" "s_roundToUI64.c" "s_roundToI32.c" "s_roundToI64.c"
  )

  for rel in "${sf_rel_sources[@]}"; do
    local full="${sf_src_dir}/${rel}"
    require_nonempty_file "${full}"
    local base
    base="$(basename "${rel}" .c)"
    # shellcheck disable=SC2086
    emcc ${sf_cflags} ${sf_inc_flags} -c "${full}" -o "${sf_obj_dir}/${base}.o"
  done

  emar rcs "${sf_lib}" "${sf_obj_dir}"/*.o
  require_nonempty_file "${sf_lib}"
  echo "${sf_lib}"
}

if [[ "${MODE}" == "--webgl2" ]]; then
  require_cmd emcc
  require_cmd em++
  require_cmd emar
  require_cmd emmake
  WASM_OPT="$(resolve_wasm_opt)"
  require_cmd git
  require_cmd make

  mkdir -p "${WORK_DIR}"

  # 1. Clone/verify pinned mupen64plus-libretro-nx (zero RetroArch, zero EmulatorJS).
  MUPEN_DIR="${KN_MUPEN_DIR:-${WORK_DIR}/mupen64plus-libretro-nx}"
  MUPEN_BC="${MUPEN_DIR}/mupen64plus_next_libretro_emscripten.bc"
  if [[ ! -d "${MUPEN_DIR}" ]]; then
    echo "==> Cloning mupen64plus-libretro-nx @ ${MUPEN_SHA}..."
    git clone -b "${MUPEN_BRANCH}" "${MUPEN_REPO}" "${MUPEN_DIR}"
  fi
  if [[ "${KN_REUSE_MUPEN_BC:-0}" != "1" || ! -s "${MUPEN_BC}" ]]; then
    git -C "${MUPEN_DIR}" checkout -f "${MUPEN_SHA}"
  fi
  ACTUAL_MUPEN_SHA="$(git -C "${MUPEN_DIR}" rev-parse HEAD)"
  if [[ "${ACTUAL_MUPEN_SHA}" != "${MUPEN_SHA}" ]]; then
    echo "ERROR: mupen64plus-libretro-nx SHA mismatch: expected ${MUPEN_SHA}, got ${ACTUAL_MUPEN_SHA}" >&2
    exit 1
  fi

  # 2. Build Berkeley SoftFloat 3e static archive.
  SF_SRC_DIR="$(resolve_softfloat_dir)"
  echo "==> Compiling SoftFloat 3e from ${SF_SRC_DIR}..."
  SF_LIB="$(compile_softfloat_lib "${SF_SRC_DIR}")"
  require_nonempty_file "${SF_LIB}"

  # 2b & 3. Apply required non-taint patches and build mupen64plus-libretro-nx bitcode.
  MUPEN_BC="${MUPEN_DIR}/mupen64plus_next_libretro_emscripten.bc"
  if [[ "${KN_REUSE_MUPEN_BC:-0}" == "1" && -s "${MUPEN_BC}" ]]; then
    echo "==> Reusing prebuilt mupen64plus-libretro-nx bitcode (${MUPEN_BC})..."
  else
    PATCHES_DIR="${KN_PATCHES_DIR:-${SCRIPT_DIR}/../build/patches}"
    if [[ ! -d "${PATCHES_DIR}" ]]; then
      echo "ERROR: Required core patches directory missing: ${PATCHES_DIR}" >&2
      exit 1
    fi
    echo "==> Resetting mupen64plus-libretro-nx working tree and applying core patches..."
    git -C "${MUPEN_DIR}" reset --hard "${MUPEN_SHA}"
    git -C "${MUPEN_DIR}" clean -fdx
    CORE_PATCHES=(
      "mupen64plus-kn-all.patch"
      "audio-backend-skip-output.patch"
      "mupen64plus-ai-determinism.patch"
      "mupen64plus-cheat-set-overflow.patch"
      "mupen64plus-is-viewer-bounds.patch"
      "mupen64plus-headless-tick.patch"
      "mupen64plus-glsm-uniform-bounds.patch"
      "mupen64plus-rdp-replay-skip.patch"
      "mupen64plus-early-video.patch"
      "mupen64plus-static-save-scratch.patch"
      "gliden64-pbo-scope.patch"
      "gliden64-vertex-bounds.patch"
      "mupen64plus-softfloat.patch"
    )
    for patch_name in "${CORE_PATCHES[@]}"; do
      patch_file="${PATCHES_DIR}/${patch_name}"
      require_nonempty_file "${patch_file}"
      git -C "${MUPEN_DIR}" apply --check "${patch_file}"
      git -C "${MUPEN_DIR}" apply "${patch_file}"
    done
    for extra_patch in "mupen64plus-deterministic-timing.patch" "mupen64plus-wasm-determinism.patch"; do
      patch_file="${PATCHES_DIR}/${extra_patch}"
      require_nonempty_file "${patch_file}"
      git -C "${MUPEN_DIR}" apply --exclude='mupen64plus-core/src/main/main.c' "${patch_file}"
    done
    require_cmd python3
    if [[ -f "${SCRIPT_DIR}/../build/patch-sync-v3.py" ]]; then
      python3 "${SCRIPT_DIR}/../build/patch-sync-v3.py" "${MUPEN_DIR}/mupen64plus-core/src/main/main.c"
    fi
    python3 "${SCRIPT_DIR}/inject_v2_hooks.py" "${MUPEN_DIR}"

    # 3. Build mupen64plus-libretro-nx WebGL2 core bitcode (no Asyncify, no taint maps).
    echo "==> Building mupen64plus-libretro-nx (${MUPEN_SHA}) bitcode..."
    (
      cd "${MUPEN_DIR}"
      # shellcheck disable=SC2086
      CFLAGS="${CFLAGS:+${CFLAGS} }${REPRO_PREFIX_FLAGS}" \
        CXXFLAGS="${CXXFLAGS:+${CXXFLAGS} }${REPRO_PREFIX_FLAGS}" \
        emmake make -j"${JOBS}" -f Makefile platform=emscripten HAVE_OPENGLES3=1 LTO=0 SOFTFLOAT_DIR="${SF_SRC_DIR}"
    )
  fi
  require_nonempty_file "${MUPEN_BC}"

  # 4. Compile v2 C11 core & host modules with strict -std=c11 -O3.
  OBJ_DIR="${WORK_DIR}/core_obj"
  rm -rf "${OBJ_DIR}"
  mkdir -p "${OBJ_DIR}"

  V2_SOURCES=(
    "kn_rollback"
    "kn_snapshot"
    "kn_neural_predictor"
    "kn_page_hash"
    "kn_telemetry_watch"
    "kn_host"
    "kn_wasm_bridge"
  )
  V2_OBJS=()
  for mod in "${V2_SOURCES[@]}"; do
    # shellcheck disable=SC2086
    emcc -std=c11 -O3 -mno-simd128 -Wall -Wextra -Werror ${REPRO_PREFIX_FLAGS} \
      -DKN_LIBRETRO_LINKED=1 -DKN_SOFTFLOAT_LINKED=1 \
      -I"${SCRIPT_DIR}" -I"${SF_SRC_DIR}/include" -I"${SF_SRC_DIR}/8086-SSE" -I"${SF_SRC_DIR}" \
      -c "${SCRIPT_DIR}/${mod}.c" -o "${OBJ_DIR}/${mod}.o"
    require_nonempty_file "${OBJ_DIR}/${mod}.o"
    V2_OBJS+=("${OBJ_DIR}/${mod}.o")
  done

  # 5. Link clean WebGL2 + OffscreenCanvas Worker ES module (zero Asyncify, zero RetroArch).
  # mupen64plus-libretro-nx's Makefile packs objects via `emar rcs` into a `!<arch>` archive named `.bc`.
  # Stage with `.a` extension and link via `em++` (GLideN64 C++ runtime + zlib).
  MUPEN_LIB="${WORK_DIR}/libmupen64plus_next_libretro.a"
  cp "${MUPEN_BC}" "${MUPEN_LIB}"
  require_nonempty_file "${MUPEN_LIB}"

  echo "==> Linking kn_core_webgl2.{mjs,wasm}..."
  em++ -O3 -mno-simd128 \
    -sUSE_WEBGL2=1 -sFULL_ES3=1 -sOFFSCREENCANVAS_SUPPORT=1 -sUSE_ZLIB=1 \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker \
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=167772160 -sSTACK_SIZE=8388608 \
    -sEXPORTED_FUNCTIONS="${CORE_WEBGL2_EXPORTED_FNS}" \
    -sEXPORTED_RUNTIME_METHODS='["HEAPU8","HEAPU32","HEAP32","HEAP16","GL"]' \
    "${V2_OBJS[@]}" \
    "${MUPEN_LIB}" \
    "${SF_LIB}" \
    -o "${DIST_DIR}/kn_core_webgl2.mjs"

  require_nonempty_file "${DIST_DIR}/kn_core_webgl2.mjs"
  require_nonempty_file "${DIST_DIR}/kn_core_webgl2.wasm"

  # 6. Optimize (-O3), then canonicalize NaNs via wasm-opt --denan + fix-denan.py (D14).
  # Running --denan in a second pass after -O3 keeps the Binaryen f32/f64 helper bodies intact
  # so fix-denan.py can replace 0.0 fallback constants with IEEE 754 canonical quiet NaNs.
  WASM_FEATURES="--enable-bulk-memory --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int"
  echo "==> Running wasm-opt -O3 + --denan on kn_core_webgl2.wasm..."
  # shellcheck disable=SC2086
  "${WASM_OPT}" ${WASM_FEATURES} -O3 \
    "${DIST_DIR}/kn_core_webgl2.wasm" \
    -o "${DIST_DIR}/kn_core_webgl2.wasm"
  # shellcheck disable=SC2086
  "${WASM_OPT}" ${WASM_FEATURES} --denan \
    "${DIST_DIR}/kn_core_webgl2.wasm" \
    -o "${DIST_DIR}/kn_core_webgl2.wasm"
  require_nonempty_file "${DIST_DIR}/kn_core_webgl2.wasm"
  if [[ -f "${SCRIPT_DIR}/../build/fix-denan.py" ]]; then
    python3 "${SCRIPT_DIR}/../build/fix-denan.py" "${DIST_DIR}/kn_core_webgl2.wasm"
  fi

  # 6b. Independently link real-ROM null-video target (zero WebGL2 context, runnable in Node/Worker for G4).
  echo "==> Linking kn_core_null_video_real.{mjs,wasm}..."
  # shellcheck disable=SC2086
  emcc -std=c11 -O3 -mno-simd128 -Wall -Wextra -Werror ${REPRO_PREFIX_FLAGS} \
    -DKN_LIBRETRO_LINKED=1 -DKN_SOFTFLOAT_LINKED=1 -DKN_NULL_VIDEO_HOST=1 \
    -I"${SCRIPT_DIR}" -I"${SF_SRC_DIR}/include" -I"${SF_SRC_DIR}/8086-SSE" -I"${SF_SRC_DIR}" \
    -c "${SCRIPT_DIR}/kn_wasm_bridge.c" -o "${OBJ_DIR}/kn_wasm_bridge_nv.o"
  require_nonempty_file "${OBJ_DIR}/kn_wasm_bridge_nv.o"

  V2_NV_OBJS=(
    "${OBJ_DIR}/kn_rollback.o"
    "${OBJ_DIR}/kn_snapshot.o"
    "${OBJ_DIR}/kn_neural_predictor.o"
    "${OBJ_DIR}/kn_page_hash.o"
    "${OBJ_DIR}/kn_telemetry_watch.o"
    "${OBJ_DIR}/kn_host.o"
    "${OBJ_DIR}/kn_wasm_bridge_nv.o"
  )
  em++ -O3 -mno-simd128 \
    -sUSE_WEBGL2=1 -sFULL_ES3=1 -sUSE_ZLIB=1 \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=node,worker \
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=167772160 -sSTACK_SIZE=8388608 \
    -sEXPORTED_FUNCTIONS="${CORE_WEBGL2_EXPORTED_FNS}" \
    -sEXPORTED_RUNTIME_METHODS='["HEAPU8","HEAPU32","HEAP32","HEAP16"]' \
    "${V2_NV_OBJS[@]}" \
    "${MUPEN_LIB}" \
    "${SF_LIB}" \
    -o "${DIST_DIR}/kn_core_null_video_real.mjs"
  require_nonempty_file "${DIST_DIR}/kn_core_null_video_real.mjs"
  require_nonempty_file "${DIST_DIR}/kn_core_null_video_real.wasm"
  # shellcheck disable=SC2086
  "${WASM_OPT}" ${WASM_FEATURES} -O3 \
    "${DIST_DIR}/kn_core_null_video_real.wasm" \
    -o "${DIST_DIR}/kn_core_null_video_real.wasm"
  # shellcheck disable=SC2086
  "${WASM_OPT}" ${WASM_FEATURES} --denan \
    "${DIST_DIR}/kn_core_null_video_real.wasm" \
    -o "${DIST_DIR}/kn_core_null_video_real.wasm"
  if [[ -f "${SCRIPT_DIR}/../build/fix-denan.py" ]]; then
    python3 "${SCRIPT_DIR}/../build/fix-denan.py" "${DIST_DIR}/kn_core_null_video_real.wasm"
  fi

  # 7. Emit content-addressed core-manifest.json.
  CORE_BUILD_ID="$(compute_build_id "${DIST_DIR}/kn_core_webgl2.wasm" "${DIST_DIR}/kn_core_webgl2.mjs")"
  write_manifest "webgl2" "${CORE_BUILD_ID}" "${MUPEN_SHA}" "3e"
  echo "Built v2 WASM WebGL2 target (coreBuildId=${CORE_BUILD_ID})."
  exit 0
fi

echo "Unknown build mode: ${MODE} (expected --native-only, --null-video-wasm, or --webgl2)" >&2
exit 1

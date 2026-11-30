#!/bin/bash
# Compile the rollback engine (build/kn_rollback) natively, against the
# stand-in core in fake_core.c, as a shared library for pytest.
#
# The source is prepared the way build/build.sh prepares it for the core:
# a copy, with build/inject-rb-probes.py run over it (which also declares
# rb_log ahead of its first use, without which the file does not compile).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SRC="$ROOT/build/kn_rollback"
OUT="$HERE/build"
opt=-O0
output="$OUT/libkn_rollback_test.so"
probe="$ROOT/build/inject-rb-probes.py"
files=(kn_rollback.c kn_rollback.h kn_gameplay_addrs.h kn_hash_registry.c kn_hash_registry.h)
if [[ $# -eq 3 && $1 == --revision ]]; then
    revision=$2
    output=$3
    mkdir -p "$(dirname "$output")"
    OUT=$(mktemp -d)
    trap 'rm -rf "$OUT"' EXIT
    opt=-O2
elif [[ $# -ne 0 ]]; then
    echo 'usage: build_native.sh [--revision GIT_REF|current OUTPUT_LIBRARY]' >&2
    exit 2
fi
mkdir -p "$OUT/src"
if [[ -n ${revision:-} && $revision != current ]]; then
    commit=$(git -C "$ROOT" rev-parse --verify --end-of-options "${revision}^{commit}")
    for name in "${files[@]}"; do
        git -C "$ROOT" show "$commit:build/kn_rollback/$name" > "$OUT/src/$name"
    done
    probe="$OUT/inject-rb-probes.py"
    git -C "$ROOT" show "$commit:build/inject-rb-probes.py" > "$probe"
else
    for name in "${files[@]}"; do cp "$SRC/$name" "$OUT/src/"; done
fi
python3 "$probe" "$OUT/src" >/dev/null

# The Darwin linker rejects unresolved symbols in dylibs by default.
link_flags=(-shared -fPIC "$opt" -g)
if [[ "$(uname -s)" != Darwin ]]; then
    link_flags+=(-Wl,--no-undefined)
fi

gcc "${link_flags[@]}" \
    -I"$OUT/src" -DKN_ENABLE_HASH_REGISTRY \
    "$OUT/src/kn_rollback.c" "$OUT/src/kn_hash_registry.c" "$HERE/fake_core.c" \
    -o "$output"

echo "Built $output"

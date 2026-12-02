#!/bin/bash
# Compile the rollback engine (build/kn_rollback) natively, against the
# stand-in core in fake_core.c, as a shared library for pytest.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SRC="$ROOT/build/kn_rollback"
OUT="$HERE/build"
opt=-O0
output="$OUT/libkn_rollback_test.so"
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

if [ "$(uname -s)" = "Darwin" ]; then
    LD_NO_UNDEFINED="-Wl,-undefined,error"
else
    LD_NO_UNDEFINED="-Wl,--no-undefined"
fi

if [[ -n ${revision:-} && $revision != current ]]; then
    mkdir -p "$OUT/src"
    commit=$(git -C "$ROOT" rev-parse --verify --end-of-options "${revision}^{commit}")
    for name in "${files[@]}"; do
        git -C "$ROOT" show "$commit:build/kn_rollback/$name" > "$OUT/src/$name"
    done
    if git -C "$ROOT" cat-file -e "$commit:build/inject-rb-probes.py" 2>/dev/null; then
        probe="$OUT/inject-rb-probes.py"
        git -C "$ROOT" show "$commit:build/inject-rb-probes.py" > "$probe"
        python3 "$probe" "$OUT/src" >/dev/null
    fi
    build_src="$OUT/src"
else
    mkdir -p "$OUT"
    build_src="$SRC"
fi

cc -shared -fPIC "$opt" -g -Wall -Wextra "$LD_NO_UNDEFINED" \
    -I"$build_src" -DKN_ENABLE_HASH_REGISTRY \
    "$build_src/kn_rollback.c" "$build_src/kn_hash_registry.c" "$HERE/fake_core.c" \
    -o "$output"

echo "Built $output"

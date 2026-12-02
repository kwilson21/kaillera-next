#!/bin/bash
# Compile the rollback engine (build/kn_rollback) natively, against the
# stand-in core in fake_core.c, as a shared library for pytest.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SRC="$ROOT/build/kn_rollback"
OUT="$HERE/build"
mkdir -p "$OUT"

if [ "$(uname -s)" = "Darwin" ]; then
    LD_NO_UNDEFINED="-Wl,-undefined,error"
else
    LD_NO_UNDEFINED="-Wl,--no-undefined"
fi

cc -shared -fPIC -O0 -g -Wall -Wextra "$LD_NO_UNDEFINED" \
    -I"$SRC" -DKN_ENABLE_HASH_REGISTRY \
    "$SRC/kn_rollback.c" "$SRC/kn_hash_registry.c" "$HERE/fake_core.c" \
    -o "$OUT/libkn_rollback_test.so"

echo "Built $OUT/libkn_rollback_test.so"

#!/usr/bin/env python3
"""Post-process wasm-opt --denan output to use canonical NaN instead of 0.0.

Parses the WASM binary section table and inspects ONLY function bodies in
the Code section (id=10), matching the exact Binaryen --denan helper
function bodies (including the f32.eq / f64.eq self-equality NaN guard):

  f32 helper (18 bytes):
    00                      ; 0 locals
    20 00 20 00 5B          ; local.get 0; local.get 0; f32.eq
    04 7D 20 00             ; if (result f32) local.get 0
    05 43 00000000 0B       ; else f32.const 0.0 end  -> f32.const canonical NaN (0x7FC00000)
    0B                      ; end

  f64 helper (22 bytes):
    00                      ; 0 locals
    20 00 20 00 61          ; local.get 0; local.get 0; f64.eq
    04 7C 20 00             ; if (result f64) local.get 0
    05 44 00*8 0B           ; else f64.const 0.0 end  -> f64.const canonical NaN (0x7FF8000000000000)
    0B                      ; end

Never mutates arbitrary C/C++ functions or data segments, and fails with a
non-zero exit code if either helper is not found.
"""
import sys

WASM_MAGIC_VERSION = b"\x00asm\x01\x00\x00\x00"
CODE_SECTION_ID = 10

F32_DENAN_ORIG = bytes([
    0x00,
    0x20, 0x00, 0x20, 0x00, 0x5B,
    0x04, 0x7D, 0x20, 0x00,
    0x05, 0x43, 0x00, 0x00, 0x00, 0x00, 0x0B,
    0x0B,
])
F32_DENAN_CANON = bytes([
    0x00,
    0x20, 0x00, 0x20, 0x00, 0x5B,
    0x04, 0x7D, 0x20, 0x00,
    0x05, 0x43, 0x00, 0x00, 0xC0, 0x7F, 0x0B,
    0x0B,
])

F64_DENAN_ORIG = bytes([
    0x00,
    0x20, 0x00, 0x20, 0x00, 0x61,
    0x04, 0x7C, 0x20, 0x00,
    0x05, 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0B,
    0x0B,
])
F64_DENAN_CANON = bytes([
    0x00,
    0x20, 0x00, 0x20, 0x00, 0x61,
    0x04, 0x7C, 0x20, 0x00,
    0x05, 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF8, 0x7F, 0x0B,
    0x0B,
])


def _read_uleb128(buf: bytes | bytearray, pos: int) -> tuple[int, int]:
    val = 0
    shift = 0
    while True:
        if pos >= len(buf):
            raise ValueError(f"truncated ULEB128 at offset {pos}")
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7
        if shift > 35:
            raise ValueError(f"overlong ULEB128 at offset {pos}")


def patch_denan(data: bytes) -> bytes:
    if len(data) < 8 or data[:8] != WASM_MAGIC_VERSION:
        raise ValueError("input is not a valid WebAssembly v1 binary")

    result = bytearray(data)
    counts = {"f32": 0, "f64": 0}
    found_code_section = False

    pos = 8
    while pos < len(result):
        sec_id = result[pos]
        pos += 1
        sec_len, pos = _read_uleb128(result, pos)
        sec_end = pos + sec_len
        if sec_end > len(result):
            raise ValueError(f"section {sec_id} extends past EOF ({sec_end} > {len(result)})")

        if sec_id == CODE_SECTION_ID:
            found_code_section = True
            func_count, p = _read_uleb128(result, pos)
            for _ in range(func_count):
                body_len, p = _read_uleb128(result, p)
                body_end = p + body_len
                if body_end > sec_end:
                    raise ValueError(f"function body extends past Code section ({body_end} > {sec_end})")
                body = bytes(result[p:body_end])
                if body == F32_DENAN_ORIG:
                    result[p:body_end] = F32_DENAN_CANON
                    counts["f32"] += 1
                elif body == F64_DENAN_ORIG:
                    result[p:body_end] = F64_DENAN_CANON
                    counts["f64"] += 1
                p = body_end
            if p != sec_end:
                raise ValueError(f"Code section trailing bytes ({p} != {sec_end})")

        pos = sec_end

    if not found_code_section:
        raise RuntimeError("WASM Code section (id=10) not found")
    if counts["f32"] == 0 or counts["f64"] == 0:
        raise RuntimeError(
            f"Expected at least 1 f32 and 1 f64 --denan helper function in Code section, "
            f"matched f32={counts['f32']}, f64={counts['f64']}"
        )

    print(f"    Patched {counts['f32']} f32, {counts['f64']} f64 --denan helper function(s) in Code section")
    return bytes(result)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("usage: fix-denan.py <in.wasm> [out.wasm]", file=sys.stderr)
        sys.exit(1)

    in_path = sys.argv[1]
    out_path = sys.argv[2] if len(sys.argv) > 2 else in_path

    with open(in_path, "rb") as f:
        raw = f.read()

    patched = patch_denan(raw)

    with open(out_path, "wb") as f:
        f.write(patched)

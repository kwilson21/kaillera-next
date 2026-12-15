#!/usr/bin/env python3
"""Inject scalar WASM SIMD (-mno-simd128) and GLideN64 netplay RDRAM write guards (ADR v3.1 D14, G4, G5)."""

import pathlib


def inject_scalar_simd_makefile(mupen_dir: pathlib.Path) -> None:
    """Disable WASM SIMD128 in Makefile so wasm-opt --denan never emits v128 lane zeroing helpers."""
    makefile = mupen_dir / "Makefile"
    src = makefile.read_text(encoding="utf-8")
    old_flag = "CPUFLAGS += -msimd128 -fno-tree-vectorize"
    new_flag = "CPUFLAGS += -mno-simd128 -fno-tree-vectorize"
    if new_flag in src:
        return
    if old_flag not in src:
        raise SystemExit(f"FATAL: CPUFLAGS -msimd128 anchor not found in {makefile}")
    makefile.write_text(src.replace(old_flag, new_flag, 1), encoding="utf-8")


def _insert_after_unique(src: str, anchor: str, insertion: str, label: str, path: pathlib.Path) -> str:
    if insertion in src:
        return src
    newline = "\r\n" if "\r\n" in src else "\n"
    anchor_nl = anchor.replace("\n", newline)
    insertion_nl = insertion.replace("\n", newline)
    if insertion_nl in src:
        return src
    count = src.count(anchor_nl)
    if count != 1:
        raise SystemExit(f"FATAL: {label} anchor count ({count}) != 1 in {path}")
    return src.replace(anchor_nl, anchor_nl + insertion_nl, 1)


def inject_gliden64_netplay_rdram_guards(mupen_dir: pathlib.Path) -> None:
    """Skip direct GLideN64 RDRAM writes when color/depth RDRAM copies are disabled (netplay mode)."""
    fb_path = mupen_dir / "GLideN64" / "src" / "FrameBuffer.cpp"
    src = fb_path.read_bytes().decode("utf-8")
    if "KN_V2_NO_NETPLAY_RDRAM_WRITE" in src:
        return

    fill_anchor = (
        "void FrameBufferList::fillRDRAM(s32 ulx, s32 uly, s32 lrx, s32 lry)\n"
        "{\n"
        "\tif (m_pCurrent == nullptr)\n"
        "\t\treturn;\n"
    )
    fill_guard = (
        "\n\t/* KN_V2_NO_NETPLAY_RDRAM_WRITE: ADR v3.1 D14/G4 — never mutate RDRAM in netplay mode. */\n"
        "\tif (config.frameBufferEmulation.copyToRDRAM == Config::ctDisable &&\n"
        "\t\tconfig.frameBufferEmulation.copyDepthToRDRAM == Config::cdDisable)\n"
        "\t\treturn;\n"
    )
    src = _insert_after_unique(src, fill_anchor, fill_guard, "FrameBufferList::fillRDRAM", fb_path)

    copy_anchor = (
        "\t// Auxiliary frame buffer\n"
        "\tif (isAuxiliary() && config.frameBufferEmulation.copyAuxToRDRAM == 0) {\n"
    )
    copy_guard = (
        "\t\tif (config.frameBufferEmulation.copyToRDRAM == Config::ctDisable &&\n"
        "\t\t\tconfig.frameBufferEmulation.copyDepthToRDRAM == Config::cdDisable) {\n"
        "\t\t\tm_RdramCopy.resize(dataSize);\n"
        "\t\t\tmemcpy(m_RdramCopy.data(), RDRAM + m_startAddress, dataSize);\n"
        "\t\t\treturn;\n"
        "\t\t}\n"
    )
    src = _insert_after_unique(src, copy_anchor, copy_guard, "FrameBuffer::copyRdram", fb_path)

    fb_path.write_bytes(src.encode("utf-8"))


def inject_v2_determinism(mupen_dir: pathlib.Path) -> None:
    inject_scalar_simd_makefile(mupen_dir)
    inject_gliden64_netplay_rdram_guards(mupen_dir)

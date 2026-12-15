#!/usr/bin/env python3
"""Inject minimal v2 deterministic rollback hooks into mupen64plus-libretro-nx.

Ports only the non-taint hooks required by ADR v3.1 D13/D14:
1. libretro/libretro.c: kn_apply_controller_present, kn_set_controller_present_mask, kn_set_fb_rdram_copy
2. mupen64plus-core/src/main/main.c: kn_pack_hidden_state_impl, kn_restore_hidden_state_impl
3. mupen64plus-rsp-hle/src/plugin.c: kn_hle_state_size, kn_hle_save_to, kn_hle_restore_from

Fails fast (exit 1) if any anchor is missing.
"""

import pathlib
import sys

from inject_v2_determinism import inject_v2_determinism


def inject_libretro_hooks(mupen_dir: pathlib.Path) -> None:
    path = mupen_dir / "libretro" / "libretro.c"
    src = path.read_text(encoding="utf-8")

    if "kn_controller_present_mask" not in src:
        needle = "int pad_present[4] = {1, 1, 1, 1};\n"
        if needle not in src:
            raise SystemExit(f"FATAL: pad_present anchor not found in {path}")
        snippet = needle + """static int kn_controller_present_mask = 0x0f;

static void kn_apply_controller_present(int slot)
{
    int present;
    if (slot < 0 || slot >= 4)
        return;
    present = (kn_controller_present_mask >> slot) & 1;
    pad_present[slot] = present;
    if (controller[slot].control)
        controller[slot].control->Present = present;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE void kn_set_controller_present_mask(int mask)
{
    int i;
    kn_controller_present_mask = mask & 0x0f;
    for (i = 0; i < 4; i++)
        kn_apply_controller_present(i);
}
#endif

"""
        src = src.replace(needle, snippet, 1)

    if "kn_set_fb_rdram_copy" not in src:
        fb_anchor = "uint32_t EnableCopyDepthToRDRAM = 0;\n"
        if fb_anchor not in src:
            raise SystemExit(f"FATAL: EnableCopyDepthToRDRAM anchor not found in {path}")
        fb_snippet = fb_anchor + """#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE void kn_set_fb_rdram_copy(int enable)
{
    EnableCopyColorToRDRAM = enable ? 2u : 0u;
    EnableCopyDepthToRDRAM = enable ? 1u : 0u;
}
#endif
"""
        src = src.replace(fb_anchor, fb_snippet, 1)

    path.write_text(src, encoding="utf-8")


def inject_hidden_state_hooks(mupen_dir: pathlib.Path) -> None:
    path = mupen_dir / "mupen64plus-core" / "src" / "main" / "main.c"
    src = path.read_text(encoding="utf-8")
    if "kn_pack_hidden_state_impl" in src:
        return

    src += """
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE void kn_pack_hidden_state_impl(uint32_t *out) {
    if (!out) return;
    out[0] = (uint32_t)g_dev.ai.fifo[0].duration;
    out[1] = (uint32_t)g_dev.ai.fifo[0].length;
    out[2] = (uint32_t)g_dev.ai.fifo[1].duration;
    out[3] = (uint32_t)g_dev.ai.fifo[1].length;
    out[4] = (uint32_t)g_dev.sp.rsp_task_locked;
    out[5] = (uint32_t)g_dev.r4300.cp0.interrupt_unsafe_state;
    out[6] = (uint32_t)g_dev.si.dma_duration;
    out[7] = *r4300_cp0_last_addr(&g_dev.r4300.cp0);
    out[8] = 0u;
    out[9] = (uint32_t)g_dev.vi.field;
    out[10] = (uint32_t)g_dev.vi.delay;
    out[11] = (uint32_t)g_dev.ai.last_read;
    out[12] = (uint32_t)g_dev.ai.delayed_carry;
    out[13] = (uint32_t)g_dev.ai.samples_format_changed;
    out[14] = (uint32_t)g_dev.si.dma_dir;
    out[15] = (uint32_t)g_dev.dp.do_on_unfreeze;
    out[16] = *r4300_cp0_next_interrupt(&g_dev.r4300.cp0);
    out[17] = (uint32_t)*r4300_cp0_cycle_count(&g_dev.r4300.cp0);
}

EMSCRIPTEN_KEEPALIVE void kn_restore_hidden_state_impl(const uint32_t *in) {
    if (!in) return;
    g_dev.ai.fifo[0].duration = (unsigned int)in[0];
    g_dev.ai.fifo[0].length = (unsigned int)in[1];
    g_dev.ai.fifo[1].duration = (unsigned int)in[2];
    g_dev.ai.fifo[1].length = (unsigned int)in[3];
    g_dev.sp.rsp_task_locked = (int)in[4];
    g_dev.r4300.cp0.interrupt_unsafe_state = (int)in[5];
    g_dev.si.dma_duration = (unsigned int)in[6];
    *r4300_cp0_last_addr(&g_dev.r4300.cp0) = in[7];
    g_dev.vi.field = (unsigned int)in[9];
    g_dev.vi.delay = (unsigned int)in[10];
    g_dev.ai.last_read = (uint32_t)in[11];
    g_dev.ai.delayed_carry = (uint32_t)in[12];
    g_dev.ai.samples_format_changed = (unsigned int)in[13];
    g_dev.si.dma_dir = (unsigned char)in[14];
    g_dev.dp.do_on_unfreeze = (unsigned char)in[15];
    *r4300_cp0_next_interrupt(&g_dev.r4300.cp0) = in[16];
    *r4300_cp0_cycle_count(&g_dev.r4300.cp0) = (int)in[17];
}
#endif
"""
    path.write_text(src, encoding="utf-8")


def inject_hle_hooks(mupen_dir: pathlib.Path) -> None:
    path = mupen_dir / "mupen64plus-rsp-hle" / "src" / "plugin.c"
    src = path.read_text(encoding="utf-8")
    if "kn_hle_state_size" in src:
        return

    src += """
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <stddef.h>
#include <string.h>
#define KN_HLE_RB_OFFSET offsetof(struct hle_t, alist_buffer)
#define KN_HLE_RB_SIZE   (offsetof(struct hle_t, cached_ucodes) - offsetof(struct hle_t, alist_buffer))
EMSCRIPTEN_KEEPALIVE int kn_hle_state_size(void) { return (int)KN_HLE_RB_SIZE; }
EMSCRIPTEN_KEEPALIVE void kn_hle_save_to(uint8_t *buf) {
    if (buf) memcpy(buf, ((uint8_t *)&g_hle) + KN_HLE_RB_OFFSET, KN_HLE_RB_SIZE);
}
EMSCRIPTEN_KEEPALIVE void kn_hle_restore_from(const uint8_t *buf) {
    if (buf) memcpy(((uint8_t *)&g_hle) + KN_HLE_RB_OFFSET, buf, KN_HLE_RB_SIZE);
}
#endif
"""
    path.write_text(src, encoding="utf-8")


def inject_path1_sync_frame(mupen_dir: pathlib.Path) -> None:
    """Path 1 (ADR v3.1 D13): synchronous vi_frame_done exit — zero libco/Asyncify."""
    # 1. pure_interp.c: exit interpreter loop synchronously when kn_vi_frame_done is set.
    interp_path = mupen_dir / "mupen64plus-core" / "src" / "device" / "r4300" / "pure_interp.c"
    interp_src = interp_path.read_text(encoding="utf-8")
    if "kn_vi_frame_done" not in interp_src:
        old_loop = """void run_pure_interpreter(struct r4300_core* r4300)
{
   *r4300_stop(r4300) = 0;
   *r4300_pc_struct(r4300) = &r4300->interp_PC;
   *r4300_pc(r4300) = r4300->cp0.last_addr = r4300->start_address;

   while (!*r4300_stop(r4300))
   {"""
        new_loop = """int kn_vi_frame_done = 0;

void kn_run_pure_interpreter_frame(struct r4300_core* r4300)
{
   kn_vi_frame_done = 0;
   while (!*r4300_stop(r4300) && !kn_vi_frame_done)
   {
     InterpretOpcode(r4300);
   }
}

void run_pure_interpreter(struct r4300_core* r4300)
{
   *r4300_stop(r4300) = 0;
   kn_vi_frame_done = 0;
   *r4300_pc_struct(r4300) = &r4300->interp_PC;
   *r4300_pc(r4300) = r4300->cp0.last_addr = r4300->start_address;

   while (!*r4300_stop(r4300) && !kn_vi_frame_done)
   {"""
        if old_loop not in interp_src:
            raise SystemExit(f"FATAL: run_pure_interpreter anchor not found in {interp_path}")
        interp_src = interp_src.replace(old_loop, new_loop, 1)
        interp_path.write_text(interp_src, encoding="utf-8")

    # 2. main.c: keep main_run() device-referenced structs static and return after 1 frame.
    main_path = mupen_dir / "mupen64plus-core" / "src" / "main" / "main.c"
    main_src = main_path.read_text(encoding="utf-8")
    if "kn_main_step_one_frame" not in main_src:
        for decl in [
            "    struct file_storage eep;\n",
            "    struct file_storage fla;\n",
            "    struct file_storage sra;\n",
            "    struct dd_disk dd_disk;\n",
            "    struct audio_out_backend_interface audio_out_backend_libretro;\n",
            "    int control_ids[GAME_CONTROLLERS_COUNT];\n",
            "    struct controller_input_compat cin_compats[GAME_CONTROLLERS_COUNT];\n",
            "    struct file_storage mpk_storages[GAME_CONTROLLERS_COUNT];\n",
            "    struct file_storage mpk;\n",
            "    void* joybus_devices[PIF_CHANNELS_COUNT];\n",
            "    const struct joybus_device_interface* ijoybus_devices[PIF_CHANNELS_COUNT];\n",
        ]:
            if decl not in main_src:
                raise SystemExit(f"FATAL: main_run declaration anchor not found: {decl.strip()}")
            main_src = main_src.replace(decl, "    static " + decl.lstrip(), 1)

        run_anchor = "    run_device(&g_dev);\n"
        if run_anchor not in main_src:
            raise SystemExit(f"FATAL: run_device anchor not found in {main_path}")
        run_replace = """    run_device(&g_dev);
#ifdef __EMSCRIPTEN__
    {
        extern int kn_vi_frame_done;
        if (kn_vi_frame_done) return M64ERR_SUCCESS;
    }
#endif
"""
        main_src = main_src.replace(run_anchor, run_replace, 1)
        main_src = main_src.replace("        co_switch(retro_thread);", "        /* Path 1: synchronous return */", 1)

        main_src += """
#ifdef __EMSCRIPTEN__
static int kn_sync_booted = 0;

void kn_main_step_one_frame(void) {
    extern int kn_vi_frame_done;
    extern void kn_run_pure_interpreter_frame(struct r4300_core* r4300);
    if (!kn_sync_booted) {
        kn_sync_booted = 1;
        main_run();
        return;
    }
    kn_vi_frame_done = 0;
    kn_run_pure_interpreter_frame(&g_dev.r4300);
}

void kn_main_shutdown_sync(void) {
    if (!kn_sync_booted) return;
    kn_sync_booted = 0;
    *r4300_stop(&g_dev.r4300) = 1;
    close_pif();
    rsp.romClosed();
    input.romClosed();
    audio.romClosed();
    gfx.romClosed();
    g_EmulatorRunning = 0;
    StateChanged(M64CORE_EMU_STATE, M64EMU_STOPPED);
}
#endif
"""
        main_path.write_text(main_src, encoding="utf-8")

    # 3. libretro.c: replace libco co_create/co_switch with direct Path 1 synchronous calls.
    lr_path = mupen_dir / "libretro" / "libretro.c"
    lr_src = lr_path.read_text(encoding="utf-8")
    if "kn_main_step_one_frame" not in lr_src:
        lr_replacements = [
            (
                "        retro_thread = co_active();\n        game_thread = co_create(65536 * sizeof(void*) * 16, (void (*)(void))EmuThreadFunction);",
                "        retro_thread = NULL;\n        game_thread = NULL;",
            ),
            (
                "           CoreDoCommand(M64CMD_STOP, 0, NULL);\n           co_switch(game_thread); /* Let the core thread finish */",
                "           { extern void kn_main_shutdown_sync(void); kn_main_shutdown_sync(); }",
            ),
            (
                "       glsm_ctl(GLSM_CTL_STATE_BIND, NULL);\n    }\n\n    co_switch(game_thread);",
                "       glsm_ctl(GLSM_CTL_STATE_BIND, NULL);\n    }\n\n    initializing = false;\n    { extern void kn_main_step_one_frame(void); kn_main_step_one_frame(); }",
            ),
            (
                "       co_switch(retro_thread);",
                "       { extern int kn_vi_frame_done; kn_vi_frame_done = 1; }",
            ),
        ]
        for old_snip, new_snip in lr_replacements:
            if old_snip not in lr_src:
                raise SystemExit(f"FATAL: libretro Path 1 anchor not found: {old_snip!r}")
            lr_src = lr_src.replace(old_snip, new_snip, 1)
        lr_path.write_text(lr_src, encoding="utf-8")


def inject_v2_cpu_ext_state(mupen_dir: pathlib.Path) -> None:
    """Append v2 cartridge SRAM/EEPROM/FlashRAM + SP FIFO + CP0/CP2 latch + controller status
    to kn_sync_read_cpu/kn_sync_write_cpu so rollbacks crossing cartridge save writes or SP DMA
    remain 100% bit-identical across all 8 MiB RDRAM (ADR v3.1 D14, G5)."""
    main_path = mupen_dir / "mupen64plus-core" / "src" / "main" / "main.c"
    src = main_path.read_text(encoding="utf-8")
    if "0x4B4E5632u" in src:
        return

    read_size_anchor = (
        "    size_t needed_size = base_size + 2u + rcp_size + (size_t)PIF_CHANNELS_COUNT + ext_size;\n"
    )
    read_size_replace = """    uint8_t *v2_sram_ptr = (dev->cart.sram.storage && dev->cart.sram.istorage && dev->cart.sram.istorage->data && dev->cart.sram.istorage->size) ? dev->cart.sram.istorage->data(dev->cart.sram.storage) : NULL;
    size_t v2_sram_sz = v2_sram_ptr ? dev->cart.sram.istorage->size(dev->cart.sram.storage) : 0u;
    uint8_t *v2_eep_ptr = (dev->cart.eeprom.storage && dev->cart.eeprom.istorage && dev->cart.eeprom.istorage->data && dev->cart.eeprom.istorage->size) ? dev->cart.eeprom.istorage->data(dev->cart.eeprom.storage) : NULL;
    size_t v2_eep_sz = v2_eep_ptr ? dev->cart.eeprom.istorage->size(dev->cart.eeprom.storage) : 0u;
    uint8_t *v2_fla_ptr = (dev->cart.flashram.storage && dev->cart.flashram.istorage && dev->cart.flashram.istorage->data && dev->cart.flashram.istorage->size) ? dev->cart.flashram.istorage->data(dev->cart.flashram.storage) : NULL;
    size_t v2_fla_sz = v2_fla_ptr ? dev->cart.flashram.istorage->size(dev->cart.flashram.storage) : 0u;
    size_t v2_ext_size = 4u + 8u + 8u + sizeof(dev->sp.fifo) + (size_t)GAME_CONTROLLERS_COUNT + 12u + v2_sram_sz + v2_eep_sz + v2_fla_sz;
    size_t needed_size = base_size + 2u + rcp_size + (size_t)PIF_CHANNELS_COUNT + ext_size + v2_ext_size;
"""
    if src.count(read_size_anchor) != 1:
        raise SystemExit(f"FATAL: kn_sync_read_cpu needed_size anchor count != 1 in {main_path}")
    src = src.replace(read_size_anchor, read_size_replace, 1)

    read_tail_anchor = (
        "    { uint8_t fm = dev->cart.flashram.mode; *p++ = fm; }\n"
        "    return (uint32_t)(p - buf);\n"
    )
    read_tail_replace = """    { uint8_t fm = dev->cart.flashram.mode; *p++ = fm; }
    {
        uint32_t v2_magic = 0x4B4E5632u;
        uint64_t l0 = dev->r4300.cp0.latch;
        uint64_t l2 = dev->r4300.cp2.latch;
        uint32_t sram_u32 = (uint32_t)v2_sram_sz;
        uint32_t eep_u32 = (uint32_t)v2_eep_sz;
        uint32_t fla_u32 = (uint32_t)v2_fla_sz;
        memcpy(p, &v2_magic, 4); p += 4;
        memcpy(p, &l0, 8); p += 8;
        memcpy(p, &l2, 8); p += 8;
        memcpy(p, dev->sp.fifo, sizeof(dev->sp.fifo)); p += sizeof(dev->sp.fifo);
        for (i = 0; i < GAME_CONTROLLERS_COUNT; i++) { *p++ = dev->controllers[i].status; }
        memcpy(p, &sram_u32, 4); p += 4;
        if (v2_sram_sz > 0u) { memcpy(p, v2_sram_ptr, v2_sram_sz); p += v2_sram_sz; }
        memcpy(p, &eep_u32, 4); p += 4;
        if (v2_eep_sz > 0u) { memcpy(p, v2_eep_ptr, v2_eep_sz); p += v2_eep_sz; }
        memcpy(p, &fla_u32, 4); p += 4;
        if (v2_fla_sz > 0u) { memcpy(p, v2_fla_ptr, v2_fla_sz); p += v2_fla_sz; }
    }
    return (uint32_t)(p - buf);
"""
    if src.count(read_tail_anchor) != 1:
        raise SystemExit(f"FATAL: kn_sync_read_cpu tail anchor count != 1 in {main_path}")
    src = src.replace(read_tail_anchor, read_tail_replace, 1)

    write_validate_anchor = (
        "        if (!has_sentinel) return -1;\n"
        "    }\n"
        "    memcpy(r4300_regs(&dev->r4300), p, 32*8); p += 32*8;\n"
    )
    write_validate_replace = """        if (!has_sentinel) return -1;
    }
    {
        size_t v2_off = min_size + 2u + rcp_size + (size_t)PIF_CHANNELS_COUNT + ext_size;
        if ((size_t)size > v2_off) {
            const uint8_t *vp = buf + v2_off;
            size_t vrem = (size_t)size - v2_off;
            size_t hdr_min = 4u + 8u + 8u + sizeof(dev->sp.fifo) + (size_t)GAME_CONTROLLERS_COUNT + 12u;
            uint32_t v2_magic = 0u;
            uint32_t sram_u32 = 0u, eep_u32 = 0u, fla_u32 = 0u;
            if (vrem < 4u) return -1;
            memcpy(&v2_magic, vp, 4);
            if (v2_magic == 0x4B4E5632u) {
                if (vrem < hdr_min) return -1;
                vp += 4u + 8u + 8u + sizeof(dev->sp.fifo) + (size_t)GAME_CONTROLLERS_COUNT;
                vrem -= 4u + 8u + 8u + sizeof(dev->sp.fifo) + (size_t)GAME_CONTROLLERS_COUNT;
                memcpy(&sram_u32, vp, 4); vp += 4; vrem -= 4;
                if ((size_t)sram_u32 > vrem) return -1;
                if (sram_u32 > 0u) {
                    if (!dev->cart.sram.storage || !dev->cart.sram.istorage || !dev->cart.sram.istorage->data || !dev->cart.sram.istorage->size) return -1;
                    if (!dev->cart.sram.istorage->data(dev->cart.sram.storage) || dev->cart.sram.istorage->size(dev->cart.sram.storage) != (size_t)sram_u32) return -1;
                }
                vp += sram_u32; vrem -= sram_u32;
                if (vrem < 4u) return -1;
                memcpy(&eep_u32, vp, 4); vp += 4; vrem -= 4;
                if ((size_t)eep_u32 > vrem) return -1;
                if (eep_u32 > 0u) {
                    if (!dev->cart.eeprom.storage || !dev->cart.eeprom.istorage || !dev->cart.eeprom.istorage->data || !dev->cart.eeprom.istorage->size) return -1;
                    if (!dev->cart.eeprom.istorage->data(dev->cart.eeprom.storage) || dev->cart.eeprom.istorage->size(dev->cart.eeprom.storage) != (size_t)eep_u32) return -1;
                }
                vp += eep_u32; vrem -= eep_u32;
                if (vrem < 4u) return -1;
                memcpy(&fla_u32, vp, 4); vp += 4; vrem -= 4;
                if ((size_t)fla_u32 > vrem) return -1;
                if (fla_u32 > 0u) {
                    if (!dev->cart.flashram.storage || !dev->cart.flashram.istorage || !dev->cart.flashram.istorage->data || !dev->cart.flashram.istorage->size) return -1;
                    if (!dev->cart.flashram.istorage->data(dev->cart.flashram.storage) || dev->cart.flashram.istorage->size(dev->cart.flashram.storage) != (size_t)fla_u32) return -1;
                }
            }
        }
    }
    memcpy(r4300_regs(&dev->r4300), p, 32*8); p += 32*8;
"""
    if src.count(write_validate_anchor) != 1:
        raise SystemExit(f"FATAL: kn_sync_write_cpu pre-validation anchor count != 1 in {main_path}")
    src = src.replace(write_validate_anchor, write_validate_replace, 1)

    write_tail_anchor = (
        "        { dev->cart.flashram.mode = *p++; }\n"
        "    }\n"
        "    {\n"
        "        uint32_t *cp0 = r4300_cp0_regs(&dev->r4300.cp0);\n"
    )
    write_tail_replace = """        { dev->cart.flashram.mode = *p++; }
    }
    if ((size_t)(buf + size - p) >= 4u) {
        uint32_t v2_magic = 0u;
        memcpy(&v2_magic, p, 4);
        if (v2_magic == 0x4B4E5632u) {
            uint64_t l0 = 0u, l2 = 0u;
            uint32_t sram_u32 = 0u, eep_u32 = 0u, fla_u32 = 0u;
            p += 4;
            memcpy(&l0, p, 8); p += 8;
            memcpy(&l2, p, 8); p += 8;
            dev->r4300.cp0.latch = l0;
            dev->r4300.cp2.latch = l2;
            memcpy(dev->sp.fifo, p, sizeof(dev->sp.fifo)); p += sizeof(dev->sp.fifo);
            for (i = 0; i < GAME_CONTROLLERS_COUNT; i++) { dev->controllers[i].status = *p++; }
            memcpy(&sram_u32, p, 4); p += 4;
            if (sram_u32 > 0u) { memcpy(dev->cart.sram.istorage->data(dev->cart.sram.storage), p, (size_t)sram_u32); }
            p += sram_u32;
            memcpy(&eep_u32, p, 4); p += 4;
            if (eep_u32 > 0u) { memcpy(dev->cart.eeprom.istorage->data(dev->cart.eeprom.storage), p, (size_t)eep_u32); }
            p += eep_u32;
            memcpy(&fla_u32, p, 4); p += 4;
            if (fla_u32 > 0u) { memcpy(dev->cart.flashram.istorage->data(dev->cart.flashram.storage), p, (size_t)fla_u32); }
            p += fla_u32;
        }
    }
    {
        uint32_t *cp0 = r4300_cp0_regs(&dev->r4300.cp0);
"""
    if src.count(write_tail_anchor) != 1:
        raise SystemExit(f"FATAL: kn_sync_write_cpu tail anchor count != 1 in {main_path}")
    src = src.replace(write_tail_anchor, write_tail_replace, 1)

    main_path.write_text(src, encoding="utf-8")


def inject_null_video_plugin(mupen_dir: pathlib.Path) -> None:
    """Allow independently linked null-video real-ROM builds (kn_null_video_mode == 1)
    to run mupen64plus-core with zero GL/WebGL2 calls for ADR v3.1 G4 parity."""
    plugin_path = mupen_dir / "mupen64plus-core" / "src" / "plugin" / "plugin.c"
    src = plugin_path.read_text(encoding="utf-8")
    if "kn_null_video_mode" in src:
        return

    rdp_anchor = "void plugin_connect_rdp_api(enum rdp_plugin_type type)\n{\n"
    rdp_replace = """extern int kn_null_video_mode;
static GFX_INFO kn_nv_gfx_info;
static m64p_error CALL kn_nv_ver(m64p_plugin_type *t, int *v, int *a, const char **n, int *c) {
    if (t) *t = M64PLUGIN_GFX; if (v) *v = 0x10000; if (a) *a = GFX_API_VERSION;
    if (n) *n = "Mupen64Plus-KN-NullVideo"; if (c) *c = 0; return M64ERR_SUCCESS;
}
static void CALL kn_nv_noop(void) {}
static void CALL kn_nv_move(int x, int y) { (void)x; (void)y; }
static int CALL kn_nv_init(GFX_INFO info) { kn_nv_gfx_info = info; return 1; }
static int CALL kn_nv_open(void) { return 1; }
static void CALL kn_nv_dlist(void) {
    if (kn_nv_gfx_info.MI_INTR_REG) *kn_nv_gfx_info.MI_INTR_REG |= 0x20u;
    if (kn_nv_gfx_info.DPC_STATUS_REG) *kn_nv_gfx_info.DPC_STATUS_REG &= ~0x68u;
    if (kn_nv_gfx_info.CheckInterrupts) kn_nv_gfx_info.CheckInterrupts();
}
static void CALL kn_nv_read2(void *d, int *w, int *h, int f) { (void)d; (void)w; (void)h; (void)f; }
static void CALL kn_nv_rendcb(void (*cb)(int)) { (void)cb; }
static void CALL kn_nv_fbr(unsigned int a) { (void)a; }
static void CALL kn_nv_fbw(unsigned int a, unsigned int s) { (void)a; (void)s; }
static void CALL kn_nv_fbi(void *p) { (void)p; }
static gfx_plugin_functions kn_nv_gfx = {
    kn_nv_ver, kn_nv_noop, kn_nv_init, kn_nv_move, kn_nv_dlist, kn_nv_dlist,
    kn_nv_noop, kn_nv_open, kn_nv_noop, kn_nv_noop, kn_nv_noop, kn_nv_noop,
    kn_nv_read2, kn_nv_rendcb, ResizeVideoOutput, kn_nv_fbr, kn_nv_fbw, kn_nv_fbi
};

void plugin_connect_rdp_api(enum rdp_plugin_type type)
{
   if (kn_null_video_mode) { current_rdp_type = RDP_PLUGIN_NONE; return; }
"""
    if src.count(rdp_anchor) != 1:
        raise SystemExit(f"FATAL: plugin_connect_rdp_api anchor count != 1 in {plugin_path}")
    src = src.replace(rdp_anchor, rdp_replace, 1)

    connect_anchor = "      case RDP_PLUGIN_NONE:\n      default:\n         break;\n"
    connect_replace = "      case RDP_PLUGIN_NONE:\n         if (kn_null_video_mode) gfx = kn_nv_gfx;\n         break;\n      default:\n         break;\n"
    if src.count(connect_anchor) != 1:
        raise SystemExit(f"FATAL: RDP_PLUGIN_NONE anchor count != 1 in {plugin_path}")
    src = src.replace(connect_anchor, connect_replace, 1)
    plugin_path.write_text(src, encoding="utf-8")


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("Usage: inject_v2_hooks.py <mupen64plus-libretro-nx-dir>")
    mupen_dir = pathlib.Path(sys.argv[1])
    inject_libretro_hooks(mupen_dir)
    inject_hidden_state_hooks(mupen_dir)
    inject_hle_hooks(mupen_dir)
    inject_path1_sync_frame(mupen_dir)
    inject_v2_cpu_ext_state(mupen_dir)
    inject_null_video_plugin(mupen_dir)
    inject_v2_determinism(mupen_dir)
    print(f"Injected v2 deterministic hooks (Path 1 + KNV2 cart/ext + null-video) into {mupen_dir}")


if __name__ == "__main__":
    main()

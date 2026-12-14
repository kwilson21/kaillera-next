#!/usr/bin/env python3
"""Inject kn_sync_write OOB-throw localization probes into main.c.

Replaces the kn_sync_write body with an instrumented version that updates
two volatile globals (kn_diag_ksw_section, kn_diag_ksw_offset) at every
major section boundary while preserving the upfront full payload size check.

Idempotent — runs after patch-sync-v3.py.
"""

import sys
import pathlib

ORIGINAL = """EMSCRIPTEN_KEEPALIVE int kn_sync_write(const uint8_t *buf, uint32_t size) {
    extern void invalidate_cached_code_hacktarux(struct r4300_core* r4300, uint32_t address, size_t size);
    struct device *dev = &g_dev; const uint8_t *p = buf; const uint32_t *header; int i, version; char queue[1024]; uint32_t pc_val, delay_slot = 0, skip_jump = 0; size_t tlb_offset, queue_offset, min_size; int tlb_changed = 0;
    if (!buf || size < 16) return -1;
    header = (const uint32_t *)p;
    if (header[0] == 0x4B4E5334 && header[1] == 4) version = 4;
    else if (header[0] == 0x4B4E5333 && header[1] == 3) version = 3;
    else if (header[0] == 0x4B4E5331 && header[1] == 1) version = 1;
    else return -1;
    /* Upfront full payload size check so truncated resync payloads return -1
     * cleanly before mutating any emulator state or trapping OOB. */
    tlb_offset = 16u + (size_t)RDRAM_MAX_SIZE + (32u * 8u) + ((size_t)CP0_REGS_COUNT * 4u) + 8u + (32u * sizeof(cp1_reg)) + 8u + 24u;
    if (version >= 4) tlb_offset += 8u;
    if (version >= 3) {
        tlb_offset += ((size_t)RDRAM_MAX_MODULES_COUNT * (size_t)RDRAM_REGS_COUNT * 4u)
            + ((size_t)MI_REGS_COUNT * 4u) + ((size_t)PI_REGS_COUNT * 4u)
            + ((size_t)SP_REGS_COUNT * 4u) + ((size_t)SP_REGS2_COUNT * 4u)
            + ((size_t)SI_REGS_COUNT * 4u) + 1u
            + ((size_t)VI_REGS_COUNT * 4u) + 12u
            + ((size_t)RI_REGS_COUNT * 4u) + ((size_t)AI_REGS_COUNT * 4u)
            + sizeof(dev->ai.fifo[0]) + sizeof(dev->ai.fifo[1]) + 8u
            + ((size_t)DPC_REGS_COUNT * 4u) + ((size_t)DPS_REGS_COUNT * 4u) + 1u + 4u;
    } else {
        tlb_offset += 8u;
    }
    queue_offset = tlb_offset + (32u * sizeof(dev->r4300.cp0.tlb.entries[0]));
    min_size = queue_offset + sizeof(queue) + (size_t)SP_MEM_SIZE + (size_t)PIF_RAM_SIZE;
    if (version >= 3) {
        min_size += (size_t)PIF_CHANNELS_COUNT + 4u + 128u + 8u + 4u + 2u + 1u;
    }
    if ((size_t)size < min_size) return -1;
    /* Pre-validate all 32 TLB entries and the 1024-byte event queue BEFORE
     * mutating any live emulator state so malformed payloads cannot hang
     * tlb_map() or over-read past queue[] in load_eventqueue_infos(). */
    for (i = 0; i < 32; i++) {
        struct tlb_entry te;
        memcpy(&te, buf + tlb_offset + ((size_t)i * sizeof(te)), sizeof(te));
        if (te.v_even && (te.start_even > te.end_even || te.end_even > 0xFFFFF000u || (te.start_even & 0xFFFu) != 0u)) return -1;
        if (te.v_odd && (te.start_odd > te.end_odd || te.end_odd > 0xFFFFF000u || (te.start_odd & 0xFFFu) != 0u)) return -1;
    }
    {
        const uint8_t *qp = buf + queue_offset;
        int has_sentinel = 0;
        for (i = 0; i < (int)sizeof(queue); i += 8) {
            uint32_t ev_type;
            memcpy(&ev_type, qp + i, 4);
            if (ev_type == 0xFFFFFFFFu) { has_sentinel = 1; break; }
        }
        if (!has_sentinel) return -1;
    }
    p += 16;
    {
        uint8_t *dram_bytes = (uint8_t *)dev->rdram.dram;
        uint32_t off;
        for (off = 0; off < RDRAM_MAX_SIZE; off += 0x1000u) {
            if (memcmp(dram_bytes + off, p + off, 0x1000u) != 0) {
                memcpy(dram_bytes + off, p + off, 0x1000u);
                invalidate_cached_code_hacktarux(&dev->r4300, UINT32_C(0x80000000) + off, 0x1000u);
                invalidate_cached_code_hacktarux(&dev->r4300, UINT32_C(0xA0000000) + off, 0x1000u);
                for (i = 0; i < 32; i++) {
                    const struct tlb_entry *e = &dev->r4300.cp0.tlb.entries[i];
                    if (e->v_even && e->start_even < e->end_even &&
                        !(e->start_even >= UINT32_C(0x80000000) && e->end_even < UINT32_C(0xC0000000)) &&
                        e->phys_even < RDRAM_MAX_SIZE) {
                        uint32_t span = e->end_even - e->start_even;
                        if (off >= e->phys_even && (off - e->phys_even) < span) {
                            invalidate_cached_code_hacktarux(&dev->r4300, e->start_even + (off - e->phys_even), 0x1000u);
                        }
                    }
                    if (e->v_odd && e->start_odd < e->end_odd &&
                        !(e->start_odd >= UINT32_C(0x80000000) && e->end_odd < UINT32_C(0xC0000000)) &&
                        e->phys_odd < RDRAM_MAX_SIZE) {
                        uint32_t span = e->end_odd - e->start_odd;
                        if (off >= e->phys_odd && (off - e->phys_odd) < span) {
                            invalidate_cached_code_hacktarux(&dev->r4300, e->start_odd + (off - e->phys_odd), 0x1000u);
                        }
                    }
                }
            }
        }
        p += RDRAM_MAX_SIZE;
    }
    if (version >= 3) { for (i = 0; i < RDRAM_MAX_MODULES_COUNT; i++) { memcpy(dev->rdram.regs[i], p, RDRAM_REGS_COUNT*4); p += RDRAM_REGS_COUNT*4; } }
    memcpy(r4300_regs(&dev->r4300), p, 32*8); p += 32*8;
    memcpy(r4300_cp0_regs(&dev->r4300.cp0), p, CP0_REGS_COUNT*4); p += CP0_REGS_COUNT*4;
    { unsigned int ni; uint32_t cnt; memcpy(&ni,p,4); p+=4; memcpy(&cnt,p,4); p+=4; *r4300_cp0_next_interrupt(&dev->r4300.cp0)=ni; dev->r4300.cp0.regs[CP0_COUNT_REG]=cnt; }
    memcpy(r4300_cp1_regs(&dev->r4300.cp1), p, 32*sizeof(cp1_reg)); p += 32*sizeof(cp1_reg);
    { uint32_t f0,f31; memcpy(&f0,p,4); p+=4; memcpy(&f31,p,4); p+=4; *r4300_cp1_fcr0(&dev->r4300.cp1)=f0; *r4300_cp1_fcr31(&dev->r4300.cp1)=f31; }
    { unsigned int lb; int64_t hi,lo; memcpy(&lb,p,4); p+=4; memcpy(&hi,p,8); p+=8; memcpy(&lo,p,8); p+=8; memcpy(&pc_val,p,4); p+=4; if (version >= 4) { memcpy(&delay_slot,p,4); p+=4; memcpy(&skip_jump,p,4); p+=4; } *r4300_llbit(&dev->r4300)=lb; *r4300_mult_hi(&dev->r4300)=hi; *r4300_mult_lo(&dev->r4300)=lo; }
    if (version >= 3) {
        memcpy(dev->mi.regs, p, MI_REGS_COUNT*4); p += MI_REGS_COUNT*4;
        memcpy(dev->pi.regs, p, PI_REGS_COUNT*4); p += PI_REGS_COUNT*4;
        memcpy(dev->sp.regs, p, SP_REGS_COUNT*4); p += SP_REGS_COUNT*4;
        memcpy(dev->sp.regs2, p, SP_REGS2_COUNT*4); p += SP_REGS2_COUNT*4;
        memcpy(dev->si.regs, p, SI_REGS_COUNT*4); p += SI_REGS_COUNT*4;
        { dev->si.dma_dir = *p++; }
        memcpy(dev->vi.regs, p, VI_REGS_COUNT*4); p += VI_REGS_COUNT*4;
        { unsigned int vf,vd; uint32_t cps; memcpy(&vf,p,4); p+=4; memcpy(&vd,p,4); p+=4; memcpy(&cps,p,4); p+=4; dev->vi.field=vf; dev->vi.delay=vd; dev->vi.count_per_scanline=cps; }
        memcpy(dev->ri.regs, p, RI_REGS_COUNT*4); p += RI_REGS_COUNT*4;
        memcpy(dev->ai.regs, p, AI_REGS_COUNT*4); p += AI_REGS_COUNT*4;
        memcpy(&dev->ai.fifo[0], p, sizeof(dev->ai.fifo[0])); p += sizeof(dev->ai.fifo[0]);
        memcpy(&dev->ai.fifo[1], p, sizeof(dev->ai.fifo[1])); p += sizeof(dev->ai.fifo[1]);
        { uint32_t lr,dc; memcpy(&lr,p,4); p+=4; memcpy(&dc,p,4); p+=4; dev->ai.last_read=lr; dev->ai.delayed_carry=dc; }
        dev->ai.samples_format_changed = 1;
        memcpy(dev->dp.dpc_regs, p, DPC_REGS_COUNT*4); p += DPC_REGS_COUNT*4;
        memcpy(dev->dp.dps_regs, p, DPS_REGS_COUNT*4); p += DPS_REGS_COUNT*4;
        { dev->dp.do_on_unfreeze = *p++; }
        { uint32_t lw; memcpy(&lw,p,4); p+=4; dev->cart.cart_rom.last_write=lw; }
    } else {
        unsigned int vf,vd; memcpy(&vf,p,4); p+=4; memcpy(&vd,p,4); p+=4; dev->vi.field=vf; dev->vi.delay=vd;
    }
    {
        const size_t tlb_bytes = 32u * sizeof(dev->r4300.cp0.tlb.entries[0]);
        if (memcmp(&dev->r4300.cp0.tlb.entries[0], p, tlb_bytes) != 0) {
            memset(dev->r4300.cp0.tlb.LUT_r, 0, 0x400000); memset(dev->r4300.cp0.tlb.LUT_w, 0, 0x400000);
            for (i=0; i<32; i++) { memcpy(&dev->r4300.cp0.tlb.entries[i], p, sizeof(dev->r4300.cp0.tlb.entries[i])); p += sizeof(dev->r4300.cp0.tlb.entries[i]); tlb_map(&dev->r4300.cp0.tlb, i); }
            tlb_changed = 1;
        } else {
            p += tlb_bytes;
        }
    }
    memcpy(queue, p, sizeof(queue)); p += sizeof(queue); load_eventqueue_infos(&dev->r4300.cp0, queue);
    if (memcmp(dev->sp.mem, p, SP_MEM_SIZE) != 0) {
        memcpy(dev->sp.mem, p, SP_MEM_SIZE);
        invalidate_cached_code_hacktarux(&dev->r4300, UINT32_C(0x84000000), SP_MEM_SIZE);
        invalidate_cached_code_hacktarux(&dev->r4300, UINT32_C(0xA4000000), SP_MEM_SIZE);
    }
    p += SP_MEM_SIZE;
    memcpy(dev->pif.ram, p, PIF_RAM_SIZE); p += PIF_RAM_SIZE;
    setup_channels_format(&dev->pif);
    if (version >= 3) {
        for (i = 0; i < PIF_CHANNELS_COUNT; i++) { int8_t off = (int8_t)*p++; if (off >= 0 && off <= PIF_RAM_SIZE - 2 && (size_t)off + 2u + (size_t)(dev->pif.ram[off] & 0x3fu) + (size_t)(dev->pif.ram[off + 1] & 0x3fu) <= PIF_RAM_SIZE) setup_pif_channel(&dev->pif.channels[i], dev->pif.ram + off); else disable_pif_channel(&dev->pif.channels[i]); }
        { int32_t uf; memcpy(&uf,p,4); p+=4; dev->cart.use_flashram=uf; }
        memcpy(dev->cart.flashram.page_buf, p, 128); p += 128;
        memcpy(dev->cart.flashram.silicon_id, p, 8); p += 8;
        { uint32_t fs; memcpy(&fs,p,4); p+=4; dev->cart.flashram.status=fs; }
        { uint16_t ep; memcpy(&ep,p,2); p+=2; dev->cart.flashram.erase_page=ep; }
        { dev->cart.flashram.mode = *p++; }
    }
    if (p + 2 <= buf + size) { softfloat_roundingMode = *p++; softfloat_exceptionFlags = *p++; }
    /* The sender's ai.samples_format_changed, after the SoftFloat bytes of a v4
     * state (a v1 state has its peripheral block there); a state without it
     * keeps the 1 set above. */
    if (version >= 4 && p + 4 <= buf + size) { uint32_t sfc; memcpy(&sfc,p,4); p+=4; dev->ai.samples_format_changed = (unsigned int)sfc; }
    if (tlb_changed) {
        invalidate_cached_code_hacktarux(&dev->r4300, 0, 0);
    }
    { uint32_t *cp0 = r4300_cp0_regs(&dev->r4300.cp0); set_fpr_pointers(&dev->r4300.cp1, cp0[CP0_STATUS_REG]); update_x86_rounding_mode(&dev->r4300.cp1); dev->r4300.skip_jump = 0; savestates_load_set_pc(&dev->r4300, pc_val); dev->r4300.delay_slot = delay_slot; dev->r4300.skip_jump = skip_jump; }
    /* Match savestates_load_m64p cleanup. Importing host RDRAM/CPU state
     * without invalidating cached interpreter blocks can execute stale local
     * code after startup sync; stale interrupt-unsafe bookkeeping can also
     * strand Smash Remix in its yellow thread-error screen. */
    dev->sp.rsp_task_locked = 0;
    dev->r4300.cp0.interrupt_unsafe_state = 0;
    *r4300_cp0_last_addr(&dev->r4300.cp0) = *r4300_pc(&dev->r4300);
    return 0;
}"""

INSTRUMENTED = """/* kn_sync_write OOB-throw localization probes (diagnostic).
 * Updated at each major section boundary so JS reads the last reached
 * point after a WASM RuntimeError. */
volatile uint32_t kn_diag_ksw_section = 0;
volatile uint32_t kn_diag_ksw_offset = 0;
EMSCRIPTEN_KEEPALIVE uint32_t kn_get_diag_ksw_section(void) { return kn_diag_ksw_section; }
EMSCRIPTEN_KEEPALIVE uint32_t kn_get_diag_ksw_offset(void) { return kn_diag_ksw_offset; }
#define KSW_PROBE(n) (kn_diag_ksw_section = (uint32_t)(n), kn_diag_ksw_offset = (uint32_t)(p - buf))
EMSCRIPTEN_KEEPALIVE int kn_sync_write(const uint8_t *buf, uint32_t size) {
    extern void invalidate_cached_code_hacktarux(struct r4300_core* r4300, uint32_t address, size_t size);
    struct device *dev = &g_dev; const uint8_t *p = buf; const uint32_t *header; int i, version; char queue[1024]; uint32_t pc_val, delay_slot = 0, skip_jump = 0; size_t tlb_offset, queue_offset, min_size; int tlb_changed = 0;
    KSW_PROBE(0);
    if (!buf || size < 16) return -1;
    header = (const uint32_t *)p;
    if (header[0] == 0x4B4E5334 && header[1] == 4) version = 4;
    else if (header[0] == 0x4B4E5333 && header[1] == 3) version = 3;
    else if (header[0] == 0x4B4E5331 && header[1] == 1) version = 1;
    else return -1;
    tlb_offset = 16u + (size_t)RDRAM_MAX_SIZE + (32u * 8u) + ((size_t)CP0_REGS_COUNT * 4u) + 8u + (32u * sizeof(cp1_reg)) + 8u + 24u;
    if (version >= 4) tlb_offset += 8u;
    if (version >= 3) {
        tlb_offset += ((size_t)RDRAM_MAX_MODULES_COUNT * (size_t)RDRAM_REGS_COUNT * 4u)
            + ((size_t)MI_REGS_COUNT * 4u) + ((size_t)PI_REGS_COUNT * 4u)
            + ((size_t)SP_REGS_COUNT * 4u) + ((size_t)SP_REGS2_COUNT * 4u)
            + ((size_t)SI_REGS_COUNT * 4u) + 1u
            + ((size_t)VI_REGS_COUNT * 4u) + 12u
            + ((size_t)RI_REGS_COUNT * 4u) + ((size_t)AI_REGS_COUNT * 4u)
            + sizeof(dev->ai.fifo[0]) + sizeof(dev->ai.fifo[1]) + 8u
            + ((size_t)DPC_REGS_COUNT * 4u) + ((size_t)DPS_REGS_COUNT * 4u) + 1u + 4u;
    } else {
        tlb_offset += 8u;
    }
    queue_offset = tlb_offset + (32u * sizeof(dev->r4300.cp0.tlb.entries[0]));
    min_size = queue_offset + sizeof(queue) + (size_t)SP_MEM_SIZE + (size_t)PIF_RAM_SIZE;
    if (version >= 3) {
        min_size += (size_t)PIF_CHANNELS_COUNT + 4u + 128u + 8u + 4u + 2u + 1u;
    }
    if ((size_t)size < min_size) return -1;
    /* Pre-validate all 32 TLB entries and the 1024-byte event queue BEFORE
     * mutating any live emulator state so malformed payloads cannot hang
     * tlb_map() or over-read past queue[] in load_eventqueue_infos(). */
    for (i = 0; i < 32; i++) {
        struct tlb_entry te;
        memcpy(&te, buf + tlb_offset + ((size_t)i * sizeof(te)), sizeof(te));
        if (te.v_even && (te.start_even > te.end_even || te.end_even > 0xFFFFF000u || (te.start_even & 0xFFFu) != 0u)) return -1;
        if (te.v_odd && (te.start_odd > te.end_odd || te.end_odd > 0xFFFFF000u || (te.start_odd & 0xFFFu) != 0u)) return -1;
    }
    {
        const uint8_t *qp = buf + queue_offset;
        int has_sentinel = 0;
        for (i = 0; i < (int)sizeof(queue); i += 8) {
            uint32_t ev_type;
            memcpy(&ev_type, qp + i, 4);
            if (ev_type == 0xFFFFFFFFu) { has_sentinel = 1; break; }
        }
        if (!has_sentinel) return -1;
    }
    p += 16; KSW_PROBE(1);
    {
        uint8_t *dram_bytes = (uint8_t *)dev->rdram.dram;
        uint32_t off;
        for (off = 0; off < RDRAM_MAX_SIZE; off += 0x1000u) {
            if (memcmp(dram_bytes + off, p + off, 0x1000u) != 0) {
                memcpy(dram_bytes + off, p + off, 0x1000u);
                invalidate_cached_code_hacktarux(&dev->r4300, UINT32_C(0x80000000) + off, 0x1000u);
                invalidate_cached_code_hacktarux(&dev->r4300, UINT32_C(0xA0000000) + off, 0x1000u);
                for (i = 0; i < 32; i++) {
                    const struct tlb_entry *e = &dev->r4300.cp0.tlb.entries[i];
                    if (e->v_even && e->start_even < e->end_even &&
                        !(e->start_even >= UINT32_C(0x80000000) && e->end_even < UINT32_C(0xC0000000)) &&
                        e->phys_even < RDRAM_MAX_SIZE) {
                        uint32_t span = e->end_even - e->start_even;
                        if (off >= e->phys_even && (off - e->phys_even) < span) {
                            invalidate_cached_code_hacktarux(&dev->r4300, e->start_even + (off - e->phys_even), 0x1000u);
                        }
                    }
                    if (e->v_odd && e->start_odd < e->end_odd &&
                        !(e->start_odd >= UINT32_C(0x80000000) && e->end_odd < UINT32_C(0xC0000000)) &&
                        e->phys_odd < RDRAM_MAX_SIZE) {
                        uint32_t span = e->end_odd - e->start_odd;
                        if (off >= e->phys_odd && (off - e->phys_odd) < span) {
                            invalidate_cached_code_hacktarux(&dev->r4300, e->start_odd + (off - e->phys_odd), 0x1000u);
                        }
                    }
                }
            }
        }
        p += RDRAM_MAX_SIZE;
    }
    KSW_PROBE(2);
    if (version >= 3) { for (i = 0; i < RDRAM_MAX_MODULES_COUNT; i++) { memcpy(dev->rdram.regs[i], p, RDRAM_REGS_COUNT*4); p += RDRAM_REGS_COUNT*4; } } KSW_PROBE(3);
    memcpy(r4300_regs(&dev->r4300), p, 32*8); p += 32*8; KSW_PROBE(4);
    memcpy(r4300_cp0_regs(&dev->r4300.cp0), p, CP0_REGS_COUNT*4); p += CP0_REGS_COUNT*4; KSW_PROBE(5);
    { unsigned int ni; uint32_t cnt; memcpy(&ni,p,4); p+=4; memcpy(&cnt,p,4); p+=4; *r4300_cp0_next_interrupt(&dev->r4300.cp0)=ni; dev->r4300.cp0.regs[CP0_COUNT_REG]=cnt; } KSW_PROBE(6);
    memcpy(r4300_cp1_regs(&dev->r4300.cp1), p, 32*sizeof(cp1_reg)); p += 32*sizeof(cp1_reg); KSW_PROBE(7);
    { uint32_t f0,f31; memcpy(&f0,p,4); p+=4; memcpy(&f31,p,4); p+=4; *r4300_cp1_fcr0(&dev->r4300.cp1)=f0; *r4300_cp1_fcr31(&dev->r4300.cp1)=f31; } KSW_PROBE(8);
    { unsigned int lb; int64_t hi,lo; memcpy(&lb,p,4); p+=4; memcpy(&hi,p,8); p+=8; memcpy(&lo,p,8); p+=8; memcpy(&pc_val,p,4); p+=4; if (version >= 4) { memcpy(&delay_slot,p,4); p+=4; memcpy(&skip_jump,p,4); p+=4; } *r4300_llbit(&dev->r4300)=lb; *r4300_mult_hi(&dev->r4300)=hi; *r4300_mult_lo(&dev->r4300)=lo; } KSW_PROBE(9);
    if (version >= 3) {
        memcpy(dev->mi.regs, p, MI_REGS_COUNT*4); p += MI_REGS_COUNT*4; KSW_PROBE(10);
        memcpy(dev->pi.regs, p, PI_REGS_COUNT*4); p += PI_REGS_COUNT*4; KSW_PROBE(11);
        memcpy(dev->sp.regs, p, SP_REGS_COUNT*4); p += SP_REGS_COUNT*4; KSW_PROBE(12);
        memcpy(dev->sp.regs2, p, SP_REGS2_COUNT*4); p += SP_REGS2_COUNT*4; KSW_PROBE(13);
        memcpy(dev->si.regs, p, SI_REGS_COUNT*4); p += SI_REGS_COUNT*4; KSW_PROBE(14);
        { dev->si.dma_dir = *p++; } KSW_PROBE(15);
        memcpy(dev->vi.regs, p, VI_REGS_COUNT*4); p += VI_REGS_COUNT*4; KSW_PROBE(16);
        { unsigned int vf,vd; uint32_t cps; memcpy(&vf,p,4); p+=4; memcpy(&vd,p,4); p+=4; memcpy(&cps,p,4); p+=4; dev->vi.field=vf; dev->vi.delay=vd; dev->vi.count_per_scanline=cps; } KSW_PROBE(17);
        memcpy(dev->ri.regs, p, RI_REGS_COUNT*4); p += RI_REGS_COUNT*4; KSW_PROBE(18);
        memcpy(dev->ai.regs, p, AI_REGS_COUNT*4); p += AI_REGS_COUNT*4; KSW_PROBE(19);
        memcpy(&dev->ai.fifo[0], p, sizeof(dev->ai.fifo[0])); p += sizeof(dev->ai.fifo[0]); KSW_PROBE(20);
        memcpy(&dev->ai.fifo[1], p, sizeof(dev->ai.fifo[1])); p += sizeof(dev->ai.fifo[1]); KSW_PROBE(21);
        { uint32_t lr,dc; memcpy(&lr,p,4); p+=4; memcpy(&dc,p,4); p+=4; dev->ai.last_read=lr; dev->ai.delayed_carry=dc; } KSW_PROBE(22);
        dev->ai.samples_format_changed = 1;
        memcpy(dev->dp.dpc_regs, p, DPC_REGS_COUNT*4); p += DPC_REGS_COUNT*4; KSW_PROBE(23);
        memcpy(dev->dp.dps_regs, p, DPS_REGS_COUNT*4); p += DPS_REGS_COUNT*4; KSW_PROBE(24);
        { dev->dp.do_on_unfreeze = *p++; } KSW_PROBE(25);
        { uint32_t lw; memcpy(&lw,p,4); p+=4; dev->cart.cart_rom.last_write=lw; } KSW_PROBE(26);
    } else {
        unsigned int vf,vd; memcpy(&vf,p,4); p+=4; memcpy(&vd,p,4); p+=4; dev->vi.field=vf; dev->vi.delay=vd; KSW_PROBE(27);
    }
    {
        const size_t tlb_bytes = 32u * sizeof(dev->r4300.cp0.tlb.entries[0]);
        if (memcmp(&dev->r4300.cp0.tlb.entries[0], p, tlb_bytes) != 0) {
            memset(dev->r4300.cp0.tlb.LUT_r, 0, 0x400000); memset(dev->r4300.cp0.tlb.LUT_w, 0, 0x400000); KSW_PROBE(30);
            for (i=0; i<32; i++) { memcpy(&dev->r4300.cp0.tlb.entries[i], p, sizeof(dev->r4300.cp0.tlb.entries[i])); p += sizeof(dev->r4300.cp0.tlb.entries[i]); KSW_PROBE(40+i); tlb_map(&dev->r4300.cp0.tlb, i); KSW_PROBE(80+i); }
            tlb_changed = 1;
        } else {
            p += tlb_bytes; KSW_PROBE(119);
        }
    }
    memcpy(queue, p, sizeof(queue)); p += sizeof(queue); KSW_PROBE(120); load_eventqueue_infos(&dev->r4300.cp0, queue); KSW_PROBE(121);
    if (memcmp(dev->sp.mem, p, SP_MEM_SIZE) != 0) {
        memcpy(dev->sp.mem, p, SP_MEM_SIZE);
        invalidate_cached_code_hacktarux(&dev->r4300, UINT32_C(0x84000000), SP_MEM_SIZE);
        invalidate_cached_code_hacktarux(&dev->r4300, UINT32_C(0xA4000000), SP_MEM_SIZE);
    }
    p += SP_MEM_SIZE; KSW_PROBE(122);
    memcpy(dev->pif.ram, p, PIF_RAM_SIZE); p += PIF_RAM_SIZE; KSW_PROBE(123);
    setup_channels_format(&dev->pif); KSW_PROBE(124);
    if (version >= 3) {
        for (i = 0; i < PIF_CHANNELS_COUNT; i++) { int8_t off = (int8_t)*p++; if (off >= 0 && off <= PIF_RAM_SIZE - 2 && (size_t)off + 2u + (size_t)(dev->pif.ram[off] & 0x3fu) + (size_t)(dev->pif.ram[off + 1] & 0x3fu) <= PIF_RAM_SIZE) setup_pif_channel(&dev->pif.channels[i], dev->pif.ram + off); else disable_pif_channel(&dev->pif.channels[i]); KSW_PROBE(130+i); }
        { int32_t uf; memcpy(&uf,p,4); p+=4; dev->cart.use_flashram=uf; } KSW_PROBE(140);
        memcpy(dev->cart.flashram.page_buf, p, 128); p += 128; KSW_PROBE(141);
        memcpy(dev->cart.flashram.silicon_id, p, 8); p += 8; KSW_PROBE(142);
        { uint32_t fs; memcpy(&fs,p,4); p+=4; dev->cart.flashram.status=fs; } KSW_PROBE(143);
        { uint16_t ep; memcpy(&ep,p,2); p+=2; dev->cart.flashram.erase_page=ep; } KSW_PROBE(144);
        { dev->cart.flashram.mode = *p++; } KSW_PROBE(145);
    }
    if (p + 2 <= buf + size) { softfloat_roundingMode = *p++; softfloat_exceptionFlags = *p++; } KSW_PROBE(150);
    if (version >= 4 && p + 4 <= buf + size) { uint32_t sfc; memcpy(&sfc,p,4); p+=4; dev->ai.samples_format_changed = (unsigned int)sfc; } KSW_PROBE(151);
    if (tlb_changed) {
        invalidate_cached_code_hacktarux(&dev->r4300, 0, 0);
    }
    { uint32_t *cp0 = r4300_cp0_regs(&dev->r4300.cp0); set_fpr_pointers(&dev->r4300.cp1, cp0[CP0_STATUS_REG]); update_x86_rounding_mode(&dev->r4300.cp1); dev->r4300.skip_jump = 0; savestates_load_set_pc(&dev->r4300, pc_val); dev->r4300.delay_slot = delay_slot; dev->r4300.skip_jump = skip_jump; } KSW_PROBE(152);
    /* Match savestates_load_m64p cleanup. Importing host RDRAM/CPU state
     * without invalidating cached interpreter blocks can execute stale local
     * code after startup sync; stale interrupt-unsafe bookkeeping can also
     * strand Smash Remix in its yellow thread-error screen. */
    dev->sp.rsp_task_locked = 0;
    dev->r4300.cp0.interrupt_unsafe_state = 0;
    *r4300_cp0_last_addr(&dev->r4300.cp0) = *r4300_pc(&dev->r4300);
    KSW_PROBE(153);
    KSW_PROBE(154);
    return 0;
}
#undef KSW_PROBE"""


def main():
    if len(sys.argv) != 2:
        print("usage: inject-ksw-probes.py <mupen64plus-libretro-nx-dir>", file=sys.stderr)
        sys.exit(1)
    main_c = pathlib.Path(sys.argv[1]) / "mupen64plus-core" / "src" / "main" / "main.c"
    text = main_c.read_text()
    if "kn_diag_ksw_section" in text:
        print("    inject-ksw-probes.py: already injected, skipping")
        return
    if text.count(ORIGINAL) != 1:
        print(
            f"    inject-ksw-probes.py: expected 1 match for kn_sync_write baseline, got {text.count(ORIGINAL)}",
            file=sys.stderr,
        )
        sys.exit(1)
    main_c.write_text(text.replace(ORIGINAL, INSTRUMENTED, 1))
    print("    inject-ksw-probes.py: injected kn_sync_write probes")


if __name__ == "__main__":
    main()

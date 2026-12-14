#!/usr/bin/env python3
"""Upgrade kn_sync_read/write to v4 (with upfront bounds checks) and
kn_sync_read_cpu/write_cpu (with PIF channel table save/restore and PC safety)
in main.c.

Fails fast (exit 1) if any of the 4 anchors fails to match exactly once.
"""
import sys

MAIN_C = sys.argv[1] if len(sys.argv) > 1 else "src/mupen64plus-libretro-nx/mupen64plus-core/src/main/main.c"

with open(MAIN_C, 'r') as f:
    lines = f.readlines()

KN_SYNC_READ_V4 = '''EMSCRIPTEN_KEEPALIVE uint32_t kn_sync_read(uint8_t *buf, uint32_t max_size) {
    struct device *dev = &g_dev; uint8_t *p = buf; uint32_t *header; int i; char queue[1024];
    if (!buf || max_size < RDRAM_MAX_SIZE + 32768) return 0;
    header = (uint32_t *)p; header[0] = 0x4B4E5334; header[1] = 4; header[2] = 0; header[3] = 0; p += 16;
    memcpy(p, dev->rdram.dram, RDRAM_MAX_SIZE); p += RDRAM_MAX_SIZE;
    for (i = 0; i < RDRAM_MAX_MODULES_COUNT; i++) { memcpy(p, dev->rdram.regs[i], RDRAM_REGS_COUNT*4); p += RDRAM_REGS_COUNT*4; }
    memcpy(p, r4300_regs(&dev->r4300), 32*8); p += 32*8;
    memcpy(p, r4300_cp0_regs(&dev->r4300.cp0), CP0_REGS_COUNT*4); p += CP0_REGS_COUNT*4;
    { unsigned int ni = *r4300_cp0_next_interrupt(&dev->r4300.cp0); uint32_t cnt = dev->r4300.cp0.regs[CP0_COUNT_REG]; memcpy(p,&ni,4); p+=4; memcpy(p,&cnt,4); p+=4; }
    memcpy(p, r4300_cp1_regs(&dev->r4300.cp1), 32*sizeof(cp1_reg)); p += 32*sizeof(cp1_reg);
    { uint32_t f0=*r4300_cp1_fcr0(&dev->r4300.cp1), f31=*r4300_cp1_fcr31(&dev->r4300.cp1); memcpy(p,&f0,4); p+=4; memcpy(p,&f31,4); p+=4; }
    { unsigned int lb=*r4300_llbit(&dev->r4300); int64_t hi=*r4300_mult_hi(&dev->r4300), lo=*r4300_mult_lo(&dev->r4300); uint32_t pc=*r4300_pc(&dev->r4300), delay_slot=dev->r4300.delay_slot, skip_jump=dev->r4300.skip_jump; memcpy(p,&lb,4); p+=4; memcpy(p,&hi,8); p+=8; memcpy(p,&lo,8); p+=8; memcpy(p,&pc,4); p+=4; memcpy(p,&delay_slot,4); p+=4; memcpy(p,&skip_jump,4); p+=4; }
    memcpy(p, dev->mi.regs, MI_REGS_COUNT*4); p += MI_REGS_COUNT*4;
    memcpy(p, dev->pi.regs, PI_REGS_COUNT*4); p += PI_REGS_COUNT*4;
    memcpy(p, dev->sp.regs, SP_REGS_COUNT*4); p += SP_REGS_COUNT*4;
    memcpy(p, dev->sp.regs2, SP_REGS2_COUNT*4); p += SP_REGS2_COUNT*4;
    memcpy(p, dev->si.regs, SI_REGS_COUNT*4); p += SI_REGS_COUNT*4;
    { uint8_t sd = dev->si.dma_dir; *p++ = sd; }
    memcpy(p, dev->vi.regs, VI_REGS_COUNT*4); p += VI_REGS_COUNT*4;
    { unsigned int vf=dev->vi.field, vd=dev->vi.delay; uint32_t cps=dev->vi.count_per_scanline; memcpy(p,&vf,4); p+=4; memcpy(p,&vd,4); p+=4; memcpy(p,&cps,4); p+=4; }
    memcpy(p, dev->ri.regs, RI_REGS_COUNT*4); p += RI_REGS_COUNT*4;
    memcpy(p, dev->ai.regs, AI_REGS_COUNT*4); p += AI_REGS_COUNT*4;
    memcpy(p, &dev->ai.fifo[0], sizeof(dev->ai.fifo[0])); p += sizeof(dev->ai.fifo[0]);
    memcpy(p, &dev->ai.fifo[1], sizeof(dev->ai.fifo[1])); p += sizeof(dev->ai.fifo[1]);
    { uint32_t lr=dev->ai.last_read, dc=dev->ai.delayed_carry; memcpy(p,&lr,4); p+=4; memcpy(p,&dc,4); p+=4; }
    memcpy(p, dev->dp.dpc_regs, DPC_REGS_COUNT*4); p += DPC_REGS_COUNT*4;
    memcpy(p, dev->dp.dps_regs, DPS_REGS_COUNT*4); p += DPS_REGS_COUNT*4;
    { uint8_t dof = dev->dp.do_on_unfreeze; *p++ = dof; }
    { uint32_t lw = dev->cart.cart_rom.last_write; memcpy(p,&lw,4); p+=4; }
    for (i=0; i<32; i++) { memcpy(p, &dev->r4300.cp0.tlb.entries[i], sizeof(dev->r4300.cp0.tlb.entries[i])); p += sizeof(dev->r4300.cp0.tlb.entries[i]); }
    save_eventqueue_infos(&dev->r4300.cp0, queue); memcpy(p, queue, sizeof(queue)); p += sizeof(queue);
    memcpy(p, dev->sp.mem, SP_MEM_SIZE); p += SP_MEM_SIZE;
    memcpy(p, dev->pif.ram, PIF_RAM_SIZE); p += PIF_RAM_SIZE;
    for (i = 0; i < PIF_CHANNELS_COUNT; i++) { int8_t off = dev->pif.channels[i].tx ? (int8_t)(dev->pif.channels[i].tx - dev->pif.ram) : -1; *p++ = (uint8_t)off; }
    { int32_t uf = dev->cart.use_flashram; memcpy(p,&uf,4); p+=4; }
    memcpy(p, dev->cart.flashram.page_buf, 128); p += 128;
    memcpy(p, dev->cart.flashram.silicon_id, 8); p += 8;
    { uint32_t fs = dev->cart.flashram.status; memcpy(p,&fs,4); p+=4; }
    { uint16_t ep = dev->cart.flashram.erase_page; memcpy(p,&ep,2); p+=2; }
    { uint8_t fm = dev->cart.flashram.mode; *p++ = fm; }
    { uint8_t sf_rm = (uint8_t)softfloat_roundingMode; uint8_t sf_ef = (uint8_t)softfloat_exceptionFlags; *p++ = sf_rm; *p++ = sf_ef; }
    /* ai.samples_format_changed, after the SoftFloat bytes so a reader
     * without it stops before it. kn_sync_write used to set it to 1 on every
     * load, so a page that loaded the host's state differed from the host's
     * (hidden-state word 13) until the next audio DMA. */
    { uint32_t sfc = (uint32_t)dev->ai.samples_format_changed; memcpy(p,&sfc,4); p+=4; }
    header[2] = (uint32_t)(p - buf); return (uint32_t)(p - buf);
}
'''

KN_SYNC_WRITE_V4 = '''EMSCRIPTEN_KEEPALIVE int kn_sync_write(const uint8_t *buf, uint32_t size) {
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
}
'''

KN_SYNC_READ_CPU = '''EMSCRIPTEN_KEEPALIVE uint32_t kn_sync_read_cpu(uint8_t *buf, uint32_t max_size) {
    struct device *dev = &g_dev; uint8_t *p = buf; int i; char queue[1024];
    size_t base_size = (32u * 8u) + ((size_t)CP0_REGS_COUNT * 4u) + 8u + (32u * sizeof(cp1_reg)) + 8u + 24u + 8u
        + (32u * sizeof(dev->r4300.cp0.tlb.entries[0])) + sizeof(queue) + (size_t)SP_MEM_SIZE + (size_t)PIF_RAM_SIZE;
    size_t rcp_size = sizeof(dev->ai.regs) + sizeof(dev->ai.fifo) + 12u + sizeof(dev->mi.regs) + sizeof(dev->si.regs) + 1u + 4u
        + sizeof(dev->pi.regs) + sizeof(dev->sp.regs) + sizeof(dev->sp.regs2) + 4u
        + sizeof(dev->dp.dpc_regs) + sizeof(dev->dp.dps_regs) + 1u;
    size_t ext_size = sizeof(dev->dp.fb.dirty_page) + sizeof(dev->dp.fb.infos) + 4u
        + sizeof(dev->vi.regs) + 4u + 4u + 4u
        + ((size_t)RDRAM_MAX_MODULES_COUNT * (size_t)RDRAM_REGS_COUNT * 4u)
        + sizeof(dev->ri.regs) + 4u + 4u + 128u + 8u + 4u + 2u + 1u;
    size_t needed_size = base_size + 2u + rcp_size + (size_t)PIF_CHANNELS_COUNT + ext_size;
    if (!buf || (size_t)max_size < needed_size) return 0;
    memcpy(p, r4300_regs(&dev->r4300), 32*8); p += 32*8;
    memcpy(p, r4300_cp0_regs(&dev->r4300.cp0), CP0_REGS_COUNT*4); p += CP0_REGS_COUNT*4;
    { unsigned int ni = *r4300_cp0_next_interrupt(&dev->r4300.cp0); uint32_t cnt = dev->r4300.cp0.regs[CP0_COUNT_REG]; memcpy(p,&ni,4); p+=4; memcpy(p,&cnt,4); p+=4; }
    memcpy(p, r4300_cp1_regs(&dev->r4300.cp1), 32*sizeof(cp1_reg)); p += 32*sizeof(cp1_reg);
    { uint32_t f0=*r4300_cp1_fcr0(&dev->r4300.cp1), f31=*r4300_cp1_fcr31(&dev->r4300.cp1); memcpy(p,&f0,4); p+=4; memcpy(p,&f31,4); p+=4; }
    { unsigned int lb=*r4300_llbit(&dev->r4300); int64_t hi=*r4300_mult_hi(&dev->r4300), lo=*r4300_mult_lo(&dev->r4300); uint32_t pc=*r4300_pc(&dev->r4300); memcpy(p,&lb,4); p+=4; memcpy(p,&hi,8); p+=8; memcpy(p,&lo,8); p+=8; memcpy(p,&pc,4); p+=4; }
    { unsigned int vf=dev->vi.field, vd=dev->vi.delay; memcpy(p,&vf,4); p+=4; memcpy(p,&vd,4); p+=4; }
    for (i=0; i<32; i++) { memcpy(p, &dev->r4300.cp0.tlb.entries[i], sizeof(dev->r4300.cp0.tlb.entries[i])); p += sizeof(dev->r4300.cp0.tlb.entries[i]); }
    save_eventqueue_infos(&dev->r4300.cp0, queue); memcpy(p, queue, sizeof(queue)); p += sizeof(queue);
    memcpy(p, dev->sp.mem, SP_MEM_SIZE); p += SP_MEM_SIZE;
    memcpy(p, dev->pif.ram, PIF_RAM_SIZE); p += PIF_RAM_SIZE;
    { uint8_t sf_rm = (uint8_t)softfloat_roundingMode; uint8_t sf_ef = (uint8_t)softfloat_exceptionFlags; *p++ = sf_rm; *p++ = sf_ef; }
    /* RCP peripheral state */
    memcpy(p, dev->ai.regs, sizeof(dev->ai.regs)); p += sizeof(dev->ai.regs);
    memcpy(p, dev->ai.fifo, sizeof(dev->ai.fifo)); p += sizeof(dev->ai.fifo);
    { uint32_t ai_sfc = dev->ai.samples_format_changed; uint32_t ai_lr = dev->ai.last_read; uint32_t ai_dc = dev->ai.delayed_carry; memcpy(p,&ai_sfc,4); p+=4; memcpy(p,&ai_lr,4); p+=4; memcpy(p,&ai_dc,4); p+=4; }
    memcpy(p, dev->mi.regs, sizeof(dev->mi.regs)); p += sizeof(dev->mi.regs);
    memcpy(p, dev->si.regs, sizeof(dev->si.regs)); p += sizeof(dev->si.regs);
    { uint8_t si_dir = dev->si.dma_dir; uint32_t si_dur = dev->si.dma_duration; *p++ = si_dir; memcpy(p,&si_dur,4); p+=4; }
    memcpy(p, dev->pi.regs, sizeof(dev->pi.regs)); p += sizeof(dev->pi.regs);
    memcpy(p, dev->sp.regs, sizeof(dev->sp.regs)); p += sizeof(dev->sp.regs);
    memcpy(p, dev->sp.regs2, sizeof(dev->sp.regs2)); p += sizeof(dev->sp.regs2);
    { uint32_t sp_lock = dev->sp.rsp_task_locked; memcpy(p,&sp_lock,4); p+=4; }
    memcpy(p, dev->dp.dpc_regs, sizeof(dev->dp.dpc_regs)); p += sizeof(dev->dp.dpc_regs);
    memcpy(p, dev->dp.dps_regs, sizeof(dev->dp.dps_regs)); p += sizeof(dev->dp.dps_regs);
    { uint8_t dp_unf = dev->dp.do_on_unfreeze; *p++ = dp_unf; }
    /* PIF channel table (tx offset into pif.ram per channel, -1 = off),
     * required for 4P rollback determinism so ports 3-4 are not dropped
     * when restoring a split-RDRAM snapshot. */
    for (i = 0; i < PIF_CHANNELS_COUNT; ++i) {
        *p++ = (uint8_t)((dev->pif.channels[i].tx == NULL) ? (int8_t)-1 : (int8_t)(dev->pif.channels[i].tx - dev->pif.ram));
    }
    /* Extended state (H2): dp.fb, vi.regs, delay_slot, skip_jump, rdram.regs,
     * ri.regs, cart_rom.last_write, flashram. */
    memcpy(p, dev->dp.fb.dirty_page, sizeof(dev->dp.fb.dirty_page)); p += sizeof(dev->dp.fb.dirty_page);
    memcpy(p, dev->dp.fb.infos, sizeof(dev->dp.fb.infos)); p += sizeof(dev->dp.fb.infos);
    { uint32_t fb_once = (uint32_t)dev->dp.fb.once; memcpy(p, &fb_once, 4); p += 4; }
    memcpy(p, dev->vi.regs, sizeof(dev->vi.regs)); p += sizeof(dev->vi.regs);
    { uint32_t cps = dev->vi.count_per_scanline; memcpy(p, &cps, 4); p += 4; }
    { uint32_t ds = dev->r4300.delay_slot, sj = dev->r4300.skip_jump; memcpy(p, &ds, 4); p += 4; memcpy(p, &sj, 4); p += 4; }
    for (i = 0; i < RDRAM_MAX_MODULES_COUNT; i++) { memcpy(p, dev->rdram.regs[i], RDRAM_REGS_COUNT*4); p += RDRAM_REGS_COUNT*4; }
    memcpy(p, dev->ri.regs, sizeof(dev->ri.regs)); p += sizeof(dev->ri.regs);
    { uint32_t lw = dev->cart.cart_rom.last_write; memcpy(p, &lw, 4); p += 4; }
    { int32_t uf = dev->cart.use_flashram; memcpy(p, &uf, 4); p += 4; }
    memcpy(p, dev->cart.flashram.page_buf, 128); p += 128;
    memcpy(p, dev->cart.flashram.silicon_id, 8); p += 8;
    { uint32_t fs = dev->cart.flashram.status; memcpy(p, &fs, 4); p += 4; }
    { uint16_t ep = dev->cart.flashram.erase_page; memcpy(p, &ep, 2); p += 2; }
    { uint8_t fm = dev->cart.flashram.mode; *p++ = fm; }
    return (uint32_t)(p - buf);
}
'''

KN_SYNC_WRITE_CPU = '''EMSCRIPTEN_KEEPALIVE int kn_sync_write_cpu(const uint8_t *buf, uint32_t size) {
    struct device *dev = &g_dev; const uint8_t *p = buf; int i; char queue[1024]; uint32_t pc_val, delay_slot = 0, skip_jump = 0;
    size_t tlb_offset = (32u * 8u) + ((size_t)CP0_REGS_COUNT * 4u) + 8u + (32u * sizeof(cp1_reg)) + 8u + 24u + 8u;
    size_t queue_offset = tlb_offset + (32u * sizeof(dev->r4300.cp0.tlb.entries[0]));
    size_t min_size = queue_offset + sizeof(queue) + (size_t)SP_MEM_SIZE + (size_t)PIF_RAM_SIZE;
    size_t rcp_size = sizeof(dev->ai.regs) + sizeof(dev->ai.fifo) + 12u + sizeof(dev->mi.regs) + sizeof(dev->si.regs) + 1u + 4u + sizeof(dev->pi.regs) + sizeof(dev->sp.regs) + sizeof(dev->sp.regs2) + 4u + sizeof(dev->dp.dpc_regs) + sizeof(dev->dp.dps_regs) + 1u;
    size_t ext_size = sizeof(dev->dp.fb.dirty_page) + sizeof(dev->dp.fb.infos) + 4u
        + sizeof(dev->vi.regs) + 4u + 4u + 4u
        + ((size_t)RDRAM_MAX_MODULES_COUNT * (size_t)RDRAM_REGS_COUNT * 4u)
        + sizeof(dev->ri.regs) + 4u + 4u + 128u + 8u + 4u + 2u + 1u;
    if (!buf || (size_t)size < min_size) return -1;
    /* Pre-validate TLB entries and event queue before mutating live state. */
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
    memcpy(r4300_regs(&dev->r4300), p, 32*8); p += 32*8;
    memcpy(r4300_cp0_regs(&dev->r4300.cp0), p, CP0_REGS_COUNT*4); p += CP0_REGS_COUNT*4;
    { unsigned int ni; uint32_t cnt; memcpy(&ni,p,4); p+=4; memcpy(&cnt,p,4); p+=4; *r4300_cp0_next_interrupt(&dev->r4300.cp0)=ni; dev->r4300.cp0.regs[CP0_COUNT_REG]=cnt; }
    memcpy(r4300_cp1_regs(&dev->r4300.cp1), p, 32*sizeof(cp1_reg)); p += 32*sizeof(cp1_reg);
    { uint32_t f0,f31; memcpy(&f0,p,4); p+=4; memcpy(&f31,p,4); p+=4; *r4300_cp1_fcr0(&dev->r4300.cp1)=f0; *r4300_cp1_fcr31(&dev->r4300.cp1)=f31; }
    { unsigned int lb; int64_t hi,lo; memcpy(&lb,p,4); p+=4; memcpy(&hi,p,8); p+=8; memcpy(&lo,p,8); p+=8; memcpy(&pc_val,p,4); p+=4; *r4300_llbit(&dev->r4300)=lb; *r4300_mult_hi(&dev->r4300)=hi; *r4300_mult_lo(&dev->r4300)=lo; }
    { unsigned int vf,vd; memcpy(&vf,p,4); p+=4; memcpy(&vd,p,4); p+=4; dev->vi.field=vf; dev->vi.delay=vd; }
    {
        const size_t tlb_bytes = 32u * sizeof(dev->r4300.cp0.tlb.entries[0]);
        if (memcmp(&dev->r4300.cp0.tlb.entries[0], p, tlb_bytes) != 0) {
            memset(dev->r4300.cp0.tlb.LUT_r, 0, 0x400000); memset(dev->r4300.cp0.tlb.LUT_w, 0, 0x400000);
            for (i=0; i<32; i++) { memcpy(&dev->r4300.cp0.tlb.entries[i], p, sizeof(dev->r4300.cp0.tlb.entries[i])); p += sizeof(dev->r4300.cp0.tlb.entries[i]); tlb_map(&dev->r4300.cp0.tlb, i); }
        } else {
            p += tlb_bytes;
        }
    }
    memcpy(queue, p, sizeof(queue)); p += sizeof(queue); load_eventqueue_infos(&dev->r4300.cp0, queue);
    memcpy(dev->sp.mem, p, SP_MEM_SIZE); p += SP_MEM_SIZE;
    memcpy(dev->pif.ram, p, PIF_RAM_SIZE); p += PIF_RAM_SIZE;
    if (p + 2 <= buf + size) { softfloat_roundingMode = *p++; softfloat_exceptionFlags = *p++; }
    /* RCP peripheral state */
    if (p + rcp_size <= buf + size) {
        memcpy(dev->ai.regs, p, sizeof(dev->ai.regs)); p += sizeof(dev->ai.regs);
        memcpy(dev->ai.fifo, p, sizeof(dev->ai.fifo)); p += sizeof(dev->ai.fifo);
        { uint32_t ai_sfc, ai_lr, ai_dc; memcpy(&ai_sfc,p,4); p+=4; memcpy(&ai_lr,p,4); p+=4; memcpy(&ai_dc,p,4); p+=4; dev->ai.samples_format_changed = ai_sfc; dev->ai.last_read = ai_lr; dev->ai.delayed_carry = ai_dc; }
        memcpy(dev->mi.regs, p, sizeof(dev->mi.regs)); p += sizeof(dev->mi.regs);
        memcpy(dev->si.regs, p, sizeof(dev->si.regs)); p += sizeof(dev->si.regs);
        { uint32_t si_dur; dev->si.dma_dir = *p++; memcpy(&si_dur,p,4); p+=4; dev->si.dma_duration = si_dur; }
        memcpy(dev->pi.regs, p, sizeof(dev->pi.regs)); p += sizeof(dev->pi.regs);
        memcpy(dev->sp.regs, p, sizeof(dev->sp.regs)); p += sizeof(dev->sp.regs);
        memcpy(dev->sp.regs2, p, sizeof(dev->sp.regs2)); p += sizeof(dev->sp.regs2);
        { uint32_t sp_lock; memcpy(&sp_lock,p,4); p+=4; dev->sp.rsp_task_locked = sp_lock; }
        memcpy(dev->dp.dpc_regs, p, sizeof(dev->dp.dpc_regs)); p += sizeof(dev->dp.dpc_regs);
        memcpy(dev->dp.dps_regs, p, sizeof(dev->dp.dps_regs)); p += sizeof(dev->dp.dps_regs);
        { dev->dp.do_on_unfreeze = *p++; }
    }
    setup_channels_format(&dev->pif);
    /* Restore saved PIF channel table (written by kn_sync_read_cpu after
     * do_on_unfreeze) instead of the one re-parsed from PIF RAM. */
    if (p + PIF_CHANNELS_COUNT <= buf + size) {
        for (i = 0; i < PIF_CHANNELS_COUNT; ++i) {
            int8_t off = (int8_t)*p++;
            if (off >= 0 && off <= PIF_RAM_SIZE - 2 && (size_t)off + 2u + (size_t)(dev->pif.ram[off] & 0x3fu) + (size_t)(dev->pif.ram[off + 1] & 0x3fu) <= PIF_RAM_SIZE) setup_pif_channel(&dev->pif.channels[i], dev->pif.ram + off);
            else disable_pif_channel(&dev->pif.channels[i]);
        }
    }
    /* Extended state (H2) */
    if (p + ext_size <= buf + size) {
        memcpy(dev->dp.fb.dirty_page, p, sizeof(dev->dp.fb.dirty_page)); p += sizeof(dev->dp.fb.dirty_page);
        memcpy(dev->dp.fb.infos, p, sizeof(dev->dp.fb.infos)); p += sizeof(dev->dp.fb.infos);
        { uint32_t fb_once; memcpy(&fb_once, p, 4); p += 4; dev->dp.fb.once = (unsigned int)fb_once; }
        memcpy(dev->vi.regs, p, sizeof(dev->vi.regs)); p += sizeof(dev->vi.regs);
        { uint32_t cps; memcpy(&cps, p, 4); p += 4; dev->vi.count_per_scanline = cps; }
        { memcpy(&delay_slot, p, 4); p += 4; memcpy(&skip_jump, p, 4); p += 4; }
        for (i = 0; i < RDRAM_MAX_MODULES_COUNT; i++) { memcpy(dev->rdram.regs[i], p, RDRAM_REGS_COUNT*4); p += RDRAM_REGS_COUNT*4; }
        memcpy(dev->ri.regs, p, sizeof(dev->ri.regs)); p += sizeof(dev->ri.regs);
        { uint32_t lw; memcpy(&lw, p, 4); p += 4; dev->cart.cart_rom.last_write = lw; }
        { int32_t uf; memcpy(&uf, p, 4); p += 4; dev->cart.use_flashram = uf; }
        memcpy(dev->cart.flashram.page_buf, p, 128); p += 128;
        memcpy(dev->cart.flashram.silicon_id, p, 8); p += 8;
        { uint32_t fs; memcpy(&fs, p, 4); p += 4; dev->cart.flashram.status = fs; }
        { uint16_t ep; memcpy(&ep, p, 2); p += 2; dev->cart.flashram.erase_page = ep; }
        { dev->cart.flashram.mode = *p++; }
    }
    {
        uint32_t *cp0 = r4300_cp0_regs(&dev->r4300.cp0);
        set_fpr_pointers(&dev->r4300.cp1, cp0[CP0_STATUS_REG]);
        update_x86_rounding_mode(&dev->r4300.cp1);
        dev->r4300.skip_jump = 0;
        savestates_load_set_pc(&dev->r4300, pc_val);
        if ((uintptr_t)dev->r4300.pc >= 0x80000000u) {
            dev->r4300.interp_PC.addr = pc_val;
            dev->r4300.interp_PC.ops = dev->r4300.cached_interp.not_compiled;
            dev->r4300.pc = &dev->r4300.interp_PC;
        }
        dev->r4300.delay_slot = delay_slot;
        dev->r4300.skip_jump = skip_jump;
        dev->r4300.cp0.interrupt_unsafe_state = 0;
        *r4300_cp0_last_addr(&dev->r4300.cp0) = *r4300_pc(&dev->r4300);
    }
    return 0;
}
EMSCRIPTEN_KEEPALIVE void kn_post_rdram_restore(void) {
    struct device *dev = &g_dev;
    uint32_t pc_val = *r4300_pc(&dev->r4300);
    uint32_t saved_skip = dev->r4300.skip_jump;
    extern void invalidate_cached_code_hacktarux(struct r4300_core* r4300, uint32_t address, size_t size);
    invalidate_cached_code_hacktarux(&dev->r4300, 0, 0);
    dev->r4300.skip_jump = 0;
    savestates_load_set_pc(&dev->r4300, pc_val);
    if ((uintptr_t)dev->r4300.pc >= 0x80000000u) {
        dev->r4300.interp_PC.addr = pc_val;
        dev->r4300.interp_PC.ops = dev->r4300.cached_interp.not_compiled;
        dev->r4300.pc = &dev->r4300.interp_PC;
    }
    dev->r4300.skip_jump = saved_skip;
    *r4300_cp0_last_addr(&dev->r4300.cp0) = *r4300_pc(&dev->r4300);
}
'''

REPLACEMENTS = [
    ('EMSCRIPTEN_KEEPALIVE uint32_t kn_sync_read(uint8_t *buf, uint32_t max_size) {', KN_SYNC_READ_V4, 'kn_sync_read'),
    ('EMSCRIPTEN_KEEPALIVE int kn_sync_write(const uint8_t *buf, uint32_t size) {', KN_SYNC_WRITE_V4, 'kn_sync_write'),
    ('EMSCRIPTEN_KEEPALIVE uint32_t kn_sync_read_cpu(uint8_t *buf, uint32_t max_size) {', KN_SYNC_READ_CPU, 'kn_sync_read_cpu'),
    ('EMSCRIPTEN_KEEPALIVE int kn_sync_write_cpu(const uint8_t *buf, uint32_t size) {', KN_SYNC_WRITE_CPU, 'kn_sync_write_cpu'),
]

counts = {name: 0 for _, _, name in REPLACEMENTS}
new_lines = []
for line in lines:
    stripped = line.strip()
    replaced = False
    for prefix, body, name in REPLACEMENTS:
        if stripped.startswith(prefix):
            new_lines.append(body)
            counts[name] += 1
            replaced = True
            break
    if not replaced:
        new_lines.append(line)

for name, count in counts.items():
    if count != 1:
        print(f"FATAL: patch-sync-v3.py expected 1 match for {name} in {MAIN_C}, got {count}", file=sys.stderr)
        sys.exit(1)

with open(MAIN_C, 'w') as f:
    f.writelines(new_lines)

print(f"Replaced kn_sync_read/write (v4) and kn_sync_read_cpu/write_cpu in {MAIN_C}")

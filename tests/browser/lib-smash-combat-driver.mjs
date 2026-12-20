/**
 * Deterministic Active-Combat Trace & Closed-Loop Menu Driver for v2 Cross-Engine Gate.
 *
 * Uses verified RetroArch/libretro N64 joypad bitmasks matching `kn_write_controller`
 * (`build/patches/mupen64plus-headless-tick.patch`, `web/ui/virtual-gamepad/vgp-buttons.ts`):
 *   A=0x0001, B=0x0002, START=0x0008, D-Pad U/D/L/R=0x0010..0x0080, L=0x0400, R=0x0800, Z=0x1000.
 * Analog L-stick (lx, ly) and C-buttons (cx, cy) are signed bytes in [-83, 83].
 *
 * Drives both SSB64 US (`anyFighter=false`) and Smash Remix 2.0.x (`anyFighter=true`) from
 * power-on into verified active VS combat (`scene_curr === 0x16 && battleStatus === 1`) and
 * through post-match results screens back into subsequent matches for full 18,000-frame runs.
 */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from './lib-gate-common.mjs';

export const TRACE_PLAYERS = 3;
export const TRACE_BYTES_PER_FRAME = 6; // u16 buttons LE + i8 lx + i8 ly + i8 cx + i8 cy

export const BTN_A = 1 << 0;
export const BTN_B = 1 << 1;
export const BTN_START = 1 << 3;
export const BTN_UP = 1 << 4;
export const BTN_DOWN = 1 << 5;
export const BTN_LEFT = 1 << 6;
export const BTN_RIGHT = 1 << 7;
export const BTN_L = 1 << 10;
export const BTN_R = 1 << 11;
export const BTN_Z = 1 << 12;

export const SSB64_US_SHA256 = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
export const SMASH_REMIX_200_SHA256 = '73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130';
export const SMASH_REMIX_201_SHA256 = '7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403';

export const SCENE = {
  TITLE: 1,
  MODE_SELECT: 7,
  VS_MODE: 9,
  PLAYERS_VS: 16,
  MAPS: 21,
  VS_BATTLE: 22,
  UNKNOWN_MARIO: 23,
  VS_RESULTS: 24,
  VS_RESULTS_ALT: 25,
  STARTUP: 27,
  OPENING_FIRST: 28,
  OPENING_LAST: 46,
  AUTO_DEMO: 61,
};

// Verified N64 RDRAM offsets (SSB64 US, Smash Remix 2.0.0 & 2.0.1).
export const ADDR = {
  SCENE_CURR: 0x0a4ad0,
  BATTLE_STATE_HEADER: 0x0a4d08,
  BATTLE_STATUS: 0x0a4d19,
  STOCKS_BASE: 0x0a4d33,
  PLAYER_STRIDE: 0x74,
  SUDDEN_DEATH_HEADER: 0x0a4ef8,
  BATTLE_STATE_PTR: 0x0a50e8,
  RNG_SEED: 0x03b940,
  MODE_SELECT_OPTION: 0x132c88,
  VSMODE_CURSOR: 0x134948,
  MAPS_CURSOR_SLOT: 0x134bd8,
  CSS_SLOTS: 0x13ba88,
};

const CSS_SLOT_SIZE = 0xbc;
const SLOT_PUCK = 0x04;
const SLOT_FKIND = 0x48;
const SLOT_CURSOR_STATUS = 0x54;
const SLOT_HELD_PLAYER = 0x80;
const SLOT_IS_FIGHTER_SELECTED = 0x88;
const GOBJ_OBJ = 0x74;
const SOBJ_PARENT = 0x04;
const SOBJ_POS_X = 0x58;
const SOBJ_POS_Y = 0x5c;

const MODE_SELECT_VS = 1;
const VSMODE_START = 0;
const CURSOR_GRAB = 1;
const FKIND_MARIO = 0;
const FKIND_DONKEY = 2;
const MAPS_TARGET_SLOT = 6; // Dream Land

const PORTRAIT_TARGETS = [
  { fkind: FKIND_MARIO, x: 25 + 45 * 1 + 22 - 13, y: 57 - 12 },
  { fkind: FKIND_DONKEY, x: 25 + 45 * 2 + 22 - 13, y: 57 - 12 },
];

const AIM_TOLERANCE = 8;
const STICK_MAX = 83;
const STICK_MIN = 20;
const PX_PER_FRAME_PER_STICK = 1 / 20;
const PULSE_MAX_FRAMES = 40;
const SETTLE_FRAMES = 16;
const TAP_HOLD = 3;
const TAP_RELEASE = 16;
const SCENE_READY_BUDGET = 300;
const RDRAM_SIZE = 0x800000;

const ZERO = Object.freeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
const F32_BUF = new DataView(new ArrayBuffer(4));

function wordToF32(word) {
  F32_BUF.setUint32(0, word >>> 0);
  return F32_BUF.getFloat32(0);
}

function isRdramPtr(p) {
  return p >= 0x80000000 && p < 0x80800000 && (p & 3) === 0;
}

/** Mupen64Plus stores 32-bit N64 RDRAM words in host little-endian order: byte A lives at A ^ 3. */
export function readRdramU8(heapU8, rdramPtr, n64Addr) {
  const off = n64Addr & 0x00ffffff;
  const hostOff = off ^ 3;
  if (rdramPtr <= 0 || hostOff >= RDRAM_SIZE) return 0;
  return heapU8[rdramPtr + hostOff];
}

export function readRdramU32(heapU32, rdramPtr, n64Addr) {
  const off = n64Addr & 0x00ffffff;
  if (rdramPtr <= 0 || (off & 3) !== 0 || off + 4 > RDRAM_SIZE) return null;
  return heapU32[(rdramPtr + off) >>> 2] >>> 0;
}

export function isValidBattleStatePtr(battleStatePtr) {
  const ptr = battleStatePtr >>> 0;
  return ptr === (0x80000000 | ADDR.BATTLE_STATE_HEADER) >>> 0 || ptr === (0x80000000 | ADDR.SUDDEN_DEATH_HEADER) >>> 0;
}

export function identifyRomKind(romSha256) {
  if (romSha256 === SSB64_US_SHA256) return 'ssb64-us';
  if (romSha256 === SMASH_REMIX_201_SHA256) return 'smash-remix-2.0.1';
  if (romSha256 === SMASH_REMIX_200_SHA256) return 'smash-remix-2.0.0';
  return 'other';
}

export function readMatchTelemetry(heapU8, heapU32, rdramPtr) {
  const sceneCurr = readRdramU8(heapU8, rdramPtr, ADDR.SCENE_CURR);
  const battleStatus = readRdramU8(heapU8, rdramPtr, ADDR.BATTLE_STATUS);
  const battleStatePtr = readRdramU32(heapU32, rdramPtr, ADDR.BATTLE_STATE_PTR) ?? 0;
  const rngSeed = readRdramU32(heapU32, rdramPtr, ADDR.RNG_SEED) ?? 0;
  const stocks = [
    readRdramU8(heapU8, rdramPtr, ADDR.STOCKS_BASE),
    readRdramU8(heapU8, rdramPtr, ADDR.STOCKS_BASE + 1 * ADDR.PLAYER_STRIDE),
    readRdramU8(heapU8, rdramPtr, ADDR.STOCKS_BASE + 2 * ADDR.PLAYER_STRIDE),
    readRdramU8(heapU8, rdramPtr, ADDR.STOCKS_BASE + 3 * ADDR.PLAYER_STRIDE),
  ];
  const inActiveBattle = sceneCurr === SCENE.VS_BATTLE && battleStatus === 1 && isValidBattleStatePtr(battleStatePtr);
  return { sceneCurr, battleStatus, battleStatePtr, rngSeed, stocks, inActiveBattle };
}

function tap(buttons) {
  return { input: { ...ZERO, buttons }, hold: TAP_HOLD, release: TAP_RELEASE };
}

function idle(frames) {
  return { input: ZERO, hold: 0, release: frames };
}

function stickPulse(dx, dy) {
  const far = Math.max(Math.abs(dx), Math.abs(dy));
  const frames = Math.min(PULSE_MAX_FRAMES, Math.max(1, Math.ceil(far / (PX_PER_FRAME_PER_STICK * STICK_MAX))));
  const axis = (err) => {
    if (Math.abs(err) <= AIM_TOLERANCE / 2) return 0;
    const mag = Math.min(STICK_MAX, Math.round(Math.abs(err) / (PX_PER_FRAME_PER_STICK * frames)));
    if (mag < STICK_MIN) return 0;
    return err < 0 ? -mag : mag;
  };
  return { input: { ...ZERO, lx: axis(dx), ly: axis(dy) }, hold: frames, release: 0 };
}

function makeActor(decide) {
  let start = -1;
  let hold = 0;
  let busyUntil = -1;
  let current = ZERO;
  return (frame) => {
    if (frame >= busyUntil) {
      const action = decide(frame);
      start = frame;
      hold = action.hold;
      busyUntil = frame + Math.max(1, action.hold + action.release);
      current = action.input;
    }
    return frame >= start && frame < start + hold ? current : ZERO;
  };
}

function createMenuDriver({ readU32, anyFighter, currentFrame }) {
  let failed = null;
  let lastScene = -1;
  let sceneSince = 0;
  let frameNow = 0;
  let resultsToggle = 0;

  const r32 = (addr) => {
    const v = readU32(addr);
    return v === null || v === undefined ? null : v >>> 0;
  };
  const s32 = (addr) => {
    const v = r32(addr);
    return v === null ? null : v | 0;
  };
  const fail = (why) => {
    if (!failed) failed = why;
    return idle(60);
  };
  const notReady = (why) => (frameNow - sceneSince > SCENE_READY_BUDGET ? fail(why) : idle(4));

  const observeScene = (frame) => {
    frameNow = Math.max(frameNow, frame);
    const w = r32(ADDR.SCENE_CURR);
    const sc = w === null ? -1 : w >>> 24;
    if (sc !== lastScene) {
      lastScene = sc;
      sceneSince = frameNow;
    }
    return sc;
  };

  const readSlot = (i) => {
    const base = ADDR.CSS_SLOTS + i * CSS_SLOT_SIZE;
    const puck = r32(base + SLOT_PUCK);
    if (puck === null || !isRdramPtr(puck)) return `slot${i}.puck=${puck?.toString(16)}`;
    const sobj = r32(puck + GOBJ_OBJ);
    if (sobj === null || !isRdramPtr(sobj)) return `slot${i}.puck.obj=${sobj?.toString(16)}`;
    const parent = r32(sobj + SOBJ_PARENT);
    if (parent !== puck) return `slot${i}.sobj.parent=${parent?.toString(16)}!=${puck.toString(16)}`;
    const x = wordToF32(r32(sobj + SOBJ_POS_X) ?? 0);
    const y = wordToF32(r32(sobj + SOBJ_POS_Y) ?? 0);
    if (!(x > -100 && x < 420 && y > -100 && y < 340)) return `slot${i}.pos=${x},${y}`;
    return {
      x,
      y,
      fkind: s32(base + SLOT_FKIND),
      cursorStatus: s32(base + SLOT_CURSOR_STATUS),
      heldPlayer: s32(base + SLOT_HELD_PLAYER),
      fighterSelected: s32(base + SLOT_IS_FIGHTER_SELECTED) === 1,
    };
  };

  const steer = [
    { x: Number.NaN, y: Number.NaN, movedAt: 0, quietFrom: 0 },
    { x: Number.NaN, y: Number.NaN, movedAt: 0, quietFrom: 0 },
  ];

  const cssPick = (i, frame) => {
    const slot = readSlot(i);
    if (typeof slot === 'string') return notReady(slot);
    if (slot.fighterSelected) return idle(6);
    if (slot.heldPlayer !== i) return notReady(`slot${i}.held_player=${slot.heldPlayer}`);
    const st = steer[i];
    const now = currentFrame();
    if (slot.x !== st.x || slot.y !== st.y) st.movedAt = now;
    st.x = slot.x;
    st.y = slot.y;
    if (now - Math.max(st.movedAt, st.quietFrom) < SETTLE_FRAMES) return idle(1);
    const sending = (action) => {
      st.quietFrom = frame + action.hold;
      return action;
    };
    const target = PORTRAIT_TARGETS[i];
    const dx = target.x - slot.x;
    const dy = target.y - slot.y;
    if (Math.abs(dx) <= AIM_TOLERANCE && Math.abs(dy) <= AIM_TOLERANCE) {
      if (slot.cursorStatus !== CURSOR_GRAB) return idle(1);
      if (!anyFighter && slot.fkind !== target.fkind) return idle(1);
      return sending(tap(BTN_A));
    }
    return sending(stickPulse(dx, dy));
  };

  const cssAllPicked = () => {
    for (let i = 0; i < 2; i += 1) {
      const slot = readSlot(i);
      if (typeof slot === 'string' || !slot.fighterSelected || slot.cursorStatus === CURSOR_GRAB) return false;
    }
    return true;
  };

  const decideP1 = (frame) => {
    if (failed) return idle(60);
    const sc = observeScene(frame);
    switch (sc) {
      case -1:
      case SCENE.VS_BATTLE:
        return idle(6);
      case SCENE.MODE_SELECT: {
        const opt = s32(ADDR.MODE_SELECT_OPTION) ?? 0;
        if (!(opt >= 0 && opt <= 3)) return notReady(`modeSelectOption=${opt}`);
        if (opt < MODE_SELECT_VS) return tap(BTN_DOWN);
        if (opt > MODE_SELECT_VS) return tap(BTN_UP);
        return tap(BTN_A);
      }
      case SCENE.VS_MODE: {
        const cur = s32(ADDR.VSMODE_CURSOR);
        if (cur !== null && !(cur >= 0 && cur <= 3)) return notReady(`vsModeCursor=${cur}`);
        return cur === VSMODE_START ? tap(BTN_A) : tap(BTN_UP);
      }
      case SCENE.PLAYERS_VS:
        return cssAllPicked() ? tap(BTN_START) : cssPick(0, frame);
      case SCENE.MAPS: {
        if (anyFighter) return tap(BTN_A);
        const slot = s32(ADDR.MAPS_CURSOR_SLOT) ?? 0;
        if (!(slot >= 0 && slot <= 9)) return notReady(`mapsCursorSlot=${slot}`);
        if (slot < 5) return tap(BTN_DOWN);
        if (slot < MAPS_TARGET_SLOT) return tap(BTN_RIGHT);
        if (slot > MAPS_TARGET_SLOT) return tap(BTN_LEFT);
        return tap(BTN_A);
      }
      case SCENE.VS_RESULTS:
      case SCENE.VS_RESULTS_ALT: {
        resultsToggle += 1;
        return tap(resultsToggle % 2 === 1 ? BTN_START : BTN_A);
      }
      default:
        if (
          sc === SCENE.TITLE ||
          sc === SCENE.STARTUP ||
          sc === SCENE.UNKNOWN_MARIO ||
          sc === SCENE.AUTO_DEMO ||
          (sc >= SCENE.OPENING_FIRST && sc <= SCENE.OPENING_LAST)
        ) {
          return tap(BTN_START);
        }
        return tap(BTN_B);
    }
  };

  const decideP2 = (frame) => {
    if (failed || observeScene(frame) !== SCENE.PLAYERS_VS) return idle(6);
    return cssPick(1, frame);
  };

  return {
    p1: makeActor(decideP1),
    p2: makeActor(decideP2),
    failure: () => failed,
  };
}

/**
 * Continuous asymmetric fighting inputs for active VS combat (`scene_curr === 0x16`).
 * NEVER presses BTN_START (0x0008), keeping combat live and unpaused.
 * Forces a crisp state transition at `frame % 60 === 12` (the exact first speculative
 * frame when withholding starts at `mod60 === 10` with `DELAY_FRAMES = 2`) so every
 * forced-misprediction window triggers an exact rollback depth 1..7.
 */
export function combatInput(slot, frame) {
  const cycle = Math.floor(frame / 60);
  const phase = frame % 60;
  let buttons = 0;
  let lx = 0;
  let ly = 0;
  let cx = 0;
  let cy = 0;

  if (slot === 0) {
    // P1: aggressive dash-dance, short-hop aerials, smash/tilt/special mix, up-B recovery.
    const stride = (frame * 3 + cycle * 11) % 37;
    lx = stride < 16 ? 78 : stride < 26 ? -72 : stride < 32 ? 42 : -36;
    ly = frame % 47 >= 38 ? -80 : frame % 29 === 0 ? 64 : frame % 13 === 0 ? -50 : 0;
    if (frame % 17 < 3) buttons |= BTN_A;
    if (frame % 23 < 3) buttons |= BTN_B;
    if (frame % 31 < 4) buttons |= BTN_Z;
    if (frame % 41 < 5) buttons |= BTN_R;
    if (frame % 19 < 2) cy = -83;
    else if (frame % 27 < 2) cx = cycle % 2 === 0 ? 83 : -83;
    // Guaranteed speculative-boundary change relative to frame 11.
    if (phase >= 12 && phase <= 19) {
      const flip = cycle % 2 === 0 ? 1 : -1;
      lx = flip * (phase === 12 ? 83 : -68 + (phase - 12) * 19);
      ly = phase % 2 === 0 ? -60 : 55;
      buttons = (buttons ^ (BTN_A | BTN_B | BTN_Z)) & ~BTN_START;
      cy = phase === 12 ? -83 : 0;
    }
  } else if (slot === 1) {
    // P2: asymmetric spacing, grab/throw/shield pressure, specials, directional recovery.
    const stride = (frame * 5 + cycle * 7) % 43;
    lx = stride < 18 ? -81 : stride < 31 ? 74 : stride < 38 ? -48 : 52;
    ly = frame % 53 >= 44 ? -82 : frame % 33 < 4 ? 70 : frame % 15 === 0 ? -44 : 0;
    if (frame % 13 < 3) buttons |= BTN_A;
    if (frame % 29 < 3) buttons |= BTN_B;
    if (frame % 19 < 3) buttons |= BTN_Z;
    if (frame % 37 < 4) buttons |= BTN_L;
    if (frame % 23 < 2) cy = -83;
    else if (frame % 31 < 2) cx = cycle % 2 === 0 ? -83 : 83;
    // Guaranteed speculative-boundary transition (distinct from P1 & prior frame).
    if (phase >= 12 && phase <= 19) {
      const flip = cycle % 3 === 0 ? -1 : 1;
      lx = flip * (phase === 12 ? -83 : 76 - (phase - 12) * 21);
      ly = phase % 2 === 0 ? 68 : -74;
      buttons = (cycle % 2 === 0 ? BTN_B | BTN_Z : BTN_A | BTN_R) & ~BTN_START;
      cx = flip * 83;
      cy = 0;
    }
  } else {
    // P3 (late joiner): active combat after joining.
    const stride = (frame * 7 + cycle * 13) % 41;
    lx = stride < 20 ? 80 : stride < 32 ? -76 : 0;
    ly = frame % 43 >= 35 ? -78 : frame % 21 < 3 ? 62 : 0;
    if (frame % 11 < 2) buttons |= BTN_A;
    if (frame % 27 < 2) buttons |= BTN_B;
    if (frame % 33 < 3) buttons |= BTN_Z;
    if (frame % 25 < 2) cy = -83;
    if (phase >= 12 && phase <= 19) {
      const flip = cycle % 2 === 0 ? -1 : 1;
      lx = flip * (phase === 12 ? 79 : -75 + (phase - 12) * 18);
      ly = phase === 12 ? -72 : 40;
      buttons = (cycle % 3 === 0 ? BTN_A | BTN_Z : BTN_B | BTN_L) & ~BTN_START;
      cx = phase === 13 ? -flip * 83 : 0;
    }
  }

  return {
    buttons: buttons & ~BTN_START & 0xffff,
    lx: Math.max(-STICK_MAX, Math.min(STICK_MAX, lx | 0)),
    ly: Math.max(-STICK_MAX, Math.min(STICK_MAX, ly | 0)),
    cx: Math.max(-STICK_MAX, Math.min(STICK_MAX, cx | 0)),
    cy: Math.max(-STICK_MAX, Math.min(STICK_MAX, cy | 0)),
  };
}

function writeTraceEntry(dv, maxFrames, slot, frame, inp) {
  if (frame < 0 || frame >= maxFrames) return;
  const off = (slot * maxFrames + frame) * TRACE_BYTES_PER_FRAME;
  dv.setUint16(off, inp.buttons & 0xffff, true);
  dv.setInt8(off + 2, inp.lx);
  dv.setInt8(off + 3, inp.ly);
  dv.setInt8(off + 4, inp.cx);
  dv.setInt8(off + 5, inp.cy);
}

/**
 * Phase 0: runs the independent null-video core in Node.js to navigate menus into
 * active VS combat, generate the exact shared binary `/trace.bin` for all 3 browser
 * engines, verify combat RAM invariants fail-closed, and record reference hashes.
 */
export async function buildActiveCombatTrace({
  romBytes,
  romSha256,
  totalFrames,
  delayFrames,
  defaultLateJoinFrame,
  checkpointStep,
  watchdogMs = 900_000,
}) {
  const startMs = performance.now();
  const nullVideoMjsPath = resolve(ROOT, 'core/dist/kn_core_null_video_real.mjs');
  const { default: createNullVideoCore } = await import(pathToFileURL(nullVideoMjsPath).href);
  const mod = await createNullVideoCore({ locateFile: (p) => resolve(ROOT, 'core/dist', p) });
  const romKind = identifyRomKind(romSha256);
  const anyFighter = romKind !== 'ssb64-us';

  let bootInited = false;
  let rbInited = false;
  let maxTraceFrames = 0;
  let traceBytes = null;
  let lateJoinFrame = -1;
  let firstBattleFrame = -1;
  let battleFrames = 0;
  let matchEntries = 0;
  let failure = null;
  const distinctRngSeeds = new Set();
  const sceneHistogram = {};
  const nullVideoCheckpoints = [];
  const maxLateJoin = Math.floor((totalFrames - 240) / checkpointStep) * checkpointStep;

  try {
    if (mod._kn_host_bootstrap_init() !== 0) throw new Error('Phase 0 null-video bootstrap_init failed');
    bootInited = true;

    const romPtr = mod._malloc(romBytes.byteLength);
    if (romPtr === 0) throw new Error('Phase 0 malloc failed for ROM');
    let loadRc = -1;
    try {
      mod.HEAPU8.set(romBytes, romPtr);
      loadRc = mod._kn_host_load_rom(romPtr, romBytes.byteLength);
    } finally {
      mod._free(romPtr);
    }
    if (loadRc !== 0) throw new Error(`Phase 0 null-video load_rom failed: ${loadRc}`);
    if (mod._kn_host_step_frame(0) !== 0) throw new Error('Phase 0 null-video initial boot frame failed');
    if (mod._kn_host_rb_init(1, 0, TRACE_PLAYERS, delayFrames) !== 0) {
      throw new Error('Phase 0 null-video rb_init failed');
    }
    rbInited = true;

    maxTraceFrames = totalFrames + delayFrames + 16;
    traceBytes = new Uint8Array(TRACE_PLAYERS * maxTraceFrames * TRACE_BYTES_PER_FRAME);
    const traceDv = new DataView(traceBytes.buffer);
    const rdramPtr = mod._kn_get_rdram_ptr();
    assert.ok(rdramPtr > 0, 'Phase 0 _kn_get_rdram_ptr returned 0');

    let simFrame = 0;
    const driver = createMenuDriver({
      readU32: (addr) => readRdramU32(mod.HEAPU32, rdramPtr, addr),
      anyFighter,
      currentFrame: () => simFrame,
    });

    // Seed initial delay window [0 .. delayFrames - 1] neutral for all 3 slots.
    for (let f = 0; f < delayFrames; f += 1) {
      for (let s = 0; s < TRACE_PLAYERS; s += 1) {
        writeTraceEntry(traceDv, maxTraceFrames, s, f, ZERO);
        if (s !== 0) mod._kn_host_rb_feed(s, f, 0, 0, 0, 0, 0);
      }
    }

    let prevInBattle = false;

    while (simFrame < totalFrames) {
      if (performance.now() - startMs > watchdogMs) {
        throw new Error(`Phase 0 trace build watchdog timed out after ${watchdogMs}ms at frame ${simFrame}`);
      }
      const tel = readMatchTelemetry(mod.HEAPU8, mod.HEAPU32, rdramPtr);
      const scKey = String(tel.sceneCurr);
      sceneHistogram[scKey] = (sceneHistogram[scKey] ?? 0) + 1;

      if (tel.inActiveBattle) {
        battleFrames += 1;
        distinctRngSeeds.add(tel.rngSeed);
        if (firstBattleFrame < 0) firstBattleFrame = simFrame;
        if (!prevInBattle) matchEntries += 1;
      }
      prevInBattle = tel.inActiveBattle;

      const targetFrame = simFrame + delayFrames;
      let p0;
      let p1;
      let p2;
      if (tel.sceneCurr === SCENE.VS_BATTLE) {
        p0 = combatInput(0, targetFrame);
        p1 = combatInput(1, targetFrame);
        p2 = lateJoinFrame >= 0 ? combatInput(2, targetFrame) : ZERO;
      } else {
        p0 = driver.p1(targetFrame);
        p1 = driver.p2(targetFrame);
        p2 = ZERO;
      }

      writeTraceEntry(traceDv, maxTraceFrames, 0, targetFrame, p0);
      writeTraceEntry(traceDv, maxTraceFrames, 1, targetFrame, p1);
      writeTraceEntry(traceDv, maxTraceFrames, 2, targetFrame, p2);
      mod._kn_host_rb_feed(1, targetFrame, p1.buttons, p1.lx, p1.ly, p1.cx, p1.cy);
      mod._kn_host_rb_feed(2, targetFrame, p2.buttons, p2.lx, p2.ly, p2.cx, p2.cy);

      const rc = mod._kn_host_rb_step(p0.buttons, p0.lx, p0.ly, p0.cx, p0.cy);
      if (rc < 0) throw new Error(`Phase 0 kn_host_rb_step failed at frame ${simFrame}: ${rc}`);
      simFrame += 1;

      if (simFrame >= 60 && (simFrame % checkpointStep === 0 || simFrame === totalFrames)) {
        const postTel = readMatchTelemetry(mod.HEAPU8, mod.HEAPU32, rdramPtr);
        if (
          lateJoinFrame < 0 &&
          firstBattleFrame >= 0 &&
          simFrame % checkpointStep === 0 &&
          simFrame >= Math.max(defaultLateJoinFrame, firstBattleFrame + 180) &&
          simFrame <= maxLateJoin &&
          postTel.inActiveBattle
        ) {
          lateJoinFrame = simFrame;
        }
        nullVideoCheckpoints.push({
          frame: simFrame,
          rdramHash: mod._kn_host_rb_rdram_hash() >>> 0,
          cpuHash: mod._kn_host_rb_cpu_hash() >>> 0,
          sceneCurr: postTel.sceneCurr,
          battleStatus: postTel.battleStatus,
          battleStatePtr: postTel.battleStatePtr,
          rngSeed: postTel.rngSeed,
        });
      }
    }

    // Fill any trailing frames past totalFrames so catchup/release reads stay deterministic.
    for (let f = totalFrames + delayFrames; f < maxTraceFrames; f += 1) {
      for (let s = 0; s < TRACE_PLAYERS; s += 1) {
        writeTraceEntry(traceDv, maxTraceFrames, s, f, ZERO);
      }
    }

    failure = driver.failure();
  } finally {
    if (rbInited) mod._kn_host_rb_destroy();
    if (bootInited) mod._kn_host_deinit();
  }

  assert.ok(
    firstBattleFrame >= 0,
    `Phase 0 failed to reach active VS combat (scene_curr=0x16, battleStatus=1). romKind=${romKind}, anyFighter=${anyFighter}, autopilotFailure=${failure}, sceneHistogram=${JSON.stringify(sceneHistogram)}`,
  );
  assert.ok(
    lateJoinFrame > firstBattleFrame && lateJoinFrame <= maxLateJoin,
    `Could not lock an active-battle 60-frame lateJoinFrame in (${firstBattleFrame}, ${maxLateJoin}] (got ${lateJoinFrame}, totalFrames=${totalFrames})`,
  );
  const minBattleFrames = totalFrames >= 18_000 ? 9_000 : Math.min(300, Math.floor(totalFrames * 0.2));
  assert.ok(
    battleFrames >= minBattleFrames,
    `Insufficient active VS combat frames: got ${battleFrames}, expected >= ${minBattleFrames} (firstBattleFrame=${firstBattleFrame}, matchEntries=${matchEntries}, sceneHistogram=${JSON.stringify(sceneHistogram)})`,
  );
  assert.ok(
    distinctRngSeeds.size >= 10,
    `Combat simulation appears stalled: only ${distinctRngSeeds.size} distinct RNG seeds observed in battle`,
  );

  return {
    traceBytes,
    maxTraceFrames,
    romKind,
    anyFighter,
    lateJoinFrame,
    firstBattleFrame,
    battleFrames,
    matchEntries,
    distinctRngSeedsInBattle: distinctRngSeeds.size,
    sceneHistogram,
    nullVideoCheckpoints,
    autopilotFailure: failure,
  };
}

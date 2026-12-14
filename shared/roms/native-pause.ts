import { VANILLA_SSB64_SHA256 } from './known-roms.ts';

/** Smash Remix 2.0.0 (US) verified SHA-256. */
export const REMIX_200_SHA256 = '73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130';
/** Smash Remix 2.0.1 (US) verified SHA-256. */
export const REMIX_201_SHA256 = '7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403';

export type PauseMode = 'normal' | '12cb';

export interface NativePause {
  readonly owner: number;
  readonly mode: PauseMode;
  readonly requested: boolean;
}

export type ReadWord = (address: number) => number | null;

export type ContextualResetState = 'hidden' | 'pending' | 'ready' | 'holding';

export interface ContextualResetSnapshot {
  readonly value: ContextualResetState;
  readonly context: { readonly scope: string };
}

export type ContextualResetEvent =
  | { readonly type: 'observe'; readonly scope: string }
  | { readonly type: 'elapsed'; readonly scope: string }
  | { readonly type: 'press' }
  | { readonly type: 'release' }
  | { readonly type: 'cancel' };

/** Normalizes a ROM SHA-256 string (strips optional leading `S`/`s` prefix and lowercases). */
export function normalizeRomSha256(romSha256: string | null | undefined): string | null {
  if (!romSha256) return null;
  const clean = romSha256.trim().toLowerCase().replace(/^s/, '');
  return clean.length > 0 ? clean : null;
}

const inRam = (address: number): boolean => address >= 0x80000000 && address <= 0x807ffffc && address % 4 === 0;

/**
 * Creates a bounds-checked N64 RDRAM 32-bit word reader over WASM `HEAPU8`.
 * Mupen64Plus stores 32-bit big-endian N64 words in host little-endian order (`byte A` at `A ^ 3`),
 * so reading an aligned little-endian `uint32` at `rdramPtr + phys` returns the N64 word directly.
 */
export function makeRdramWordReader(heapU8: Uint8Array, rdramPtr: number, rdramSize: number): ReadWord {
  const base = rdramPtr >>> 0;
  const size = rdramSize >>> 0;
  if (base === 0 || size < 4 || base + size > heapU8.byteLength) return () => null;
  const view = new DataView(heapU8.buffer, heapU8.byteOffset, heapU8.byteLength);
  return (address: number): number | null => {
    const addr = address >>> 0;
    if (!inRam(addr)) return null;
    const phys = addr & 0x1fffffff;
    if (phys + 4 > size) return null;
    return view.getUint32(base + phys, true);
  };
}

/** Only the exact `LUI` / `ORI` / `LW` sequence emitted by Smash Remix's `li` macro is accepted. */
function loadedAddress(read: ReadWord, pc: number, register: number, loadedRegister: number): number | null {
  if (!inRam(pc) || !inRam(pc + 8)) return null;
  const hi = read(pc);
  const lo = read(pc + 4);
  const load = read(pc + 8);
  if (hi === null || lo === null || load === null) return null;
  if (hi >>> 16 !== (0x3c00 | register) || lo >>> 16 !== (0x3400 | (register << 5) | register)) return null;
  if (load >>> 0 !== (0x8c000000 | (register << 21) | (loadedRegister << 16)) >>> 0) return null;
  const address = (((hi & 0xffff) << 16) | (lo & 0xffff)) >>> 0;
  return inRam(address) ? address : null;
}

/**
 * Read-only Smash Remix 12CB reset-phase decoder (`TwelveCharBattle.asm`, `gentlemens_reset_`).
 * Validates the exact hook at `0x801144D0` (`JAL` -> `LUI/ORI/LW` -> `BNE` -> `NOP` -> `LUI/ORI/LW`)
 * and fails closed (`null`) if another build changes the signature or values are non-boolean.
 */
export function readRemixResetPhase(read: ReadWord): { readonly mode: PauseMode; readonly requested: boolean } | null {
  const hook = read(0x801144d0);
  if (hook === null || hook >>> 26 !== 3) return null;
  const entry = (0x80000000 | ((hook & 0x03ffffff) << 2)) >>> 0;
  const modeAddress = loadedAddress(read, entry, 15, 15);
  if (modeAddress === null) return null;
  const branch = read(entry + 12);
  if (branch === null || branch >>> 16 !== 0x15e0 || read(entry + 16) !== 0) return null;
  const offset = (branch << 16) >> 16;
  const requestEntry = (entry + 16 + offset * 4) >>> 0;
  const requestAddress = loadedAddress(read, requestEntry, 8, 15);
  if (requestAddress === null || requestAddress === modeAddress) return null;
  const mode = read(modeAddress);
  const requested = read(requestAddress);
  if ((mode !== 0 && mode !== 1) || (requested !== 0 && requested !== 1)) return null;
  return { mode: mode === 1 ? '12cb' : 'normal', requested: mode === 1 && requested === 1 };
}

/**
 * Read-only native pause detection for verified SSB64 US and Smash Remix 2.0.0/2.0.1 ROMs.
 * Source: `ssb-decomp-re` `symbols_us.txt` and `ifCommonBattlePauseUpdateInterface`.
 * Fails closed (`null`) for any unknown ROM or malformed RAM state.
 */
export function readNativePause(romSha256: string | null | undefined, read: ReadWord): NativePause | null {
  const clean = normalizeRomSha256(romSha256);
  const isVanilla = clean === VANILLA_SSB64_SHA256;
  const isRemix = clean === REMIX_200_SHA256 || clean === REMIX_201_SHA256;
  if (!isVanilla && !isRemix) return null;

  const scene = read(0x800a4ad0);
  const pointer = read(0x800a50e8);
  const ownerWord = read(0x801317e4);
  if (scene === null || scene >>> 24 !== 22 || ownerWord === null) return null;
  if (pointer !== 0x800a4d08 && pointer !== 0x800a4ef8) return null;
  const status = read(pointer + 0x10);
  if (status === null || ((status >>> 16) & 255) !== 2) return null;
  const owner = ownerWord >>> 24;
  if (owner > 3) return null;
  if (isVanilla) return { owner, mode: 'normal', requested: false };

  const phase = readRemixResetPhase(read);
  if (phase === null || (phase.mode === '12cb' && owner > 1)) return null;
  return { owner, mode: phase.mode, requested: phase.requested };
}

export function nativePauseEqual(a: NativePause | null, b: NativePause | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.owner === b.owner && a.mode === b.mode && a.requested === b.requested;
}

/** 0=disabled, 1=normal reset, 2=12CB request, 3=12CB approval. */
export function contextualResetIntent(
  supported: boolean,
  paused: boolean,
  active: boolean,
  owner: number,
  localSlot: number,
  twelve: boolean,
  requested: boolean,
): number {
  if (!supported || !paused || !active || owner !== localSlot || localSlot < 0 || localSlot > 3) return 0;
  if (twelve && (owner < 0 || owner > 1)) return 0;
  return twelve ? (requested ? 3 : 2) : 1;
}

export function initialContextualReset(): ContextualResetSnapshot {
  return { value: 'hidden', context: { scope: '' } };
}

/** Implements `specs/contextual_reset.qnt`: 1s pending guard + scope-locked hold/release transitions. */
export function transitionContextualReset(
  snapshot: ContextualResetSnapshot,
  event: ContextualResetEvent,
): ContextualResetSnapshot {
  if (event.type === 'cancel') return { value: 'hidden', context: { scope: '' } };
  if (event.type === 'observe') {
    if (event.scope === snapshot.context.scope) return snapshot;
    return { value: event.scope ? 'pending' : 'hidden', context: { scope: event.scope } };
  }
  switch (snapshot.value) {
    case 'pending':
      if (event.type === 'elapsed' && event.scope === snapshot.context.scope) {
        return { value: 'ready', context: snapshot.context };
      }
      return snapshot;
    case 'ready':
      if (event.type === 'press') return { value: 'holding', context: snapshot.context };
      return snapshot;
    case 'holding':
      if (event.type === 'release') return { value: 'ready', context: snapshot.context };
      return snapshot;
    case 'hidden':
      return snapshot;
  }
}

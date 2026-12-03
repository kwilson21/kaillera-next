import { KrecHeaderSchema, type KrecHeader } from '../../shared/protocol/krec-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { SimulationCore } from '../netcode/rollback-types.ts';

const MAGIC = new Uint8Array([0x4b, 0x52, 0x45, 0x43, 0x32, 0x00, 0x00, 0x02]); // "KREC2\0\0\x02"
const RECORD_BYTES = 11; // uint32 frame + uint8 slot + uint16 buttons + int8 lx,ly,cx,cy
const CHECKPOINT_BYTES = 12; // uint32 frame + uint32 rdramHash + uint32 cpuHash

export interface KrecFrameRecord {
  readonly frame: number;
  readonly slot: number;
  readonly input: N64Input;
}

export interface KrecHashCheckpoint {
  readonly frame: number;
  readonly rdramHash: number;
  readonly cpuHash: number;
}

export interface DecodedKrecFile {
  readonly header: KrecHeader;
  readonly records: readonly KrecFrameRecord[];
  readonly checkpoints: readonly KrecHashCheckpoint[];
}

export interface ReplayVerificationReport {
  readonly framesReplayed: number;
  readonly checkpointsChecked: number;
  readonly firstMismatchFrame: number | null;
  readonly ok: boolean;
}

/**
 * Pure-ESM `.krec` v2 Recorder enforcing ADR v3.1 D15 3-lifecycle consent & cold-boot rules:
 * - `training`: requires `allPlayersConsented === true`
 * - `shared`: requires `allPlayersConsented === true` AND `coldBoot === true`
 * - `diagnostics`: mismatch-only diagnostic bundle (never used for ML training)
 */
export class KrecRecorder {
  readonly header: KrecHeader;
  private readonly records: KrecFrameRecord[] = [];
  private readonly checkpoints: KrecHashCheckpoint[] = [];

  constructor(header: KrecHeader) {
    const parsed = KrecHeaderSchema.parse(header);
    if (parsed.lifecycle === 'training' && !parsed.allPlayersConsented) {
      throw new Error('Cannot record training .krec without allPlayersConsented=true (D15)');
    }
    if (parsed.lifecycle === 'shared' && (!parsed.allPlayersConsented || !parsed.coldBoot)) {
      throw new Error('Cannot record shared .krec without allPlayersConsented=true and coldBoot=true (D15)');
    }
    this.header = parsed;
  }

  recordInput(frame: number, slot: number, input: N64Input): void {
    this.records.push({
      frame,
      slot: slot & 0x03,
      input: {
        buttons: input.buttons & 0xffff,
        lx: input.lx,
        ly: input.ly,
        cx: input.cx,
        cy: input.cy,
      },
    });
  }

  recordCheckpoint(frame: number, rdramHash: number, cpuHash: number): void {
    this.checkpoints.push({ frame, rdramHash: rdramHash >>> 0, cpuHash: cpuHash >>> 0 });
  }

  encode(): Uint8Array {
    const headerBytes = new TextEncoder().encode(JSON.stringify(this.header));
    const totalBytes =
      MAGIC.byteLength +
      4 +
      headerBytes.byteLength +
      4 +
      this.records.length * RECORD_BYTES +
      4 +
      this.checkpoints.length * CHECKPOINT_BYTES;

    const out = new Uint8Array(totalBytes);
    const dv = new DataView(out.buffer);
    let off = 0;

    out.set(MAGIC, off);
    off += MAGIC.byteLength;

    dv.setUint32(off, headerBytes.byteLength, true);
    off += 4;
    out.set(headerBytes, off);
    off += headerBytes.byteLength;

    dv.setUint32(off, this.records.length, true);
    off += 4;
    for (const rec of this.records) {
      dv.setUint32(off, rec.frame, true);
      dv.setUint8(off + 4, rec.slot);
      dv.setUint16(off + 5, rec.input.buttons, true);
      dv.setInt8(off + 7, rec.input.lx);
      dv.setInt8(off + 8, rec.input.ly);
      dv.setInt8(off + 9, rec.input.cx);
      dv.setInt8(off + 10, rec.input.cy);
      off += RECORD_BYTES;
    }

    dv.setUint32(off, this.checkpoints.length, true);
    off += 4;
    for (const cp of this.checkpoints) {
      dv.setUint32(off, cp.frame, true);
      dv.setUint32(off + 4, cp.rdramHash, true);
      dv.setUint32(off + 8, cp.cpuHash, true);
      off += CHECKPOINT_BYTES;
    }

    return out;
  }
}

export function decodeKrec(bytes: Uint8Array): DecodedKrecFile {
  if (bytes.byteLength < MAGIC.byteLength + 12) {
    throw new Error('Truncated .krec v2 file');
  }
  for (let i = 0; i < MAGIC.byteLength; i += 1) {
    if (bytes[i] !== MAGIC[i]) {
      throw new Error('Invalid .krec v2 magic header');
    }
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = MAGIC.byteLength;

  const headerLen = dv.getUint32(off, true);
  off += 4;
  if (off + headerLen + 8 > bytes.byteLength) {
    throw new Error('Truncated .krec v2 header payload');
  }

  const headerText = new TextDecoder().decode(bytes.subarray(off, off + headerLen));
  const header = KrecHeaderSchema.parse(JSON.parse(headerText));
  off += headerLen;

  const recordCount = dv.getUint32(off, true);
  off += 4;
  if (off + recordCount * RECORD_BYTES + 4 > bytes.byteLength) {
    throw new Error('Truncated .krec v2 input records');
  }

  const records: KrecFrameRecord[] = [];
  for (let i = 0; i < recordCount; i += 1) {
    records.push({
      frame: dv.getUint32(off, true),
      slot: dv.getUint8(off + 4),
      input: {
        buttons: dv.getUint16(off + 5, true),
        lx: dv.getInt8(off + 7),
        ly: dv.getInt8(off + 8),
        cx: dv.getInt8(off + 9),
        cy: dv.getInt8(off + 10),
      },
    });
    off += RECORD_BYTES;
  }

  const cpCount = dv.getUint32(off, true);
  off += 4;
  if (off + cpCount * CHECKPOINT_BYTES !== bytes.byteLength) {
    throw new Error('Truncated or trailing bytes in .krec v2 checkpoints');
  }

  const checkpoints: KrecHashCheckpoint[] = [];
  for (let i = 0; i < cpCount; i += 1) {
    checkpoints.push({
      frame: dv.getUint32(off, true),
      rdramHash: dv.getUint32(off + 4, true),
      cpuHash: dv.getUint32(off + 8, true),
    });
    off += CHECKPOINT_BYTES;
  }

  return { header, records, checkpoints };
}

/**
 * Deterministically replays a decoded `.krec` v2 recording through a `SimulationCore`
 * and verifies every recorded confirmed hash checkpoint.
 */
export function verifyKrecReplay(decoded: DecodedKrecFile, core: SimulationCore): ReplayVerificationReport {
  const byFrame = new Map<number, Map<number, N64Input>>();
  let maxFrame = -1;
  for (const rec of decoded.records) {
    let frameMap = byFrame.get(rec.frame);
    if (!frameMap) {
      frameMap = new Map<number, N64Input>();
      byFrame.set(rec.frame, frameMap);
    }
    frameMap.set(rec.slot, rec.input);
    if (rec.frame > maxFrame) maxFrame = rec.frame;
  }

  const cpByFrame = new Map<number, KrecHashCheckpoint>();
  for (const cp of decoded.checkpoints) {
    cpByFrame.set(cp.frame, cp);
  }

  let framesReplayed = 0;
  let checkpointsChecked = 0;
  let firstMismatchFrame: number | null = null;

  for (let f = 0; f <= maxFrame; f += 1) {
    const inputs = byFrame.get(f) ?? new Map<number, N64Input>();
    core.stepFrame(inputs, true);
    framesReplayed += 1;

    const cp = cpByFrame.get(core.getFrame());
    if (cp) {
      checkpointsChecked += 1;
      const actual = core.getConfirmedHashes();
      if ((actual.rdramHash !== cp.rdramHash || actual.cpuHash !== cp.cpuHash) && firstMismatchFrame === null) {
        firstMismatchFrame = cp.frame;
      }
    }
  }

  return {
    framesReplayed,
    checkpointsChecked,
    firstMismatchFrame,
    ok: firstMismatchFrame === null,
  };
}

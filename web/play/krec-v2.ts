import { gunzipSync, gzipSync } from 'fflate';
import { z } from '../../shared/zod-jitless.ts';
import { KrecHeaderSchema, TrainingArrivalSampleSchema, type KrecHeader } from '../../shared/protocol/krec-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { SimulationCore } from '../netcode/rollback-types.ts';

const MAGIC = new Uint8Array([0x4b, 0x52, 0x45, 0x43, 0x32, 0x00, 0x00, 0x02]); // "KREC2\0\0\x02"
const GZIP_ID1 = 0x1f;
const GZIP_ID2 = 0x8b;
const RECORD_BYTES = 11; // uint32 frame + uint8 slot + uint16 buttons + int8 lx,ly,cx,cy
const CHECKPOINT_BYTES = 12; // uint32 frame + uint32 rdramHash + uint32 cpuHash
const ArrivalSamplesSchema = z.array(TrainingArrivalSampleSchema);

export type TrainingArrivalSample = z.infer<typeof TrainingArrivalSampleSchema>;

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
  readonly arrivalSamples: readonly TrainingArrivalSample[];
}

export interface ReplayVerificationReport {
  readonly framesReplayed: number;
  readonly checkpointsChecked: number;
  readonly firstMismatchFrame: number | null;
  readonly ok: boolean;
}

/**
 * Pure-ESM `.krec` v2 Recorder enforcing ADR v3.1 D15 3-lifecycle consent & cold-boot rules:
 * - `training`: requires `allPlayersConsented === true` AND per-receiver arrival samples
 * - `shared`: requires `allPlayersConsented === true` AND `coldBoot === true`
 * - `diagnostics`: mismatch-only diagnostic bundle (never used for ML training)
 */
export class KrecRecorder {
  readonly header: KrecHeader;
  private readonly records: KrecFrameRecord[] = [];
  private readonly checkpoints: KrecHashCheckpoint[] = [];
  private readonly arrivalSamples: TrainingArrivalSample[] = [];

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

  recordArrivalSample(sample: TrainingArrivalSample): void {
    const parsed = TrainingArrivalSampleSchema.parse(sample);
    this.arrivalSamples.push(parsed);
  }

  encode(): Uint8Array {
    if (this.header.lifecycle === 'training' && this.arrivalSamples.length === 0) {
      throw new Error('Cannot encode training .krec without per-receiver arrival samples (D15)');
    }

    const encoder = new TextEncoder();
    const headerBytes = encoder.encode(JSON.stringify(this.header));
    const arrivalBytes = encoder.encode(JSON.stringify(this.arrivalSamples));
    const totalBytes =
      MAGIC.byteLength +
      4 +
      headerBytes.byteLength +
      4 +
      this.records.length * RECORD_BYTES +
      4 +
      this.checkpoints.length * CHECKPOINT_BYTES +
      4 +
      arrivalBytes.byteLength;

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

    dv.setUint32(off, arrivalBytes.byteLength, true);
    off += 4;
    out.set(arrivalBytes, off);

    return out;
  }
}

export function decodeKrec(bytes: Uint8Array): DecodedKrecFile {
  if (bytes.byteLength < MAGIC.byteLength + 16) {
    throw new Error('Truncated .krec v2 file');
  }
  for (let i = 0; i < MAGIC.byteLength; i += 1) {
    if (bytes[i] !== MAGIC[i]) {
      throw new Error('Invalid .krec v2 magic header');
    }
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  let off = MAGIC.byteLength;

  const headerLen = dv.getUint32(off, true);
  off += 4;
  if (off + headerLen + 12 > bytes.byteLength) {
    throw new Error('Truncated .krec v2 header payload');
  }

  const headerText = decoder.decode(bytes.subarray(off, off + headerLen));
  const header = KrecHeaderSchema.parse(JSON.parse(headerText));
  off += headerLen;

  const recordCount = dv.getUint32(off, true);
  off += 4;
  if (off + recordCount * RECORD_BYTES + 8 > bytes.byteLength) {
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
  if (off + cpCount * CHECKPOINT_BYTES + 4 > bytes.byteLength) {
    throw new Error('Truncated .krec v2 checkpoints');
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

  const arrivalLen = dv.getUint32(off, true);
  off += 4;
  if (off + arrivalLen !== bytes.byteLength) {
    throw new Error('Truncated or trailing bytes in .krec v2 arrival samples');
  }
  const arrivalSamples = ArrivalSamplesSchema.parse(JSON.parse(decoder.decode(bytes.subarray(off, off + arrivalLen))));
  if (header.lifecycle === 'training' && arrivalSamples.length === 0) {
    throw new Error('Decoded training .krec is missing required arrival samples (D15)');
  }

  return { header, records, checkpoints, arrivalSamples };
}

export type KrecCompressionLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/**
 * Encodes a `.krec` v2 recording and compresses it with gzip (`fflate.gzipSync`).
 * Keeps uncompressed `KrecRecorder.encode()` fully intact for direct binary callers.
 */
export function encodeCompressedKrec(recorder: KrecRecorder, level: KrecCompressionLevel = 6): Uint8Array {
  const raw = recorder.encode();
  return gzipSync(raw, { level });
}

/**
 * Decompresses a gzip-encoded `.krec` v2 payload (`fflate.gunzipSync`) and validates
 * it through `decodeKrec()`. Rejects non-gzip or corrupted payloads cleanly.
 */
export function decodeCompressedKrec(gzipBytes: Uint8Array): DecodedKrecFile {
  if (gzipBytes.byteLength < 10 || gzipBytes[0] !== GZIP_ID1 || gzipBytes[1] !== GZIP_ID2) {
    throw new Error('Invalid gzip header for compressed .krec v2 file');
  }
  const raw = gunzipSync(gzipBytes);
  return decodeKrec(raw);
}

/**
 * Deterministically replays a decoded `.krec` v2 recording through a `SimulationCore`
 * and verifies every recorded confirmed hash checkpoint. Any skipped or mismatched
 * checkpoint causes verification to fail (`ok: false`).
 */
export function verifyKrecReplay(decoded: DecodedKrecFile, core: SimulationCore): ReplayVerificationReport {
  const byFrame = new Map<number, Map<number, N64Input>>();
  let maxRecordFrame = -1;
  for (const rec of decoded.records) {
    let frameMap = byFrame.get(rec.frame);
    if (!frameMap) {
      frameMap = new Map<number, N64Input>();
      byFrame.set(rec.frame, frameMap);
    }
    frameMap.set(rec.slot, rec.input);
    if (rec.frame > maxRecordFrame) maxRecordFrame = rec.frame;
  }

  const cpByFrame = new Map<number, KrecHashCheckpoint[]>();
  let maxCheckpointFrame = 0;
  for (const cp of decoded.checkpoints) {
    const list = cpByFrame.get(cp.frame) ?? [];
    list.push(cp);
    cpByFrame.set(cp.frame, list);
    if (cp.frame > maxCheckpointFrame) maxCheckpointFrame = cp.frame;
  }

  let framesReplayed = 0;
  let checkpointsChecked = 0;
  let firstMismatchFrame: number | null = null;

  const checkFrameCheckpoints = (frame: number): void => {
    const list = cpByFrame.get(frame);
    if (!list) return;
    const actual = core.getConfirmedHashes();
    for (const cp of list) {
      checkpointsChecked += 1;
      if ((actual.rdramHash !== cp.rdramHash || actual.cpuHash !== cp.cpuHash) && firstMismatchFrame === null) {
        firstMismatchFrame = cp.frame;
      }
    }
  };

  checkFrameCheckpoints(core.getFrame());

  const targetSteps = Math.max(maxRecordFrame + 1, maxCheckpointFrame);
  for (let f = 0; f < targetSteps; f += 1) {
    const inputs = byFrame.get(f) ?? new Map<number, N64Input>();
    core.stepFrame(inputs, true);
    framesReplayed += 1;
    checkFrameCheckpoints(core.getFrame());
  }

  return {
    framesReplayed,
    checkpointsChecked,
    firstMismatchFrame,
    ok: firstMismatchFrame === null && checkpointsChecked === decoded.checkpoints.length,
  };
}

import { gunzipSync, gzipSync } from 'fflate';
import { z } from '../../shared/zod-jitless.ts';
import {
  KrecHeaderSchema,
  KrecMarkerSchema,
  TrainingArrivalSampleSchema,
  type KrecHeader,
} from '../../shared/protocol/krec-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { SimulationCore } from '../netcode/rollback-types.ts';

export const KNREC_MAGIC = new Uint8Array([0x4b, 0x4e, 0x52, 0x45, 0x43, 0x00, 0x00, 0x02]); // "KNREC\0\0\x02"
export const LEGACY_KREC_MAGIC = new Uint8Array([0x4b, 0x52, 0x45, 0x43, 0x32, 0x00, 0x00, 0x02]); // "KREC2\0\0\x02"
const MAGIC = KNREC_MAGIC;
const GZIP_ID1 = 0x1f;
const GZIP_ID2 = 0x8b;
const RECORD_BYTES = 11; // uint32 frame + uint8 slot + uint16 buttons + int8 lx,ly,cx,cy
const CHECKPOINT_BYTES = 12; // uint32 frame + uint32 rdramHash + uint32 cpuHash
const ArrivalSamplesSchema = z.array(TrainingArrivalSampleSchema);
const MarkersSchema = z.array(KrecMarkerSchema);

export const DEFAULT_MAX_RECORDS = 36_000;
export const DEFAULT_MAX_CHECKPOINTS = 4_096;
export const DEFAULT_MAX_ARRIVAL_SAMPLES = 36_000;
export const DEFAULT_MAX_MARKERS = 512;

export type TrainingArrivalSample = z.infer<typeof TrainingArrivalSampleSchema>;
export type KrecMarkerKind = 'rollback' | 'stall' | 'resync';

export interface KrecMarker {
  readonly kind: KrecMarkerKind;
  readonly frame: number;
  readonly detail?: string | undefined;
}

export interface KrecRecorderOptions {
  readonly maxRecords?: number | undefined;
  readonly maxCheckpoints?: number | undefined;
  readonly maxArrivalSamples?: number | undefined;
  readonly maxMarkers?: number | undefined;
}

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
  readonly markers: readonly KrecMarker[];
}

export interface ReplayVerificationReport {
  readonly framesReplayed: number;
  readonly checkpointsChecked: number;
  readonly firstMismatchFrame: number | null;
  readonly ok: boolean;
}

/** Fixed-capacity O(1) ring buffer avoiding O(N) array shifts on the 60 Hz step path. */
class BoundedRing<T> {
  private readonly cap: number;
  private readonly items: T[] = [];
  private head = 0;
  private dropped = 0;

  constructor(cap: number) {
    this.cap = Math.max(1, Math.trunc(cap));
  }

  get length(): number {
    return this.items.length;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  push(item: T): void {
    if (this.items.length < this.cap) {
      this.items.push(item);
      return;
    }
    this.items[this.head] = item;
    this.head = (this.head + 1) % this.cap;
    this.dropped += 1;
  }

  toArray(): T[] {
    if (this.items.length < this.cap || this.head === 0) return this.items.slice();
    return [...this.items.slice(this.head), ...this.items.slice(0, this.head)];
  }
}

function validateHeaderRules(header: KrecHeader): KrecHeader {
  const parsed = KrecHeaderSchema.parse(header);
  if (parsed.lifecycle === 'training' && !parsed.allPlayersConsented) {
    throw new Error('Cannot record training .krec without allPlayersConsented=true (D15)');
  }
  if (parsed.lifecycle === 'shared' && (!parsed.allPlayersConsented || !parsed.coldBoot)) {
    throw new Error('Cannot record shared .krec without allPlayersConsented=true and coldBoot=true (D15)');
  }
  return parsed;
}

function isValidArrivalSample(s: TrainingArrivalSample): boolean {
  return (
    Number.isInteger(s.slot) &&
    s.slot >= 0 &&
    s.slot <= 3 &&
    Number.isInteger(s.frame) &&
    s.frame >= 0 &&
    Number.isInteger(s.receivedAtMs) &&
    s.receivedAtMs >= 0 &&
    Number.isInteger(s.emulatedFrameAtArrival) &&
    s.emulatedFrameAtArrival >= 0 &&
    Array.isArray(s.input) &&
    s.input.length === 5
  );
}

/**
 * Pure-ESM `.krec` v2 Recorder enforcing ADR v3.1 D15 3-lifecycle consent & cold-boot rules:
 * - `training`: requires `allPlayersConsented === true` AND per-receiver arrival samples
 * - `shared`: requires `allPlayersConsented === true` AND `coldBoot === true`
 * - `diagnostics`: mismatch-only diagnostic bundle (never used for ML training)
 */
export class KrecRecorder {
  readonly header: KrecHeader;
  private readonly records: BoundedRing<KrecFrameRecord>;
  private readonly checkpoints: BoundedRing<KrecHashCheckpoint>;
  private readonly arrivalSamples: BoundedRing<TrainingArrivalSample>;
  private readonly markers: BoundedRing<KrecMarker>;

  constructor(header: KrecHeader, opts: KrecRecorderOptions = {}) {
    this.header = validateHeaderRules(header);
    this.records = new BoundedRing(opts.maxRecords ?? DEFAULT_MAX_RECORDS);
    this.checkpoints = new BoundedRing(opts.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS);
    this.arrivalSamples = new BoundedRing(opts.maxArrivalSamples ?? DEFAULT_MAX_ARRIVAL_SAMPLES);
    this.markers = new BoundedRing(opts.maxMarkers ?? DEFAULT_MAX_MARKERS);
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
    if (!isValidArrivalSample(sample)) {
      throw new RangeError('Invalid TrainingArrivalSample');
    }
    this.arrivalSamples.push({
      slot: sample.slot,
      frame: sample.frame,
      input: [sample.input[0], sample.input[1], sample.input[2], sample.input[3], sample.input[4]],
      receivedAtMs: sample.receivedAtMs,
      emulatedFrameAtArrival: sample.emulatedFrameAtArrival,
    });
  }

  recordMarker(kind: KrecMarkerKind, frame: number, detail?: string): void {
    const marker: KrecMarker = detail !== undefined ? { kind, frame, detail } : { kind, frame };
    this.markers.push(marker);
  }

  getRecordCount(): number {
    return this.records.length;
  }

  getCheckpointCount(): number {
    return this.checkpoints.length;
  }

  getArrivalSampleCount(): number {
    return this.arrivalSamples.length;
  }

  getMarkers(): readonly KrecMarker[] {
    return this.markers.toArray();
  }

  getRecords(): readonly KrecFrameRecord[] {
    return this.records.toArray();
  }

  getArrivalSamples(): readonly TrainingArrivalSample[] {
    return this.arrivalSamples.toArray();
  }

  getDroppedCounts() {
    return {
      records: this.records.droppedCount,
      checkpoints: this.checkpoints.droppedCount,
      arrivalSamples: this.arrivalSamples.droppedCount,
      markers: this.markers.droppedCount,
    };
  }

  encode(headerOverride?: KrecHeader): Uint8Array {
    const effectiveHeader = headerOverride ? validateHeaderRules(headerOverride) : this.header;
    if (effectiveHeader.lifecycle === 'shared' && this.records.droppedCount > 0) {
      throw new Error('Cannot encode full shared .krec replay after earliest input records were evicted');
    }
    const arrivals = this.arrivalSamples.toArray();
    if (effectiveHeader.lifecycle === 'training' && arrivals.length === 0) {
      throw new Error('Cannot encode training .krec without per-receiver arrival samples (D15)');
    }
    const recs = this.records.toArray();
    const cps = this.checkpoints.toArray();
    const marks = this.markers.toArray();

    const encoder = new TextEncoder();
    const headerBytes = encoder.encode(JSON.stringify(effectiveHeader));
    const arrivalBytes = encoder.encode(JSON.stringify(arrivals));
    const markerBytes = encoder.encode(JSON.stringify(marks));
    const totalBytes =
      MAGIC.byteLength +
      4 +
      headerBytes.byteLength +
      4 +
      recs.length * RECORD_BYTES +
      4 +
      cps.length * CHECKPOINT_BYTES +
      4 +
      arrivalBytes.byteLength +
      4 +
      markerBytes.byteLength;

    const out = new Uint8Array(totalBytes);
    const dv = new DataView(out.buffer);
    let off = 0;

    out.set(MAGIC, off);
    off += MAGIC.byteLength;

    dv.setUint32(off, headerBytes.byteLength, true);
    off += 4;
    out.set(headerBytes, off);
    off += headerBytes.byteLength;

    dv.setUint32(off, recs.length, true);
    off += 4;
    for (const rec of recs) {
      dv.setUint32(off, rec.frame, true);
      dv.setUint8(off + 4, rec.slot);
      dv.setUint16(off + 5, rec.input.buttons, true);
      dv.setInt8(off + 7, rec.input.lx);
      dv.setInt8(off + 8, rec.input.ly);
      dv.setInt8(off + 9, rec.input.cx);
      dv.setInt8(off + 10, rec.input.cy);
      off += RECORD_BYTES;
    }

    dv.setUint32(off, cps.length, true);
    off += 4;
    for (const cp of cps) {
      dv.setUint32(off, cp.frame, true);
      dv.setUint32(off + 4, cp.rdramHash, true);
      dv.setUint32(off + 8, cp.cpuHash, true);
      off += CHECKPOINT_BYTES;
    }

    dv.setUint32(off, arrivalBytes.byteLength, true);
    off += 4;
    out.set(arrivalBytes, off);
    off += arrivalBytes.byteLength;

    dv.setUint32(off, markerBytes.byteLength, true);
    off += 4;
    out.set(markerBytes, off);

    return out;
  }
}

export function decodeKrec(bytes: Uint8Array): DecodedKrecFile {
  if (bytes.byteLength < MAGIC.byteLength + 16) {
    throw new Error('Truncated .knrec file');
  }
  const matchesMagic = (expected: Uint8Array): boolean => expected.every((b, idx) => bytes[idx] === b);
  if (!matchesMagic(KNREC_MAGIC) && !matchesMagic(LEGACY_KREC_MAGIC)) {
    throw new Error('Invalid .knrec magic header');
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
  if (off + arrivalLen > bytes.byteLength) {
    throw new Error('Truncated bytes in .krec v2 arrival samples');
  }
  const arrivalSamples = ArrivalSamplesSchema.parse(JSON.parse(decoder.decode(bytes.subarray(off, off + arrivalLen))));
  off += arrivalLen;
  if (header.lifecycle === 'training' && arrivalSamples.length === 0) {
    throw new Error('Decoded training .krec is missing required arrival samples (D15)');
  }
  let markers: KrecMarker[] = [];
  if (off < bytes.byteLength) {
    if (off + 4 > bytes.byteLength) {
      throw new Error('Truncated .krec v2 marker length');
    }
    const markerLen = dv.getUint32(off, true);
    off += 4;
    if (off + markerLen !== bytes.byteLength) {
      throw new Error('Truncated or trailing bytes in .krec v2 markers');
    }
    markers = MarkersSchema.parse(JSON.parse(decoder.decode(bytes.subarray(off, off + markerLen))));
  }

  return { header, records, checkpoints, arrivalSamples, markers };
}

export type KrecCompressionLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/**
 * Encodes a `.krec` v2 recording and compresses it with gzip (`fflate.gzipSync`).
 * Keeps uncompressed `KrecRecorder.encode()` fully intact for direct binary callers.
 */
export function encodeCompressedKrec(
  recorder: KrecRecorder,
  level: KrecCompressionLevel = 6,
  headerOverride?: KrecHeader,
): Uint8Array {
  const raw = recorder.encode(headerOverride);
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

  const combinedMode = decoded.header.checkpointHashMode === 'combined';
  const checkFrameCheckpoints = (frame: number): void => {
    const list = cpByFrame.get(frame);
    if (!list) return;
    const actual = core.getConfirmedHashes();
    for (const cp of list) {
      checkpointsChecked += 1;
      const matches = combinedMode
        ? (actual.rdramHash ^ actual.cpuHash) >>> 0 === cp.rdramHash >>> 0
        : actual.rdramHash === cp.rdramHash && actual.cpuHash === cp.cpuHash;
      if (!matches && firstMismatchFrame === null) {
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

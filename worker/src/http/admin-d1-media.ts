import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import type { SqlValue } from '../do/do-schema.ts';
import {
  ADMIN_MAX_LIMIT,
  asInt,
  asNullableString,
  isAllowedR2Key,
  isSafeR2Segment,
  parseJsonValue,
} from './admin-d1-shared.ts';

export interface AdminDesyncEventRow {
  readonly id?: number | null;
  readonly match_id?: string | null;
  readonly frame: number | null;
  readonly field?: string | null;
  readonly slot?: number | null;
  readonly trigger?: string | null;
  readonly vision_equal: boolean | null;
  readonly vision_confidence: string | null;
  readonly vision_verdict_json?: string | null;
  readonly replay_meta_json?: string | null;
  readonly created_at?: string | null;
  readonly captured_frame: number | null;
  readonly capture_slots: readonly number[];
}

export interface ScreenshotFrameShot {
  readonly id: number;
  readonly slot: number;
  readonly frame: number;
}

export interface ScreenshotFrameResult {
  readonly matchId: string;
  readonly frame: number | null;
  readonly previous_frame: number | null;
  readonly next_frame: number | null;
  readonly slots: readonly number[];
  readonly screenshots: readonly ScreenshotFrameShot[];
}

export interface ScreenshotBinaryResult {
  readonly bytes: Uint8Array;
  readonly contentType: 'image/jpeg' | 'image/png';
}

export interface VisionCaptureEvidence {
  readonly capturedFrame: number | null;
  readonly captureSlots: readonly number[];
}

export function extractVisionCaptureEvidence(
  hashesJsonRaw: SqlValue | undefined,
  rowFrame: number | null,
): VisionCaptureEvidence {
  const parsed = parseJsonValue(hashesJsonRaw);
  if (!Array.isArray(parsed) || parsed.length < 2 || rowFrame === null) {
    return { capturedFrame: null, captureSlots: [] };
  }
  const first = parsed[0];
  const second = parsed[1];
  if (typeof first !== 'object' || first === null || Array.isArray(first)) {
    return { capturedFrame: null, captureSlots: [] };
  }
  if (typeof second !== 'object' || second === null || Array.isArray(second)) {
    return { capturedFrame: null, captureSlots: [] };
  }
  const f1 = first['captured_frame'];
  const f2 = second['captured_frame'];
  const s1 = first['slot'];
  const s2 = second['slot'];
  if (
    typeof f1 !== 'number' ||
    !Number.isSafeInteger(f1) ||
    f1 < rowFrame ||
    typeof f2 !== 'number' ||
    !Number.isSafeInteger(f2) ||
    f2 !== f1
  ) {
    return { capturedFrame: null, captureSlots: [] };
  }
  if (
    typeof s1 !== 'number' ||
    !Number.isInteger(s1) ||
    s1 < 0 ||
    s1 >= 4 ||
    typeof s2 !== 'number' ||
    !Number.isInteger(s2) ||
    s2 < 0 ||
    s2 >= 4 ||
    s1 === s2
  ) {
    return { capturedFrame: null, captureSlots: [] };
  }
  return { capturedFrame: f1, captureSlots: [s1, s2] };
}

export function coerceVisionEqual(raw: SqlValue | undefined): boolean | null {
  if (raw === 1) return true;
  if (raw === 0) return false;
  return null;
}

export async function queryDesyncEvents(
  db: D1DatabaseLike,
  matchId: string,
  compact: boolean,
): Promise<readonly AdminDesyncEventRow[]> {
  const cols = compact
    ? 'frame, vision_equal, vision_confidence, hashes_json'
    : 'id, match_id, frame, field, slot, "trigger", vision_equal, vision_confidence, vision_verdict_json, replay_meta_json, hashes_json, created_at';
  const { results } = await db
    .prepare(`SELECT ${cols} FROM desync_events WHERE match_id = ? ORDER BY frame ASC LIMIT ?`)
    .bind(matchId, ADMIN_MAX_LIMIT)
    .all();

  const events: AdminDesyncEventRow[] = [];
  for (const row of results) {
    const frame = asInt(row['frame']);
    const evidence = extractVisionCaptureEvidence(row['hashes_json'], frame);
    const visionEqual = coerceVisionEqual(row['vision_equal']);
    const visionConfidence = asNullableString(row['vision_confidence']);
    if (compact) {
      events.push({
        frame,
        vision_equal: visionEqual,
        vision_confidence: visionConfidence,
        captured_frame: evidence.capturedFrame,
        capture_slots: evidence.captureSlots,
      });
    } else {
      events.push({
        id: asInt(row['id']),
        match_id: asNullableString(row['match_id']),
        frame,
        field: asNullableString(row['field']),
        slot: asInt(row['slot']),
        trigger: asNullableString(row['trigger']),
        vision_equal: visionEqual,
        vision_confidence: visionConfidence,
        vision_verdict_json: asNullableString(row['vision_verdict_json']),
        replay_meta_json: asNullableString(row['replay_meta_json']),
        created_at: asNullableString(row['created_at']),
        captured_frame: evidence.capturedFrame,
        capture_slots: evidence.captureSlots,
      });
    }
  }
  return events;
}

export async function queryScreenshotFrame(
  db: D1DatabaseLike,
  matchId: string,
  requestedFrame: number | null,
): Promise<ScreenshotFrameResult> {
  const slots = [0, 1, 2, 3] as const;
  const startCols: string[] = [];
  const startBinds: SqlValue[] = [];
  for (const s of slots) {
    startCols.push(
      `(SELECT frame FROM screenshots WHERE match_id = ? AND slot = ? AND frame >= 0 ORDER BY frame ASC LIMIT 1) AS first_${s}`,
    );
    startBinds.push(matchId, s);
  }
  const startsRes = await db
    .prepare(`SELECT ${startCols.join(', ')}`)
    .bind(...startBinds)
    .all();
  const startsRow = startsRes.results[0];
  const recordedSlots: number[] = [];
  let minStartFrame: number | null = null;
  if (startsRow) {
    for (const s of slots) {
      const f = asInt(startsRow[`first_${s}`]);
      if (f !== null) {
        recordedSlots.push(s);
        if (minStartFrame === null || f < minStartFrame) minStartFrame = f;
      }
    }
  }

  const targetFrame = requestedFrame === null && recordedSlots.length > 0 ? minStartFrame : requestedFrame;
  if (targetFrame === null || recordedSlots.length === 0) {
    return { matchId, frame: targetFrame, previous_frame: null, next_frame: null, slots: [], screenshots: [] };
  }

  const boundCols: string[] = [];
  const boundBinds: SqlValue[] = [];
  for (const s of recordedSlots) {
    boundCols.push(
      `(SELECT frame FROM screenshots WHERE match_id = ? AND slot = ? AND frame >= 0 AND frame < ? ORDER BY frame DESC LIMIT 1) AS prev_${s}`,
    );
    boundBinds.push(matchId, s, targetFrame);
  }
  for (const s of recordedSlots) {
    boundCols.push(
      `(SELECT frame FROM screenshots WHERE match_id = ? AND slot = ? AND frame >= 0 AND frame > ? ORDER BY frame ASC LIMIT 1) AS next_${s}`,
    );
    boundBinds.push(matchId, s, targetFrame);
  }
  const boundsRes = await db
    .prepare(`SELECT ${boundCols.join(', ')}`)
    .bind(...boundBinds)
    .all();
  const boundsRow = boundsRes.results[0];
  let previousFrame: number | null = null;
  let nextFrame: number | null = null;
  if (boundsRow) {
    for (const s of recordedSlots) {
      const p = asInt(boundsRow[`prev_${s}`]);
      if (p !== null && (previousFrame === null || p > previousFrame)) previousFrame = p;
      const n = asInt(boundsRow[`next_${s}`]);
      if (n !== null && (nextFrame === null || n < nextFrame)) nextFrame = n;
    }
  }

  const slotPlaceholders = recordedSlots.map(() => '?').join(', ');
  const shotsRes = await db
    .prepare(
      `SELECT slot, frame, MAX(id) AS id
       FROM screenshots
       WHERE match_id = ? AND slot IN (${slotPlaceholders}) AND frame = ?
       GROUP BY slot, frame
       ORDER BY slot ASC`,
    )
    .bind(matchId, ...recordedSlots, targetFrame)
    .all();

  const screenshots: ScreenshotFrameShot[] = [];
  for (const row of shotsRes.results) {
    const id = asInt(row['id']);
    const slot = asInt(row['slot']);
    const frame = asInt(row['frame']);
    if (id !== null && slot !== null && frame !== null) {
      screenshots.push({ id, slot, frame });
    }
  }

  return {
    matchId,
    frame: targetFrame,
    previous_frame: previousFrame,
    next_frame: nextFrame,
    slots: recordedSlots,
    screenshots,
  };
}

function detectImageContentType(bytes: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

export function normalizeScreenshotBlob(
  raw: SqlValue | readonly number[] | ArrayBuffer | undefined,
): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw.byteLength > 0 ? new Uint8Array(raw) : null;
  if (raw instanceof ArrayBuffer) return raw.byteLength > 0 ? new Uint8Array(raw) : null;
  if (Array.isArray(raw) && raw.length > 0) {
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      const b = raw[i];
      if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) return null;
      out[i] = b;
    }
    return out;
  }
  return null;
}

export async function queryScreenshotImage(
  db: D1DatabaseLike,
  screenshotId: number,
  krecBucket?: R2BucketLike,
): Promise<ScreenshotBinaryResult | null> {
  const { results } = await db
    .prepare('SELECT match_id, slot, frame, blob_key, data FROM screenshots WHERE id = ?')
    .bind(screenshotId)
    .all();
  const row = results[0];
  if (!row) return null;

  let bytes: Uint8Array | null = null;
  const blobKey = asNullableString(row['blob_key']);
  if (blobKey) {
    if (isAllowedR2Key(blobKey) && krecBucket) {
      const obj = await krecBucket.get(blobKey);
      if (obj?.arrayBuffer) {
        bytes = new Uint8Array(await obj.arrayBuffer());
      }
    }
  }

  const blobBytes = normalizeScreenshotBlob(row['data']);
  if ((!bytes || bytes.byteLength === 0) && blobBytes) {
    bytes = blobBytes;
  }

  if ((!bytes || bytes.byteLength === 0) && !blobKey && krecBucket) {
    const matchId = asNullableString(row['match_id']);
    const slot = asInt(row['slot']);
    const frame = asInt(row['frame']);
    if (matchId && isSafeR2Segment(matchId) && slot !== null && slot >= 0 && slot < 4 && frame !== null && frame >= 0) {
      const fallbackObj = await krecBucket.get(`matches/${matchId}/screenshots/${slot}-${frame}.jpg`);
      if (fallbackObj?.arrayBuffer) {
        bytes = new Uint8Array(await fallbackObj.arrayBuffer());
      }
    }
  }

  if (!bytes || bytes.byteLength === 0) return null;
  const contentType = detectImageContentType(bytes);
  if (contentType === null) return null;
  return { bytes, contentType };
}

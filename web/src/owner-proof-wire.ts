import { isPlainRecord, s, type WirePayload } from './wire.ts';

export const OWNER_PROOF_REQUEST = 'recovery-input-proof-request';
export const OWNER_PROOF_REPLY = 'recovery-input-proof-reply';
export const MAX_PROOF_IDS = 8;

const TARGET_SID_RE = /^[A-Za-z0-9_-]{1,96}$/;
export const TargetSid = s.string({ pattern: TARGET_SID_RE });
const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;

export type OwnerProofInput = readonly [number, number, number, number, number];
export type OwnerProofSample = readonly [number, OwnerProofInput];

export interface OwnerProofRequest {
  readonly type: typeof OWNER_PROOF_REQUEST;
  readonly targetSid: string;
  readonly token: string;
  readonly ids: readonly number[];
}

export interface OwnerProofReply {
  readonly type: typeof OWNER_PROOF_REPLY;
  readonly targetSid: string;
  readonly token: string;
  readonly samples: readonly OwnerProofSample[];
}

export type OwnerProofWire = OwnerProofRequest | OwnerProofReply;

const isIntIn = (value: WirePayload, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

const isId = (value: WirePayload): value is number => isIntIn(value, 0, 0x7fffffff);
const isButtons = (value: WirePayload): value is number => isIntIn(value, -0x80000000, 0x7fffffff);
const isAxis = (value: WirePayload): value is number => isIntIn(value, -128, 127);

const boundedIds = (ids: readonly number[]): boolean =>
  new Set(ids).size === ids.length && Math.max(...ids) - Math.min(...ids) < MAX_PROOF_IDS;

const parseInput = (value: WirePayload): OwnerProofInput | null => {
  if (!Array.isArray(value) || value.length !== 5) return null;
  const [b, a0, a1, a2, a3] = value;
  if (!isButtons(b) || !isAxis(a0) || !isAxis(a1) || !isAxis(a2) || !isAxis(a3)) return null;
  return [b, a0, a1, a2, a3];
};

const parseSample = (value: WirePayload): OwnerProofSample | null => {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [id, inputRaw] = value;
  if (!isId(id)) return null;
  const input = parseInput(inputRaw);
  return input ? [id, input] : null;
};

export function decodeOwnerProof(message: WirePayload): OwnerProofWire | null {
  if (!isPlainRecord(message)) return null;
  const type = message.type;
  const targetSid = message.targetSid;
  const token = message.token;
  if (typeof targetSid !== 'string' || !TARGET_SID_RE.test(targetSid)) return null;
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;

  if (type === OWNER_PROOF_REQUEST) {
    const rawIds = message.ids;
    if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > MAX_PROOF_IDS) return null;
    const ids: number[] = [];
    for (const raw of rawIds) {
      if (!isId(raw)) return null;
      ids.push(raw);
    }
    if (!boundedIds(ids)) return null;
    return { type: OWNER_PROOF_REQUEST, targetSid, token, ids };
  }

  if (type === OWNER_PROOF_REPLY) {
    const rawSamples = message.samples;
    if (!Array.isArray(rawSamples) || rawSamples.length < 1 || rawSamples.length > MAX_PROOF_IDS) return null;
    const samples: OwnerProofSample[] = [];
    const ids: number[] = [];
    for (const raw of rawSamples) {
      const sample = parseSample(raw);
      if (!sample) return null;
      samples.push(sample);
      ids.push(sample[0]);
    }
    if (!boundedIds(ids)) return null;
    return { type: OWNER_PROOF_REPLY, targetSid, token, samples };
  }

  return null;
}

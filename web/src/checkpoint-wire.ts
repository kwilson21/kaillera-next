import { TargetSid } from './owner-proof-wire.ts';
import { makeDecoder, s, type Infer, type WirePayload } from './wire.ts';

export const CHECKPOINT_CAP = 'checkpointRecoveryV1';
export const CHECKPOINT_MESSAGE = 'checkpoint-recovery';
export const JOURNAL_FRAMES = 2048;
export const BATCH_SIZE = 128;

const frame = s.int({ min: 0, max: 0x7fffffff });
const digest = s.string({ pattern: /^[0-9a-f]{64}$/ });
const token = s.string({ pattern: /^[a-zA-Z0-9_-]{1,96}$/ });
const axis = s.int({ min: -128, max: 127 });
const input = s.tuple([s.int({ min: -2147483648, max: 2147483647 }), axis, axis, axis, axis]);

const common = {
  type: s.literal(CHECKPOINT_MESSAGE),
  targetSid: TargetSid,
  match: token,
  epoch: frame,
  roster: digest,
};

const request = {
  id: token,
  request: frame,
  returning: s.int({ min: 1, max: 3 }),
  c: frame,
  r: frame,
  anchor: digest,
};

const body = s.union([
  s.struct({ ...common, op: s.literal('vote'), c: frame, parent: frame, seal: digest }),
  s.struct({ ...common, ...request, op: s.literal('freeze', 'frozen', 'abort', 'decision') }),
  s.struct({
    ...common,
    ...request,
    op: s.literal('journal'),
    owner: frame,
    start: frame,
    values: s.array(input, { minLength: 1, maxLength: BATCH_SIZE }),
  }),
  s.struct({
    ...common,
    ...request,
    op: s.literal('installed', 'release'),
    state: digest,
    history: digest,
  }),
  s.struct({ ...common, ...request, op: s.literal('ready'), state: digest, history: digest, value: input }),
]);

export type CheckpointWire = Infer<typeof body>;

const decode = makeDecoder(body);

export function decodeCheckpoint(raw: WirePayload): CheckpointWire | null {
  if (!raw || typeof raw !== 'object' || !('type' in raw) || raw.type !== CHECKPOINT_MESSAGE) return null;
  if ('values' in raw && (!Array.isArray(raw.values) || raw.values.length > BATCH_SIZE)) return null;
  const result = decode(raw);
  return result.ok ? result.value : null;
}

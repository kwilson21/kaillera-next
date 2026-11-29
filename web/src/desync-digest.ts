/**
 * The desync digest one peer sends another over the DataChannel: one hash
 * per game-state field for one frame, plus what the sender's last rollback
 * replay looked like. web/src/page/desync-detector.ts builds and compares
 * them; which fields get flagged is decided in desync-fields.ts.
 *
 * A digest arrives as JSON from another player's browser, so it is decoded
 * here before the detector reads it. One that does not fit is dropped: the
 * comparison indexes `hashes` by field id and the replay data is forwarded
 * to the server with a desync report, so neither may be whatever a peer
 * chose to send.
 */
import { flow, Option, Schema } from 'effect';
import { FIELD_COUNT } from './desync-fields.ts';

/** One hash per field id; at least `FIELD_COUNT` of them. */
const FieldHashes = Schema.Array(Schema.Finite).check(Schema.isMinLength(FIELD_COUNT));

/** The first frame of a replay where a field differed from the forward pass. */
const TrajectoryDivergence = Schema.Struct({
  offset: Schema.Int,
  absoluteFrame: Schema.Int,
  fieldId: Schema.Int,
  field: Schema.String,
  slot: Schema.NullOr(Schema.Int),
  replayHash: Schema.Finite,
  forwardHash: Schema.Finite,
});

/** The sender's last rollback replay: where it ran and the field hashes around it. */
const ReplayMeta = Schema.Struct({
  target: Schema.Int,
  final: Schema.Int,
  length: Schema.Int,
  pre: Schema.Array(Schema.Finite),
  post: Schema.Array(Schema.Finite),
  firstTrajectoryDivergence: Schema.NullOr(TrajectoryDivergence),
});

export const DesyncDigest = Schema.Struct({
  frame: Schema.Int,
  hashes: FieldHashes,
  replayMeta: Schema.optional(Schema.NullOr(ReplayMeta)),
});
export type DesyncDigest = typeof DesyncDigest.Type;

/** The digest in a received message, or null if the message is not one. */
export const decodeDesyncDigest = flow(Schema.decodeUnknownOption(DesyncDigest), Option.getOrNull);

export const PACKED_DIGEST_TYPE = 'digest-packed-v1';
const DIGEST_WORDS = 1 + FIELD_COUNT;
const REPLAY_HEADER_WORDS = 3;
const MAX_WORDS = DIGEST_WORDS + REPLAY_HEADER_WORDS + 2 * (1 + FIELD_COUNT);
const WORD_BYTES = 4;
const packedLength = (words: number) => 4 * Math.ceil((words * WORD_BYTES) / 3);
export const PackedDesyncDigest = Schema.Struct({
  type: Schema.Literal(PACKED_DIGEST_TYPE),
  data: Schema.String.check(
    Schema.isBetweenLength(packedLength(DIGEST_WORDS), packedLength(MAX_WORDS)),
    Schema.isPattern(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  ),
});
const readPacked = Schema.decodeUnknownOption(PackedDesyncDigest);
const isWord = (word: number) => Number.isInteger(word) && word >= 0 && word <= 0xffffffff;

const appendChanges = (words: number[], base: readonly number[], values: readonly number[]) => {
  const maskIndex = words.length;
  words.push(0);
  let mask = 0;
  values.forEach((value, i) => {
    if (value === base[i]) return;
    mask |= 1 << i;
    words.push(value);
  });
  words[maskIndex] = mask;
};

const readChanges = (words: readonly number[], offset: number, base: readonly number[]) => {
  const mask = words[offset];
  if (mask === undefined || mask >= 2 ** FIELD_COUNT) return null;
  const values = [];
  let end = offset + 1;
  for (let i = 0; i < FIELD_COUNT; i++) {
    const value = mask & (1 << i) ? words[end++] : base[i];
    if (value === undefined) return null;
    values.push(value);
  }
  return { values, end };
};

// Replay pre hashes use the digest as their base. Post hashes use pre.
// Both masks are local to the packet so a previous digest is never needed.
export const encodePackedDesyncDigest = ({ frame, hashes, replayMeta }: DesyncDigest): string | null => {
  if (hashes.length !== FIELD_COUNT) return null;
  if (
    replayMeta &&
    (replayMeta.firstTrajectoryDivergence !== null ||
      replayMeta.pre.length !== FIELD_COUNT ||
      replayMeta.post.length !== FIELD_COUNT)
  )
    return null;
  const words = [frame, ...hashes];
  if (replayMeta) {
    words.push(replayMeta.target, replayMeta.final, replayMeta.length);
    appendChanges(words, hashes, replayMeta.pre);
    appendChanges(words, replayMeta.pre, replayMeta.post);
  }
  if (!words.every(isWord)) return null;
  const view = new DataView(new ArrayBuffer(words.length * WORD_BYTES));
  words.forEach((word, i) => view.setUint32(i * WORD_BYTES, word, true));
  return JSON.stringify({ type: PACKED_DIGEST_TYPE, data: btoa(String.fromCharCode(...new Uint8Array(view.buffer))) });
};

export const decodePackedDesyncDigest = (message: unknown): DesyncDigest | null => {
  const packed = Option.getOrNull(readPacked(message));
  if (!packed) return null;
  const bytes = Uint8Array.from(atob(packed.data), (char) => char.charCodeAt(0));
  if (bytes.length < DIGEST_WORDS * WORD_BYTES || bytes.length % WORD_BYTES !== 0) return null;
  const view = new DataView(bytes.buffer);
  const words = Array.from({ length: bytes.length / WORD_BYTES }, (_, i) => view.getUint32(i * WORD_BYTES, true));
  const frame = words[0]!;
  const hashes = words.slice(1, DIGEST_WORDS);
  if (words.length === DIGEST_WORDS) return { frame, hashes, replayMeta: null };
  const pre = readChanges(words, DIGEST_WORDS + REPLAY_HEADER_WORDS, hashes);
  if (!pre) return null;
  const post = readChanges(words, pre.end, pre.values);
  if (!post || post.end !== words.length) return null;
  return {
    frame,
    hashes,
    replayMeta: {
      target: words[DIGEST_WORDS]!,
      final: words[DIGEST_WORDS + 1]!,
      length: words[DIGEST_WORDS + 2]!,
      pre: pre.values,
      post: post.values,
      firstTrajectoryDivergence: null,
    },
  };
};

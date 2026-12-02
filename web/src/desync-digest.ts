/**
 * The desync digest one peer sends another over the DataChannel: one hash
 * per game-state field for one frame, plus what the sender's last rollback
 * replay looked like. web/src/page/desync-detector.ts builds and compares
 * them; which fields get flagged is decided in desync-fields.ts.
 */
import { FIELD_COUNT } from './desync-fields.ts';
import { makeOptionDecoder, s, type Infer } from './wire.ts';

/** One hash per field id; at least `FIELD_COUNT` of them. */
const FieldHashes = s.array(s.finite(), { minLength: FIELD_COUNT });

/** The first frame of a replay where a field differed from the forward pass. */
const TrajectoryDivergence = s.struct({
  offset: s.int(),
  absoluteFrame: s.int(),
  fieldId: s.int(),
  field: s.string(),
  slot: s.nullOr(s.int()),
  replayHash: s.finite(),
  forwardHash: s.finite(),
});

/** The sender's last rollback replay: where it ran and the field hashes around it. */
const ReplayMeta = s.struct({
  target: s.int(),
  final: s.int(),
  length: s.int(),
  pre: s.array(s.finite()),
  post: s.array(s.finite()),
  firstTrajectoryDivergence: s.nullOr(TrajectoryDivergence),
});

export const DesyncDigest = s.struct({
  frame: s.int(),
  hashes: FieldHashes,
  replayMeta: s.optional(s.nullOr(ReplayMeta)),
});
export type DesyncDigest = Infer<typeof DesyncDigest>;

/** The digest in a received message, or null if the message is not one. */
export const decodeDesyncDigest = makeOptionDecoder(DesyncDigest);

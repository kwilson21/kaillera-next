/**
 * The input wire format: how one player's N64 input travels over a WebRTC
 * DataChannel, and how the other side reads it back.
 *
 * A packet is a sequence of 32-bit signed integers ("words") in the sender's
 * native byte order (an `Int32Array` buffer; little-endian on every platform
 * the site runs on):
 *
 *   header, 6 words (24 bytes)
 *     0  frame      the frame this input is for
 *     1  buttons    button bitmask (bits 0-23 are N64 buttons and C directions)
 *     2  lstick     left stick: x in the low 16 bits, y in the high 16 bits
 *     3  cstick     C stick, packed the same way
 *     4  ackFrame   the highest frame received from the peer, -1 for none
 *     5  redCount   full-width record count, -1 for compact history, -2 for repeated history
 *   then redCount records of 4 words (16 bytes) each
 *     0  delta      header frame minus this record's frame
 *     1  buttons
 *     2  lstick
 *     3  cstick
 *
 * A stick axis is a 16-bit two's-complement integer (gameplay uses -83..83).
 * The redundancy records repeat the sender's last few frames so one lost
 * packet does not cost an input; receivers dedupe them by frame.
 * Compact history uses two words per record: a frame delta in the high
 * byte and the 24-bit button mask in the low bits of the first word,
 * then four signed stick bytes in lx, ly, cx, cy order from low to high.
 * Repeated history starts with the record count and a bit mask of changes,
 * followed by compact button and stick words for the changed inputs. The
 * records describe consecutive frames, starting just before the header.
 * Receivers that only know the full-width format still read the header
 * because a negative count carries no records in that format.
 *
 * Decoders also accept the two older packet shapes: 4 words (no ackFrame, read
 * as -1) and 5 words (no redundancy). A redCount larger than the packet holds
 * is cut off at the last whole record.
 *
 * The file has two layers. The word layer (`encodeWords`, `decodeWords` and
 * the functions they use) is integer arithmetic and is verified with
 * LemmaScript (Dafny backend; see LemmaScript-files.txt): `decodeOfEncode`
 * carries the proof that decoding an encoded packet gives back the frame,
 * buttons, sticks, ackFrame and every redundancy record, for every input
 * whose values fit the format. The byte layer (`encodeInput`, `decodeInput`)
 * is not verified: it wraps values into range with the same integer
 * conversions the previous plain-JavaScript code used, calls the word layer,
 * and copies words to and from an `Int32Array`. tests/ts/input-wire.test.ts
 * checks that layer against vectors captured from the previous code.
 */

/** One frame of one player's input. */
export interface WireInput {
  buttons: number;
  lx: number;
  ly: number;
  cx: number;
  cy: number;
}

/** An input together with the frame it is for: one redundancy record. */
export interface FrameInput {
  frame: number;
  buttons: number;
  lx: number;
  ly: number;
  cx: number;
  cy: number;
}

/** A decoded packet, at the word layer. */
export interface DecodedWords {
  frame: number;
  buttons: number;
  lx: number;
  ly: number;
  cx: number;
  cy: number;
  ackFrame: number;
  redundant: FrameInput[];
}

export function isInt32(v: number): boolean {
  return -2147483648 <= v && v <= 2147483647;
}

export function isInt16(v: number): boolean {
  return -32768 <= v && v <= 32767;
}

/** The y axis of a packed stick word: its high 16 bits, signed. */
export function unpackY(word: number): number {
  return Math.floor(word / 65536);
}

/** The x axis of a packed stick word: its low 16 bits, signed. */
export function unpackX(word: number): number {
  const low = word - Math.floor(word / 65536) * 65536;
  return low >= 32768 ? low - 65536 : low;
}

/** Two stick axes as one word: x in the low 16 bits, y in the high 16. */
export function packStick(x: number, y: number): number {
  return (x < 0 ? x + 65536 : x) + y * 65536;
}

/** Every field of the input fits its place in the packet. */
export function validInput(input: WireInput): boolean {
  return isInt32(input.buttons) && isInt16(input.lx) && isInt16(input.ly) && isInt16(input.cx) && isInt16(input.cy);
}

/** Every field of the record fits its place in a packet for `frame`. */
export function validRecord(frame: number, r: FrameInput): boolean {
  return (
    isInt32(frame - r.frame) && isInt32(r.buttons) && isInt16(r.lx) && isInt16(r.ly) && isInt16(r.cx) && isInt16(r.cy)
  );
}

/** The two inputs press the same buttons and hold the sticks in the same place. */
export function inputEqual(a: WireInput, b: WireInput): boolean {
  return a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly && a.cx === b.cx && a.cy === b.cy;
}

export function sameRecord(a: FrameInput, b: FrameInput): boolean {
  return (
    a.frame === b.frame && a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly && a.cx === b.cx && a.cy === b.cy
  );
}

/** The redundancy record whose four words start at `base`. */
export function recordAt(words: number[], base: number): FrameInput {
  return {
    frame: words[0]! - words[base]!,
    buttons: words[base + 1]!,
    lx: unpackX(words[base + 2]!),
    ly: unpackY(words[base + 2]!),
    cx: unpackX(words[base + 3]!),
    cy: unpackY(words[base + 3]!),
  };
}

/**
 * The words of a packet. Every word is a 32-bit signed integer, so an
 * `Int32Array` holds the result unchanged.
 */
export function encodeWords(frame: number, input: WireInput, ackFrame: number, redundant: FrameInput[]): number[] {
  const lstick = packStick(input.lx, input.ly);
  const cstick = packStick(input.cx, input.cy);
  const words: number[] = [frame, input.buttons, lstick, cstick, ackFrame, redundant.length];
  let i = 0;
  while (i < redundant.length) {
    const r = redundant[i]!;
    const rl = packStick(r.lx, r.ly);
    const rc = packStick(r.cx, r.cy);
    words.push(frame - r.frame, r.buttons, rl, rc);
    i = i + 1;
  }
  return words;
}

/**
 * Read a packet of at least six words. Records are read while redCount and
 * the packet length both allow another whole one.
 */
export function decodeWords(words: number[]): DecodedWords {
  const count = words[5]!;
  const redundant: FrameInput[] = [];
  let i = 0;
  while (i < count && 6 + 4 * i + 4 <= words.length) {
    const record = recordAt(words, 6 + 4 * i);
    redundant.push(record);
    i = i + 1;
  }
  return {
    frame: words[0]!,
    buttons: words[1]!,
    lx: unpackX(words[2]!),
    ly: unpackY(words[2]!),
    cx: unpackX(words[3]!),
    cy: unpackY(words[3]!),
    ackFrame: words[4]!,
    redundant,
  };
}

/**
 * Decoding an encoded packet gives back what was encoded. This function is
 * the statement of the round trip; its contract is what the verifier checks.
 */
export function decodeOfEncode(
  frame: number,
  input: WireInput,
  ackFrame: number,
  redundant: FrameInput[],
): DecodedWords {
  const words = encodeWords(frame, input, ackFrame, redundant);
  const decoded = decodeWords(words);
  return decoded;
}

// ── Byte layer (not verified) ────────────────────────────────────────────

/** A decoded packet as the engines read it. */
export interface DecodedInput extends WireInput {
  frame: number;
  ackFrame: number;
  /** Present only when the packet says it carries redundancy records. */
  redundant?: FrameInput[];
}

/**
 * What a buffer of fewer than four words decodes to. No encoder sends one;
 * the fields its missing words would have filled are `undefined`, as they
 * were in the plain-JavaScript decoder, and the engine drops the packet
 * because its frame is not a number.
 */
export interface ShortPacket {
  frame: number | undefined;
  buttons: number | undefined;
  lx: number;
  ly: number;
  cx: number;
  cy: number;
  ackFrame: number;
}

// The integer conversions an `Int32Array` store and the old `x & 0xffff`
// stick packing applied to whatever they were given. Applying them here
// first puts every value in the range the word layer requires, and leaves
// the bytes exactly as the previous code produced them for any argument.
const toInt32 = (v: number): number => v | 0;
const toInt16 = (v: number): number => (v << 16) >> 16;
//@ skip
const toInt8 = (v: number): number => (v << 24) >> 24;
//@ skip
const COMPACT_HISTORY = -1;
//@ skip
const REPEATED_HISTORY = -2;
//@ skip
const REPEATED_HISTORY_LIMIT = 16;
//@ skip
export const REPEATED_INPUT_HISTORY_CAP = 'repeatInputHistoryV1';

//@ skip
const packCompactSticks = (input: WireInput): number =>
  (input.lx & 0xff) | ((input.ly & 0xff) << 8) | ((input.cx & 0xff) << 16) | (input.cy << 24);

//@ skip
function compactInputFits(input: WireInput): boolean {
  return (
    input.buttons === (input.buttons & 0xffffff) &&
    input.lx === toInt8(input.lx) &&
    input.ly === toInt8(input.ly) &&
    input.cx === toInt8(input.cx) &&
    input.cy === toInt8(input.cy)
  );
}

//@ skip
function encodeCompactHistory(
  frame: number,
  input: WireInput,
  ackFrame: number,
  history: readonly FrameInput[],
): number[] | null {
  const words = encodeWords(frame, input, ackFrame, []);
  words[5] = COMPACT_HISTORY;
  for (const r of history) {
    const delta = frame - r.frame;
    if (!Number.isInteger(delta) || delta <= 0 || delta > 255 || r.frame < 0 || !compactInputFits(r)) return null;
    words.push((delta << 24) | r.buttons, packCompactSticks(r));
  }
  return words;
}

//@ skip
function encodeRepeatedHistory(compact: number[], current: WireInput): number[] {
  const count = (compact.length - 6) / 2;
  if (count > REPEATED_HISTORY_LIMIT || !compactInputFits(current)) return compact;
  const words = compact.slice(0, 6);
  words[5] = REPEATED_HISTORY;
  words.push(0);
  let changes = 0;
  let buttons = current.buttons;
  let sticks = packCompactSticks(current);
  for (let i = 0; i < count; i++) {
    const at = compact.length - 2 - 2 * i;
    const deltaAndButtons = compact[at]!;
    if (deltaAndButtons >>> 24 !== i + 1) return compact;
    const nextButtons = deltaAndButtons & 0xffffff;
    const nextSticks = compact[at + 1]!;
    if (nextButtons === buttons && nextSticks === sticks) continue;
    changes |= 1 << i;
    words.push(nextButtons, nextSticks);
    buttons = nextButtons;
    sticks = nextSticks;
  }
  words[6] = (count << 16) | changes;
  return words.length < compact.length ? words : compact;
}

/**
 * Encode one input packet. `redundantFrames` are earlier frames of the same
 * player to repeat in the packet.
 */
export function encodeInput(
  frame: number,
  input: WireInput,
  ackFrame: number = -1,
  redundantFrames: readonly FrameInput[] | null = null,
  compactHistory: boolean | 'repeat' = false,
): Int32Array<ArrayBuffer> {
  const headerFrame = toInt32(frame);
  const wireInput = {
    buttons: toInt32(input.buttons),
    lx: toInt16(input.lx),
    ly: toInt16(input.ly),
    cx: toInt16(input.cx),
    cy: toInt16(input.cy),
  };
  const wireAck = toInt32(ackFrame);
  if (compactHistory && frame === headerFrame && redundantFrames?.length) {
    const compact = encodeCompactHistory(headerFrame, wireInput, wireAck, redundantFrames);
    if (compact) {
      const words = compactHistory === 'repeat' ? encodeRepeatedHistory(compact, wireInput) : compact;
      return new Int32Array(words);
    }
  }
  const redundant: FrameInput[] = [];
  if (redundantFrames) {
    for (const r of redundantFrames) {
      redundant.push({
        // The word written is int32(frame - r.frame), from the values as
        // given; this is the record frame that makes the word layer write it.
        frame: headerFrame - toInt32(frame - r.frame),
        buttons: toInt32(r.buttons),
        lx: toInt16(r.lx),
        ly: toInt16(r.ly),
        cx: toInt16(r.cx),
        cy: toInt16(r.cy),
      });
    }
  }
  const words = encodeWords(headerFrame, wireInput, wireAck, redundant);
  return new Int32Array(words);
}

/**
 * Decode one input packet from the `ArrayBuffer` a DataChannel delivered.
 * Throws a `RangeError` if its length is not a whole number of words.
 */
export function decodeInput(buf: ArrayBuffer): DecodedInput | ShortPacket {
  const arr = new Int32Array(buf);
  const count = arr[5];
  if (count !== undefined && count > 0) return decodeWords(Array.from(arr));

  const frame = arr[0];
  const buttons = arr[1];
  const lstick = arr[2] ?? 0;
  const cstick = arr[3] ?? 0;
  const lx = unpackX(lstick);
  const ly = unpackY(lstick);
  const cx = unpackX(cstick);
  const cy = unpackY(cstick);
  const ackFrame = arr[4] ?? -1;
  if (count === REPEATED_HISTORY && frame !== undefined && buttons !== undefined) {
    const current = { frame, buttons, lx, ly, cx, cy, ackFrame };
    const redundant = decodeRepeatedHistory(arr, current);
    return redundant ? { ...current, redundant } : current;
  }
  if (count !== COMPACT_HISTORY || frame === undefined || buttons === undefined) {
    return { frame, buttons, lx, ly, cx, cy, ackFrame };
  }

  const redundant: FrameInput[] = [];
  for (let base = 6; base < arr.length; base += 2) {
    const deltaAndButtons = arr[base];
    const sticks = arr[base + 1];
    if (deltaAndButtons === undefined || sticks === undefined) break;
    const delta = deltaAndButtons >>> 24;
    if (delta === 0 || delta > frame) continue;
    redundant.push({
      frame: frame - delta,
      buttons: deltaAndButtons & 0xffffff,
      lx: toInt8(sticks),
      ly: toInt8(sticks >>> 8),
      cx: toInt8(sticks >>> 16),
      cy: sticks >> 24,
    });
  }
  return { frame, buttons, lx, ly, cx, cy, ackFrame, redundant };
}

//@ skip
function decodeRepeatedHistory(arr: Int32Array, current: DecodedInput): FrameInput[] | null {
  const metadata = arr[6];
  if (metadata === undefined || !compactInputFits(current)) return null;
  const count = metadata >>> 16;
  const changes = metadata & 0xffff;
  if (count === 0 || count > REPEATED_HISTORY_LIMIT || count > current.frame || changes >>> count !== 0) return null;
  const history: FrameInput[] = [];
  let at = 7;
  let buttons = current.buttons;
  let sticks = packCompactSticks(current);
  for (let i = 0; i < count; i++) {
    if (changes & (1 << i)) {
      const nextButtons = arr[at++];
      const nextSticks = arr[at++];
      if (nextButtons === undefined || nextSticks === undefined || nextButtons !== (nextButtons & 0xffffff)) {
        return null;
      }
      buttons = nextButtons;
      sticks = nextSticks;
    }
    history.push({
      frame: current.frame - i - 1,
      buttons,
      lx: toInt8(sticks),
      ly: toInt8(sticks >>> 8),
      cx: toInt8(sticks >>> 16),
      cy: sticks >> 24,
    });
  }
  return at === arr.length ? history.reverse() : null;
}

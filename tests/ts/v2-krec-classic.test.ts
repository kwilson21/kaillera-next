import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KrecHeader } from '../../shared/protocol/krec-schemas.ts';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import {
  encodeRmgkKrec,
  m64pButtonsToN64Input,
  n64InputToM64pButtons,
  parseRmgkKrec,
} from '../../web/play/krec-classic.ts';
import { decodeKrec, KNREC_MAGIC, KrecRecorder, LEGACY_KREC_MAGIC } from '../../web/play/krec-v2.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function makeHeader(over: Partial<KrecHeader> = {}): KrecHeader {
  return {
    schemaVersion: 2,
    lifecycle: 'diagnostics',
    matchId: 'M-KNREC-1',
    attemptId: 1,
    coreBuildId: SHA_A,
    romSha256: SHA_B,
    sessionSaveHash: null,
    delay: 2,
    playerCount: 2,
    coldBoot: true,
    allPlayersConsented: false,
    checkpointHashMode: 'combined',
    createdAtIso: '2026-12-16T00:00:00Z',
    ...over,
  };
}

describe('RMG-K classic KRC1 .krec codec & .knrec transition', () => {
  it('maps every N64 button bit, L-stick Y-axis sign Invert, and C-stick axes to Mupen64Plus BUTTONS', () => {
    const sample = { buttons: 0x1cfb, lx: -45, ly: -83, cx: -83, cy: 83 };
    const word = n64InputToM64pButtons(sample);
    assert.equal(word & 0xff, 0xff); // R/L/D/U dpad + Start + Z + B + A all set
    assert.equal((word >>> 8) & 0x3f, 0x35); // R_CBUTTON + D_CBUTTON + R_TRIG + L_TRIG
    assert.equal((word << 8) >> 24, -45); // X_AXIS
    assert.equal(word >> 24, 83); // Y_AXIS negated from -83 -> +83 (N64 Y-up)
    const round = m64pButtonsToN64Input(word);
    assert.deepEqual(round, sample);
  });

  it('encodes & parses KRC1 header, 0x16 save bytes, 0x12 per-frame inputs, and RMGKMETA trailer', () => {
    const saveBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const bin = encodeRmgkKrec({
      appName: 'Kaillera-Next v2',
      gameName: 'Smash Remix 2.0.1',
      timestampSec: 1_700_000_000,
      playerNumber: 1,
      numPlayers: 2,
      playerNames: ['Alice', 'Bob'],
      sessionSaveBytes: saveBytes,
      records: [
        { frame: 0, slot: 0, input: { buttons: 0x0001, lx: 50, ly: -40, cx: 0, cy: 0 } },
        { frame: 0, slot: 1, input: { buttons: 0x1000, lx: -12, ly: 20, cx: 83, cy: 0 } },
        { frame: 2, slot: 0, input: { buttons: 0x0008, lx: 0, ly: 0, cx: 0, cy: -83 } },
      ],
      metadata: { matchId: 'M-1', attemptId: 3, romSha256: SHA_B },
    });

    assert.equal(new TextDecoder().decode(bin.subarray(0, 4)), 'KRC1');
    const parsed = parseRmgkKrec(bin);
    assert.equal(parsed.magic, 'KRC1');
    assert.equal(parsed.appName, 'Kaillera-Next v2');
    assert.equal(parsed.gameName, 'Smash Remix 2.0.1');
    assert.equal(parsed.timestampSec, 1_700_000_000);
    assert.equal(parsed.playerNumber, 1);
    assert.equal(parsed.numPlayers, 2);
    assert.deepEqual(parsed.playerNames, ['Alice', 'Bob', '', '']);
    assert.deepEqual(parsed.saveData, saveBytes);
    assert.equal(parsed.frames.length, 3);
    assert.deepEqual(parsed.frames[0]?.[0], { buttons: 0x0001, lx: 50, ly: -40, cx: 0, cy: 0 });
    assert.deepEqual(parsed.frames[0]?.[1], { buttons: 0x1000, lx: -12, ly: 20, cx: 83, cy: 0 });
    assert.deepEqual(parsed.frames[1]?.[0], NEUTRAL_INPUT);
    assert.deepEqual(parsed.frames[2]?.[0], { buttons: 0x0008, lx: 0, ly: 0, cx: 0, cy: -83 });
    assert.deepEqual(JSON.parse(parsed.metadataJson ?? '{}'), { matchId: 'M-1', attemptId: 3, romSha256: SHA_B });
  });

  it('parses legacy KRC0 272-byte recordings including chat (0x08) and port drop (0x14) events', () => {
    const krc0 = new Uint8Array(272 + 12 + 10 + 13);
    const dv = new DataView(krc0.buffer);
    const enc = new TextEncoder();
    krc0.set(enc.encode('KRC0'), 0);
    krc0.set(enc.encode('Project64K'), 4);
    krc0.set(enc.encode('Super Smash Bros.'), 132);
    dv.setUint32(260, 123456, true);
    dv.setInt32(264, 1, true);
    dv.setInt32(268, 1, true);

    let off = 272;
    krc0[off] = 0x08;
    krc0.set(enc.encode('P1\0hi!\0'), off + 1);
    off += 8;
    krc0[off] = 0x12;
    dv.setUint16(off + 1, 4, true);
    dv.setUint32(off + 3, n64InputToM64pButtons({ buttons: 0x0001, lx: 10, ly: -5, cx: 0, cy: 0 }), true);
    off += 7;
    krc0[off] = 0x14;
    krc0.set(enc.encode('P2\0'), off + 1);
    dv.setInt32(off + 4, 2, true);

    const parsed = parseRmgkKrec(krc0);
    assert.equal(parsed.magic, 'KRC0');
    assert.equal(parsed.playerNames.length, 0);
    assert.equal(parsed.chats[0]?.message, 'hi!');
    assert.deepEqual(parsed.frames[0]?.[0], { buttons: 0x0001, lx: 10, ly: -5, cx: 0, cy: 0 });
    assert.deepEqual(parsed.portChanges[0], { frame: 1, nick: 'P2', playerNumber: 2 });
  });

  it('writes KNREC\\0\\0\\x02 in encodeKrec and still decodes legacy KREC2\\0\\0\\x02 payloads', () => {
    const rec = new KrecRecorder(makeHeader());
    rec.recordInput(0, 0, { buttons: 1, lx: 2, ly: 3, cx: 0, cy: 0 });
    const raw = rec.encode();
    assert.deepEqual(raw.subarray(0, 8), KNREC_MAGIC);
    assert.equal(decodeKrec(raw).records.length, 1);

    const legacyCopy = new Uint8Array(raw);
    legacyCopy.set(LEGACY_KREC_MAGIC, 0);
    assert.equal(decodeKrec(legacyCopy).records.length, 1);
  });
});

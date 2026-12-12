import assert from 'node:assert/strict';
import test from 'node:test';
import { REDUNDANCY_K, WIRE_VERSION } from '../../shared/constants.ts';
import { decodeInputPacket, encodeInputPacket, type N64Input } from '../../shared/protocol/wire-codec.ts';

test('wire-codec literal byte fixture: single RLE run with extrema axes and max buttons', () => {
  const extreme: N64Input = { buttons: 0xffff, lx: -128, ly: 127, cx: -128, cy: 127 };
  const encoded = encodeInputPacket({
    version: WIRE_VERSION,
    attemptId: 0x01020304,
    slot: 3,
    startFrame: 0x00000100,
    ackFrame: 0x000000f0,
    frames: [extreme, extreme, extreme, extreme],
  });

  // Exact literal byte expectation: 16B header + 1x 7B RLE run = 23 bytes
  assert.deepEqual(
    [...encoded],
    [
      0x4b,
      0x4e, // 'KN'
      0x02, // wireVersion = 2
      (3 & 0x03) | (4 << 2), // slot=3, count=4
      0x01,
      0x02,
      0x03,
      0x04, // attemptId
      0x00,
      0x00,
      0x01,
      0x00, // startFrame = 256
      0x00,
      0x00,
      0x00,
      0xf0, // ackFrame = 240
      0x04, // runLen = 4
      0xff,
      0xff, // buttons = 0xffff
      0x80, // lx = -128
      0x7f, // ly = +127
      0x80, // cx = -128
      0x7f, // cy = +127
    ],
  );

  const decoded = decodeInputPacket(encoded);
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(decoded.packet.slot, 3);
    assert.equal(decoded.packet.attemptId, 0x01020304);
    assert.equal(decoded.packet.startFrame, 256);
    assert.equal(decoded.packet.ackFrame, 240);
    assert.equal(decoded.packet.frames.length, 4);
    assert.deepEqual(decoded.packet.frames[0], extreme);
    assert.deepEqual(decoded.packet.frames[3], extreme);
  }
});

test('wire-codec multi-player REDUNDANCY_K=8 round-trip across all 4 slots', () => {
  for (let slot = 0; slot < 4; slot += 1) {
    const frames: N64Input[] = [];
    for (let i = 0; i < REDUNDANCY_K; i += 1) {
      frames.push({
        buttons: (slot << 12) | i,
        lx: i % 2 === 0 ? -128 : 127,
        ly: i % 3 === 0 ? 64 : -64,
        cx: 0,
        cy: i - 4,
      });
    }
    const bytes = encodeInputPacket({
      version: WIRE_VERSION,
      attemptId: 42,
      slot,
      startFrame: 1200,
      ackFrame: -1,
      frames,
    });
    const decoded = decodeInputPacket(bytes);
    assert.equal(decoded.ok, true);
    if (decoded.ok) {
      assert.equal(decoded.packet.slot, slot);
      assert.equal(decoded.packet.ackFrame, -1);
      assert.deepEqual(decoded.packet.frames, frames);
    }
  }
});

test('wire-codec bounded decode failures on truncation, bad magic, bad version, and RLE overflow', () => {
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x4b, 0x4e])), { ok: false, code: 'truncated_header' });

  const badMagic = new Uint8Array(23);
  badMagic[0] = 0x00;
  assert.deepEqual(decodeInputPacket(badMagic), { ok: false, code: 'bad_magic' });

  const badVersion = encodeInputPacket({
    version: WIRE_VERSION,
    attemptId: 1,
    slot: 0,
    startFrame: 1,
    ackFrame: 0,
    frames: [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }],
  });
  badVersion[2] = 99;
  assert.deepEqual(decodeInputPacket(badVersion), { ok: false, code: 'unsupported_version' });

  const truncatedBody = badVersion.slice(0, 20);
  truncatedBody[2] = WIRE_VERSION;
  assert.deepEqual(decodeInputPacket(truncatedBody), { ok: false, code: 'truncated_body' });

  const rleOverflow = encodeInputPacket({
    version: WIRE_VERSION,
    attemptId: 1,
    slot: 0,
    startFrame: 1,
    ackFrame: 0,
    frames: [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }],
  });
  rleOverflow[16] = 5; // claims 5 frames when header says count=1
  assert.deepEqual(decodeInputPacket(rleOverflow), { ok: false, code: 'rle_overflow' });
});

test('wire-codec resyncGen 0..3 round-trip', () => {
  const b = { version: WIRE_VERSION, attemptId: 8, slot: 1, startFrame: 5, ackFrame: 2 };
  const frames = [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }];
  for (const resyncGen of [0, 1, 2, 3]) {
    const dec = decodeInputPacket(encodeInputPacket({ ...b, frames, resyncGen }));
    assert.equal(dec.ok ? dec.packet.resyncGen : -1, resyncGen || undefined);
  }
});

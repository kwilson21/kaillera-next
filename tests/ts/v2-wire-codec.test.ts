import assert from 'node:assert/strict';
import test from 'node:test';
import { INPUT_WIRE_VERSION, REDUNDANCY_K } from '../../shared/constants.ts';
import {
  createInputDecodeContext,
  decodeInputPacket,
  encodeInputPacket,
  NEUTRAL_INPUT,
  peekInputSlot,
  type N64Input,
} from '../../shared/protocol/wire-codec.ts';

test('wire-codec v3 literal byte fixture: 3B shortNeutral form', () => {
  const encoded = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 0x1234567a,
    slot: 2,
    startFrame: 42,
    ackFrame: 37,
    frames: [NEUTRAL_INPUT],
    resyncGen: 3,
  });

  // Byte 0: [ver=3 (011) | slot=2 (10) | resyncGen=3 (11) | shortNeutral=1] = 0b0111_0111 = 0x77
  // Byte 1: [attemptTag4=0xa | ackDelta4=5] = 0xa5
  // Byte 2: startFrameLow8 = 42 (0x2a)
  assert.deepEqual([...encoded], [0x77, 0xa5, 0x2a]);
  assert.equal(peekInputSlot(encoded), 2);

  const decoded = decodeInputPacket(encoded);
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(decoded.packet.version, INPUT_WIRE_VERSION);
    assert.equal(decoded.packet.slot, 2);
    assert.equal(decoded.packet.resyncGen, 3);
    assert.equal(decoded.packet.attemptId, 0x0a);
    assert.equal(decoded.packet.startFrame, 42);
    assert.equal(decoded.packet.ackFrame, 37);
    assert.deepEqual(decoded.packet.frames, [NEUTRAL_INPUT]);
  }
});

test('wire-codec v3 literal byte fixture: compact1f non-neutral (6B) and 5B Form 2', () => {
  const stickOnly: N64Input = { buttons: 0, lx: -83, ly: 83, cx: 0, cy: 0 };
  const compact = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 0x15,
    slot: 1,
    startFrame: 120,
    ackFrame: 115,
    frames: [stickOnly],
  });
  // Byte 0: [ver=3 | slot=1 | resyncGen=0 | compact1f=1] = 0x69
  // Byte 1: [attemptTag4=5 | ackDelta4=5] = 0x55
  // Byte 2: startFrameLow8 = 120 (0x78)
  // Byte 3: fieldMask = 0x0c (lx + ly), Byte 4..5: -83 (0xad), 83 (0x53)
  assert.deepEqual([...compact], [0x69, 0x55, 0x78, 0x0c, 0xad, 0x53]);
  assert.equal(peekInputSlot(compact), 1);
  const decodedCompact = decodeInputPacket(compact);
  assert.equal(decodedCompact.ok, true);
  if (decodedCompact.ok) {
    assert.equal(decodedCompact.packet.ackFrame, 115);
    assert.deepEqual(decodedCompact.packet.frames, [stickOnly]);
  }

  const single = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 0x15,
    slot: 1,
    startFrame: 120,
    ackFrame: -1,
    frames: [stickOnly],
  });

  // Byte 0: [ver=3 (011) | slot=1 (01) | resyncGen=0 (00) | shortNeutral=0] = 0x68
  // Byte 1: [hasExt=0 | attemptTag4=5 (0101) | countMinus1=0 (000)] = 0x28
  // Bytes 2..3: startFrameLow16 = 120 (0x00, 0x78)
  // Byte 4: ackDelta8 = 255 (ackFrame = -1)
  // Payload: fieldMask = 0x0c (lx + ly), lx = -83 (0xad), ly = 83 (0x53)
  assert.deepEqual([...single], [0x68, 0x28, 0x00, 0x78, 0xff, 0x0c, 0xad, 0x53]);
  assert.equal(peekInputSlot(single), 1);

  const decodedSingle = decodeInputPacket(single);
  assert.equal(decodedSingle.ok, true);
  if (decodedSingle.ok) {
    assert.equal(decodedSingle.packet.ackFrame, -1);
    assert.deepEqual(decodedSingle.packet.frames, [stickOnly]);
  }
});

test('wire-codec v3 compact2f fixtures: [NEUTRAL, NEUTRAL]=4B, [held, held]=6B, [f0, f1] delta, u8 rollover', () => {
  const ctx = createInputDecodeContext();
  const attemptId = 0x22334455;
  assert.equal(
    decodeInputPacket(
      encodeInputPacket({
        version: INPUT_WIRE_VERSION,
        attemptId,
        slot: 0,
        startFrame: 0,
        ackFrame: -1,
        frames: [NEUTRAL_INPUT],
      }),
      ctx,
    ).ok,
    true,
  );

  // [NEUTRAL, NEUTRAL] -> 4B: [hdr, tag|delta, low8, 0xc0]
  const nn = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot: 0,
    startFrame: 254,
    ackFrame: 250,
    frames: [NEUTRAL_INPUT, NEUTRAL_INPUT],
  });
  assert.deepEqual([...nn], [0x61, 0x54, 0xfe, 0xc0]);
  const dnn = decodeInputPacket(nn, ctx);
  assert.equal(dnn.ok, true);
  if (dnn.ok) {
    assert.equal(dnn.packet.attemptId, attemptId);
    assert.equal(dnn.packet.startFrame, 254);
    assert.equal(dnn.packet.ackFrame, 250);
    assert.deepEqual(dnn.packet.frames, [NEUTRAL_INPUT, NEUTRAL_INPUT]);
  }

  // [held, held] across u8 rollover (254 -> 260 dropping 256 ext) -> 6B
  const held: N64Input = { buttons: 0, lx: -83, ly: 83, cx: 0, cy: 0 };
  const hh = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot: 0,
    startFrame: 260,
    ackFrame: 254,
    frames: [held, held],
  });
  assert.deepEqual([...hh], [0x61, 0x56, 0x04, 0xcc, 0xad, 0x53]);
  const dhh = decodeInputPacket(hh, ctx);
  assert.equal(dhh.ok, true);
  if (dhh.ok) {
    assert.equal(dhh.packet.startFrame, 260);
    assert.equal(dhh.packet.ackFrame, 254);
    assert.deepEqual(dhh.packet.frames, [held, held]);
  }

  // [f0, f1] delta where f0 is held and f1 adds button A + moves lx
  const f1: N64Input = { buttons: 0x8000, lx: 40, ly: 83, cx: 0, cy: 0 };
  const delta2 = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot: 0,
    startFrame: 261,
    ackFrame: 255,
    frames: [held, f1],
  });
  // 3B hdr + 1B (0x4c) + 2B f0 + 1B xorMask (0x02|0x04=0x06) + 2B f1 delta = 9B
  assert.deepEqual([...delta2], [0x61, 0x56, 0x05, 0x4c, 0xad, 0x53, 0x06, 0x80, 0x28]);
  const dd2 = decodeInputPacket(delta2, ctx);
  assert.equal(dd2.ok, true);
  if (dd2.ok) {
    assert.equal(dd2.packet.startFrame, 261);
    assert.deepEqual(dd2.packet.frames, [held, f1]);
  }
});

test('wire-codec v3 literal byte fixture: hasExt=1 with extrema axes and RLE repeat', () => {
  const extreme: N64Input = { buttons: 0xffff, lx: -128, ly: 127, cx: -128, cy: 127 };
  const encoded = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 0x01020304,
    slot: 3,
    startFrame: 0x00000100, // 256 -> (startFrame & 0xff) === 0 triggers hasExt=1
    ackFrame: 0x000000f0,
    frames: [extreme, extreme, extreme, extreme],
  });

  // 5B base + 12B ext + 7B frame0 + 1B RLE repeat(3) = 25 bytes
  assert.deepEqual(
    [...encoded],
    [
      0x78, // ver=3 (011) | slot=3 (11) | resyncGen=0 | shortNeutral=0
      0x80 | (4 << 3) | 3, // hasExt=1 | attemptTag4=4 | countMinus1=3
      0x01,
      0x00, // startFrameLow16 = 256
      0x10, // ackDelta8 = 16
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
      0x3f, // fieldMask = all 6 fields
      0xff,
      0xff, // buttons
      0x80, // lx = -128
      0x7f, // ly = +127
      0x80, // cx = -128
      0x7f, // cy = +127
      0x83, // repeat prev 3 times
    ],
  );
  assert.equal(peekInputSlot(encoded), 3);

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
      version: INPUT_WIRE_VERSION,
      attemptId: 42,
      slot,
      startFrame: 1200,
      ackFrame: -1,
      frames,
    });
    assert.equal(peekInputSlot(bytes), slot);
    const decoded = decodeInputPacket(bytes);
    assert.equal(decoded.ok, true);
    if (decoded.ok) {
      assert.equal(decoded.packet.slot, slot);
      assert.equal(decoded.packet.ackFrame, -1);
      assert.deepEqual(decoded.packet.frames, frames);
    }
  }
});

test('wire-codec u8 and u16 rollover reconstruction across dropped ext packets', () => {
  const ctx = createInputDecodeContext();
  const attemptId = 0x0a0b0c0d;
  const slot = 1;

  // Initial anchor packet (startFrame < REDUNDANCY_K forces hasExt=1).
  const p0 = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot,
    startFrame: 0,
    ackFrame: -1,
    frames: [NEUTRAL_INPUT],
  });
  const d0 = decodeInputPacket(p0, ctx);
  assert.equal(d0.ok, true);

  // Drop frame 256 (hasExt=1) and jump from 254 across u8 boundary to 260 (shortNeutral).
  const p254 = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot,
    startFrame: 254,
    ackFrame: 250,
    frames: [NEUTRAL_INPUT],
  });
  assert.equal(p254.byteLength, 3);
  const d254 = decodeInputPacket(p254, ctx);
  assert.equal(d254.ok, true);
  if (d254.ok) {
    assert.equal(d254.packet.attemptId, attemptId);
    assert.equal(d254.packet.startFrame, 254);
    assert.equal(d254.packet.ackFrame, 250);
  }

  const p260 = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot,
    startFrame: 260,
    ackFrame: 254,
    frames: [NEUTRAL_INPUT],
  });
  assert.equal(p260.byteLength, 3);
  const d260 = decodeInputPacket(p260, ctx);
  assert.equal(d260.ok, true);
  if (d260.ok) {
    assert.equal(d260.packet.attemptId, attemptId);
    assert.equal(d260.packet.startFrame, 260);
    assert.equal(d260.packet.ackFrame, 254);
  }

  // Now test u16 rollover across 65536 when boundary ext packets (65536..65543) are dropped.
  const active: N64Input = { buttons: 0x8000, lx: 40, ly: -20, cx: 0, cy: 0 };
  const p65530 = encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId,
      slot,
      startFrame: 65530,
      ackFrame: 65520,
      frames: [active],
    },
    { ext: true },
  );
  assert.equal(decodeInputPacket(p65530, ctx).ok, true);

  const p65545 = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot,
    startFrame: 65545,
    ackFrame: 65535,
    frames: [active],
  });
  assert.equal(p65545.byteLength, 7);
  const d65545 = decodeInputPacket(p65545, ctx);
  assert.equal(d65545.ok, true);
  if (d65545.ok) {
    assert.equal(d65545.packet.attemptId, attemptId);
    assert.equal(d65545.packet.startFrame, 65545);
    assert.equal(d65545.packet.ackFrame, 65535);
    assert.deepEqual(d65545.packet.frames, [active]);
  }

  // Form 2 u16 rollover across 65536 (ackDelta > 15 forces Form 2).
  const p65548Form2 = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot,
    startFrame: 65548,
    ackFrame: 65500,
    frames: [active],
  });
  assert.equal(p65548Form2.byteLength, 9);
  const d65548 = decodeInputPacket(p65548Form2, ctx);
  assert.equal(d65548.ok, true);
  if (d65548.ok) {
    assert.equal(d65548.packet.startFrame, 65548);
    assert.equal(d65548.packet.ackFrame, 65500);
  }

  // Out-of-order earlier packet across u16 wrap (65532 arriving after 65545).
  const p65532 = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot,
    startFrame: 65532,
    ackFrame: 65525,
    frames: [active],
  });
  const d65532 = decodeInputPacket(p65532, ctx);
  assert.equal(d65532.ok, true);
  if (d65532.ok) {
    assert.equal(d65532.packet.startFrame, 65532);
    assert.equal(d65532.packet.ackFrame, 65525);
  }
});

test('wire-codec attemptTag4 mismatch does not match anchored attempt or corrupt context', () => {
  const ctx = createInputDecodeContext();
  const activeAttempt = 0x01020304; // tag4 = 4
  const anchorPkt = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: activeAttempt,
    slot: 0,
    startFrame: 0,
    ackFrame: -1,
    frames: [NEUTRAL_INPUT],
  });
  assert.equal(decodeInputPacket(anchorPkt, ctx).ok, true);

  // Stale packet from prior attempt (tag4 = 3 != 4)
  const stalePkt = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 0x01020303,
    slot: 0,
    startFrame: 120,
    ackFrame: 118,
    frames: [NEUTRAL_INPUT],
  });
  const staleDecoded = decodeInputPacket(stalePkt, ctx);
  assert.equal(staleDecoded.ok, true);
  if (staleDecoded.ok) {
    assert.notEqual(staleDecoded.packet.attemptId, activeAttempt);
    assert.equal(staleDecoded.packet.attemptId, 3);
  }

  // Subsequent packet for activeAttempt still reconstructs full 32-bit attemptId & frame.
  const nextPkt = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: activeAttempt,
    slot: 0,
    startFrame: 20,
    ackFrame: 18,
    frames: [NEUTRAL_INPUT],
  });
  const nextDecoded = decodeInputPacket(nextPkt, ctx);
  assert.equal(nextDecoded.ok, true);
  if (nextDecoded.ok) {
    assert.equal(nextDecoded.packet.attemptId, activeAttempt);
    assert.equal(nextDecoded.packet.startFrame, 20);
  }
});

test('wire-codec DecodeInputFilter protects context from colliding attemptTag4 hasExt=1 and wrong resyncGen', () => {
  const ctx = createInputDecodeContext();
  const filter = { expectedAttemptId: 1, expectedResyncGen: 0 };

  // Anchor active attemptId=1 (tag4=1), resyncGen=0 at frame 100.
  const anchor = encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId: 1,
      slot: 1,
      startFrame: 100,
      ackFrame: 98,
      frames: [NEUTRAL_INPUT],
      resyncGen: 0,
    },
    { ext: true },
  );
  assert.equal(decodeInputPacket(anchor, ctx, filter).ok, true);

  // Stale/colliding hasExt=1 packet with attemptId=17 (same tag4=1!), startFrame=900, resyncGen=0.
  const collidingExt = encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId: 17,
      slot: 1,
      startFrame: 900,
      ackFrame: 895,
      frames: [NEUTRAL_INPUT],
      resyncGen: 0,
    },
    { ext: true },
  );
  const collidingDecoded = decodeInputPacket(collidingExt, ctx, filter);
  assert.equal(collidingDecoded.ok, true);
  if (collidingDecoded.ok) {
    assert.equal(collidingDecoded.packet.attemptId, 17);
  }

  // Wrong resyncGen packet on same attemptId=1 (tag4=1) with jumped startFrame=240 must not advance anchor.
  const wrongGen = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 1,
    slot: 1,
    startFrame: 240,
    ackFrame: 238,
    frames: [NEUTRAL_INPUT],
    resyncGen: 2,
  });
  const wrongGenDecoded = decodeInputPacket(wrongGen, ctx, filter);
  assert.equal(wrongGenDecoded.ok, true);
  if (wrongGenDecoded.ok) {
    assert.equal(wrongGenDecoded.packet.resyncGen, 2);
  }

  // Real frame 105 still reconstructs attemptId=1 and startFrame=105 cleanly (unpoisoned by 900 or 240).
  const real105 = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 1,
    slot: 1,
    startFrame: 105,
    ackFrame: 102,
    frames: [NEUTRAL_INPUT],
    resyncGen: 0,
  });
  const realDecoded = decodeInputPacket(real105, ctx, filter);
  assert.equal(realDecoded.ok, true);
  if (realDecoded.ok) {
    assert.equal(realDecoded.packet.attemptId, 1);
    assert.equal(realDecoded.packet.startFrame, 105);
    assert.equal(realDecoded.packet.ackFrame, 102);
  }
});

test('wire-codec bounded decode failures, resyncGen 0..3, and peekInputSlot guards', () => {
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x60, 0x00])), { ok: false, code: 'truncated_header' });
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x60, 0x00, 0x00, 0x00])), {
    ok: false,
    code: 'truncated_header',
  });

  // Zero ver bits -> bad_magic
  const badMagic = new Uint8Array(23);
  assert.deepEqual(decodeInputPacket(badMagic), { ok: false, code: 'bad_magic' });

  // Legacy v2 'KN' packet or non-3 version bits -> unsupported_version
  const legacyV2 = new Uint8Array(16);
  legacyV2[0] = 0x4b;
  legacyV2[1] = 0x4e;
  legacyV2[2] = 0x02;
  assert.deepEqual(decodeInputPacket(legacyV2), { ok: false, code: 'unsupported_version' });
  assert.equal(peekInputSlot(legacyV2), 0);

  const pktBytes = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 1,
    slot: 0,
    startFrame: 20,
    ackFrame: -1, // forces Form 2 to test Form 2 RLE overflow & bad_magic/version
    frames: [
      { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 },
      { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 },
    ],
  });

  const badVer = pktBytes.slice();
  badVer[0] = (badVer[0]! & 0x1f) | (4 << 5);
  assert.deepEqual(decodeInputPacket(badVer), { ok: false, code: 'unsupported_version' });
  assert.equal(peekInputSlot(badVer), null);

  assert.deepEqual(decodeInputPacket(pktBytes.slice(0, pktBytes.byteLength - 1)), {
    ok: false,
    code: 'truncated_body',
  });

  const trailing = new Uint8Array(pktBytes.byteLength + 1);
  trailing.set(pktBytes);
  assert.deepEqual(decodeInputPacket(trailing), { ok: false, code: 'trailing_bytes' });

  const shortTrailing = new Uint8Array([0x61, 0x12, 0x14, 0x00]);
  assert.deepEqual(decodeInputPacket(shortTrailing), { ok: false, code: 'trailing_bytes' });
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x61, 0x12, 0x14, 0x0c, 0x10])), {
    ok: false,
    code: 'truncated_body',
  });
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x61, 0x12, 0x14, 0x01, 0x05, 0x99])), {
    ok: false,
    code: 'trailing_bytes',
  });
  // compact2f bounds: !hasFrame1 && sameAsPrev -> rle_overflow, sameAsPrev trailing -> trailing_bytes,
  // missing xorMask -> truncated_body, zero xorMask -> bad_magic, extra delta byte -> trailing_bytes
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x61, 0x12, 0x14, 0x81, 0x05])), {
    ok: false,
    code: 'rle_overflow',
  });
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x61, 0x12, 0x14, 0xc0, 0x99])), {
    ok: false,
    code: 'trailing_bytes',
  });
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x61, 0x12, 0x14, 0x40])), {
    ok: false,
    code: 'truncated_body',
  });
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x61, 0x12, 0x14, 0x40, 0x00])), {
    ok: false,
    code: 'bad_magic',
  });
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x61, 0x12, 0x14, 0x40, 0x01])), {
    ok: false,
    code: 'truncated_body',
  });
  assert.deepEqual(decodeInputPacket(new Uint8Array([0x61, 0x12, 0x14, 0x40, 0x01, 0x02, 0x99])), {
    ok: false,
    code: 'trailing_bytes',
  });

  const rleOverflow = pktBytes.slice();
  rleOverflow[rleOverflow.byteLength - 1] = 0x85; // claims 5 repeats when count=2 (only 1 slot left)
  assert.deepEqual(decodeInputPacket(rleOverflow), { ok: false, code: 'rle_overflow' });

  assert.equal(peekInputSlot(new Uint8Array([42, 43])), null);

  // resyncGen 0..3 preserved on both Form 1 (shortNeutral) and Form 2
  for (const resyncGen of [0, 1, 2, 3]) {
    const dShort = decodeInputPacket(
      encodeInputPacket({
        version: INPUT_WIRE_VERSION,
        attemptId: 1,
        slot: 0,
        startFrame: 20,
        ackFrame: 18,
        frames: [NEUTRAL_INPUT],
        resyncGen,
      }),
    );
    assert.equal(dShort.ok ? dShort.packet.resyncGen : -1, resyncGen || undefined);

    const dForm2 = decodeInputPacket(
      encodeInputPacket({
        version: INPUT_WIRE_VERSION,
        attemptId: 1,
        slot: 0,
        startFrame: 20,
        ackFrame: 18,
        frames: [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }],
        resyncGen,
      }),
    );
    assert.equal(dForm2.ok ? dForm2.packet.resyncGen : -1, resyncGen || undefined);
  }
});

test('wire-codec Form 2 rejects delta tag bit-6 (0x40..0x7f) and length mismatches without mutating context', () => {
  const ctx = createInputDecodeContext();
  const attemptId = 0x12345675;
  const slot = 0;
  const snapshotAnchors = () => ctx.anchors.map((m) => [...m.entries()].map(([tag, a]) => [tag, { ...a }]));

  const anchor = encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId,
      slot,
      startFrame: 500,
      ackFrame: 495,
      frames: [NEUTRAL_INPUT],
    },
    { ext: true },
  );
  assert.equal(decodeInputPacket(anchor, ctx).ok, true);
  const before = snapshotAnchors();

  const f0: N64Input = { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 };
  const f1: N64Input = { buttons: 2, lx: 10, ly: -10, cx: 0, cy: 0 };
  const validForm2 = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId,
    slot,
    startFrame: 520,
    ackFrame: -1,
    frames: [f0, f1],
  });
  // Layout: 5B hdr + 1B f0Mask (0x01) + 1B f0.buttonsLo + 1B tag (0x0d) + 3B delta payload
  const tagIdx = 7;

  // Every delta tag in 0x40..0x7f must fail with bad_magic without over-reading or mutating ctx.
  for (let tag = 0x40; tag <= 0x7f; tag += 1) {
    const noPayload = validForm2.slice(0, tagIdx + 1);
    noPayload[tagIdx] = tag;
    assert.deepEqual(decodeInputPacket(noPayload, ctx), { ok: false, code: 'bad_magic' }, `tag=0x${tag.toString(16)}`);
    assert.deepEqual(snapshotAnchors(), before);

    const withPayload = new Uint8Array(tagIdx + 1 + 6);
    withPayload.set(validForm2.subarray(0, tagIdx));
    withPayload[tagIdx] = tag;
    assert.deepEqual(
      decodeInputPacket(withPayload, ctx),
      { ok: false, code: 'bad_magic' },
      `tag=0x${tag.toString(16)}`,
    );
    assert.deepEqual(snapshotAnchors(), before);
  }

  // hasExt=1 packet carrying higher startFrame & different attemptId with invalid tag bit-6 must not poison ctx.
  const extForm2 = encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId: 0x0badc0d5,
      slot,
      startFrame: 900,
      ackFrame: 890,
      frames: [f0, f1],
    },
    { ext: true },
  );
  const extTagIdx = 19;
  for (const tag of [0x40, 0x55, 0x7f]) {
    const mutated = extForm2.slice(0, extTagIdx + 1);
    mutated[extTagIdx] = tag;
    assert.deepEqual(decodeInputPacket(mutated, ctx), { ok: false, code: 'bad_magic' });
    assert.deepEqual(snapshotAnchors(), before);
  }

  // Trailing bytes and truncated body cases must reject cleanly without mutating ctx.
  for (const extra of [1, 4]) {
    const trailing = new Uint8Array(validForm2.byteLength + extra);
    trailing.set(validForm2);
    assert.deepEqual(decodeInputPacket(trailing, ctx), { ok: false, code: 'trailing_bytes' });
    assert.deepEqual(snapshotAnchors(), before);
  }
  const extTrailing = new Uint8Array(extForm2.byteLength + 1);
  extTrailing.set(extForm2);
  assert.deepEqual(decodeInputPacket(extTrailing, ctx), { ok: false, code: 'trailing_bytes' });
  assert.deepEqual(snapshotAnchors(), before);

  for (const truncLen of [5, 6, 7, 8, 9, 10]) {
    assert.deepEqual(decodeInputPacket(validForm2.slice(0, truncLen), ctx), { ok: false, code: 'truncated_body' });
    assert.deepEqual(snapshotAnchors(), before);
  }
  // F_HAS_NACK set with missing nackMask byte.
  const missingNack = validForm2.slice(0, 6);
  missingNack[5] = 0x40;
  assert.deepEqual(decodeInputPacket(missingNack, ctx), { ok: false, code: 'truncated_body' });
  assert.deepEqual(snapshotAnchors(), before);

  // Subsequent valid Form 2 packet still decodes against the unpoisoned anchor and advances it.
  const ok = decodeInputPacket(validForm2, ctx);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.packet.attemptId, attemptId);
    assert.equal(ok.packet.startFrame, 520);
    assert.deepEqual(ok.packet.frames, [f0, f1]);
  }
});

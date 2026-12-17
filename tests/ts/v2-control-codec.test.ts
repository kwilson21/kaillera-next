import assert from 'node:assert/strict';
import test from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { decodeControlEnvelope, encodeControlEnvelope } from '../../shared/protocol/control-codec.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = '0123456789abcdef'.repeat(4);

test('control-codec compact byte budgets: confirmed-hash <= 20B, gap-ask <= 14B, transfer-chunk eliminates Base64 bloat', () => {
  const confirmedHash: ControlMessage = {
    type: 'confirmed-hash',
    attemptId: 7,
    slot: 2,
    frame: 1800,
    rdramHash: 0xdeadbeef,
    cpuHash: 0x12345678,
  };
  const chBytes = encodeControlEnvelope(2, confirmedHash);
  assert.ok(chBytes.byteLength <= 20, `expected confirmed-hash <= 20B, got ${chBytes.byteLength}`);
  assert.equal(chBytes.byteLength, 20);
  assert.deepEqual(decodeControlEnvelope(chBytes), { fromSlot: 2, message: confirmedHash });

  const gapAsk: ControlMessage = {
    type: 'gap-ask',
    attemptId: 9,
    targetSlot: 1,
    fromFrame: 300,
    toFrame: 307,
  };
  const gaBytes = encodeControlEnvelope(0, gapAsk);
  assert.ok(gaBytes.byteLength <= 14, `expected gap-ask <= 14B, got ${gaBytes.byteLength}`);
  assert.equal(gaBytes.byteLength, 14);
  assert.deepEqual(decodeControlEnvelope(gaBytes), { fromSlot: 0, message: gapAsk });

  const rawChunk = new Uint8Array(16_384);
  for (let i = 0; i < rawChunk.byteLength; i += 1) rawChunk[i] = (i * 37 + 11) & 0xff;
  const dataB64 = Buffer.from(rawChunk).toString('base64');
  const transferChunk: ControlMessage = {
    type: 'transfer-chunk',
    transferId: 'snap-1',
    attemptId: 3,
    recipient: 1,
    offset: 65_536,
    sha256: HASH_C,
    dataB64,
  };
  const tcBytes = encodeControlEnvelope(0, transferChunk);
  const tcJsonBytes = new TextEncoder().encode(JSON.stringify({ fromSlot: 0, message: transferChunk })).byteLength;
  assert.ok(
    tcBytes.byteLength < tcJsonBytes * 0.8,
    `expected transfer-chunk binary (${tcBytes.byteLength}B) < 80% of JSON (${tcJsonBytes}B)`,
  );
  assert.deepEqual(decodeControlEnvelope(tcBytes), { fromSlot: 0, message: transferChunk });
});

test('control-codec round-trips all 17 ControlMessage variants losslessly', () => {
  const cases: ReadonlyArray<{ readonly fromSlot: number; readonly message: ControlMessage }> = [
    {
      fromSlot: 0,
      message: {
        type: 'hello',
        wireVersion: WIRE_VERSION,
        attemptId: 1,
        slot: 0,
        coreBuildId: HASH_A,
        romSha256: HASH_B,
        sessionSaveHash: null,
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2', 'binary-control-v3'],
      },
    },
    {
      fromSlot: 1,
      message: { type: 'gap-ask', attemptId: 2, targetSlot: 0, fromFrame: 100, toFrame: 107 },
    },
    {
      fromSlot: 2,
      message: { type: 'gap-ask', attemptId: 2, targetSlot: 3, fromFrame: 10, toFrame: 50_000 },
    },
    {
      fromSlot: 3,
      message: { type: 'confirmed-hash', attemptId: 5, slot: 3, frame: 600, rdramHash: 0x11223344, cpuHash: 0 },
    },
    {
      fromSlot: 0,
      message: {
        type: 'confirmed-hash',
        attemptId: 5,
        slot: 1,
        frame: 600,
        rdramHash: 0x11223344,
        cpuHash: 0x55667788,
        pageHashesB64: 'AQIDBA==',
      },
    },
    {
      fromSlot: 0,
      message: {
        type: 'admission-header',
        transferId: 'adm-1',
        attemptId: 4,
        coreBuildId: HASH_A,
        snapshotFrame: 120,
        admissionFrame: 125,
        delay: 2,
        totalBytes: 1_048_576,
        sha256: HASH_B,
        appliedTagFrames: [
          [118, -1],
          [119, 42],
        ],
        inputTail: [
          { slot: 0, frame: 120, input: [0x8000, -83, 83, 0, -128] },
          { slot: 1, frame: 120, input: [0x0001, 127, -128, 12, -12] },
        ],
      },
    },
    {
      fromSlot: 0,
      message: {
        type: 'transfer-chunk',
        transferId: 'rom-share',
        attemptId: 8,
        recipient: 2,
        offset: 0,
        sha256: HASH_C,
        dataB64: Buffer.from([1, 2, 3, 4, 5]).toString('base64'),
      },
    },
    {
      fromSlot: 0,
      message: { type: 'transfer-cancel', transferId: 'rom-share', attemptId: 8, reason: 'rom-changed' },
    },
    {
      fromSlot: 1,
      message: {
        type: 'seal-tail',
        attemptId: 10,
        departedSlot: 2,
        sealFrame: 999,
        inputs: [
          [997, [0, 0, 0, 0, 0]],
          [998, [0xffff, -128, 127, -128, 127]],
        ],
      },
    },
    {
      fromSlot: 0,
      message: {
        type: 'telemetry-snapshot',
        attemptId: 11,
        confirmedFrame: 420,
        romSha256: HASH_A,
        sceneCurr: 0x1c,
        fields: { p1Damage: 87, p1Stocks: 4, delta: -12 },
      },
    },
    {
      fromSlot: 2,
      message: { type: 'manual-resync-request', attemptId: 12, requesterSlot: 2, reason: 'user-opt-in' },
    },
    {
      fromSlot: 0,
      message: {
        type: 'resync-pause',
        attemptId: 12,
        resyncId: 'rs-1',
        targetFrame: 500,
        hostSlot: 0,
        reason: 'manual',
      },
    },
    {
      fromSlot: 0,
      message: {
        type: 'resync-offer',
        attemptId: 12,
        resyncId: 'rs-1',
        targetFrame: 500,
        hostSlot: 0,
        targetSlot: 2,
        transferId: 'rs-tx-1',
        totalBytes: 4096,
        sha256: HASH_B,
      },
    },
    {
      fromSlot: 2,
      message: { type: 'resync-ready', attemptId: 12, resyncId: 'rs-1', slot: 2, ok: true },
    },
    {
      fromSlot: 0,
      message: {
        type: 'resync-resume',
        attemptId: 12,
        resyncId: 'rs-1',
        targetFrame: 500,
        ok: true,
        resyncGen: 2,
      },
    },
    {
      fromSlot: 0,
      message: {
        type: 'rtc-signal',
        attemptId: 13,
        epoch: 1,
        probeGeneration: 2,
        fromSlot: 0,
        targetSlot: 1,
        signal: {
          kind: 'ice',
          candidate: 'candidate:1 1 udp 1 127.0.0.1 9999 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      },
    },
    {
      fromSlot: 0,
      message: {
        type: 'rom-offer',
        attemptId: 14,
        sharingEnabled: true,
        romSha256: HASH_C,
        size: 12_582_912,
        name: 'ssb64.z64',
      },
    },
    {
      fromSlot: 1,
      message: { type: 'rom-request', attemptId: 14, transferId: 'rom-1', romSha256: HASH_C, offset: 0 },
    },
    {
      fromSlot: 0,
      message: { type: 'native-pause', attemptId: 15, pause: null },
    },
    {
      fromSlot: 1,
      message: { type: 'native-pause', attemptId: 15, pause: { owner: 1, mode: '12cb', requested: true } },
    },
  ];

  for (const c of cases) {
    const encoded = encodeControlEnvelope(c.fromSlot, c.message);
    assert.equal(encoded[0], 0x4b);
    assert.equal(encoded[1], 0x43);
    assert.equal(encoded[2], 0x03);
    assert.deepEqual(decodeControlEnvelope(encoded), c);
    assert.deepEqual(decodeControlEnvelope(encoded.buffer), c);
  }
});

test('control-codec supports legacy JSON string/bytes and rejects malformed or schema-invalid payloads', () => {
  const msg: ControlMessage = { type: 'gap-ask', attemptId: 1, targetSlot: 1, fromFrame: 10, toFrame: 15 };
  const jsonText = JSON.stringify({ fromSlot: 2, message: msg });
  assert.deepEqual(decodeControlEnvelope(jsonText), { fromSlot: 2, message: msg });
  assert.deepEqual(decodeControlEnvelope(new TextEncoder().encode(jsonText)), { fromSlot: 2, message: msg });

  // Truncated / trailing bytes / wrong magic / wrong version / unknown opcode
  const valid = encodeControlEnvelope(0, msg);
  assert.equal(decodeControlEnvelope(valid.slice(0, valid.byteLength - 1)), null);
  const trailing = new Uint8Array(valid.byteLength + 1);
  trailing.set(valid);
  assert.equal(decodeControlEnvelope(trailing), null);

  const badMagic = valid.slice();
  badMagic[0] = 0x00;
  assert.equal(decodeControlEnvelope(badMagic), null);

  const badVersion = valid.slice();
  badVersion[2] = 0x02;
  assert.equal(decodeControlEnvelope(badVersion), null);

  const badOp = valid.slice();
  badOp[3] = 0x2e;
  assert.equal(decodeControlEnvelope(badOp), null);

  // Schema-invalid binary payload (frame > 0x7fffffff for FrameSchema)
  const badFrame = encodeControlEnvelope(0, {
    type: 'confirmed-hash',
    attemptId: 1,
    slot: 0,
    frame: 10,
    rdramHash: 1,
    cpuHash: 2,
  });
  badFrame[8] = 0x80; // sets frame bit 31 (> 0x7fffffff)
  assert.equal(decodeControlEnvelope(badFrame), null);

  // Schema-invalid JSON string
  assert.equal(decodeControlEnvelope(JSON.stringify({ fromSlot: 4, message: msg })), null);
  assert.equal(decodeControlEnvelope('not-json'), null);
  assert.equal(decodeControlEnvelope(new Uint8Array(0)), null);

  // OP_ADMISSION_HEADER exact-boundary truncation (4B hdr + 5B + idLen + 77B, missing 2B tagCount)
  const adm = encodeControlEnvelope(0, {
    type: 'admission-header',
    transferId: 'adm-edge',
    attemptId: 4,
    coreBuildId: HASH_A,
    snapshotFrame: 10,
    admissionFrame: 12,
    delay: 1,
    totalBytes: 1024,
    sha256: HASH_B,
    appliedTagFrames: [],
    inputTail: [],
  });
  const idLen = adm[8]!;
  assert.equal(decodeControlEnvelope(adm.slice(0, 9 + idLen + 77)), null);

  // OP_TELEMETRY_SNAPSHOT with '__proto__' field key decodes safely via Object.defineProperty without prototype mutation
  const protoFields = { p1Damage: 87 };
  Object.defineProperty(protoFields, '__proto__', { value: 42, enumerable: true, writable: true, configurable: true });
  const protoBytes = encodeControlEnvelope(0, {
    type: 'telemetry-snapshot',
    attemptId: 1,
    confirmedFrame: 50,
    romSha256: HASH_A,
    sceneCurr: 1,
    fields: protoFields,
  });
  const decodedProto = decodeControlEnvelope(protoBytes);
  assert.ok(decodedProto && decodedProto.message.type === 'telemetry-snapshot');
  if (decodedProto && decodedProto.message.type === 'telemetry-snapshot') {
    assert.equal(Object.getPrototypeOf(decodedProto.message.fields), Object.prototype);
    assert.deepEqual(decodedProto.message.fields, { p1Damage: 87 });
  }
});

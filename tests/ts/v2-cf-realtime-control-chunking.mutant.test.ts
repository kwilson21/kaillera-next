import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import {
  encodeControlBytes,
  encodeControlFrames,
  reassembleControlChunk,
  type PendingControlChunkEntry,
} from '../../web/transport/cf-realtime-codec.ts';

const CF_SCTP_MAX_MESSAGE_BYTES = 65_536;

describe('K4 negative controls: CfRealtimeAdapter >32 KiB control chunking', () => {
  const largeMessage: ControlMessage = {
    type: 'confirmed-hash',
    attemptId: 1,
    slot: 0,
    frame: 42,
    rdramHash: 0x11223344,
    cpuHash: 0x55667788,
    pageHashesB64: 'Z'.repeat(65_536),
  };

  it('mutant: bypassing encodeControlFrames exceeds the 65,536 B SCTP limit', () => {
    const rawUnchunked = encodeControlBytes(0, largeMessage);
    assert.throws(() => {
      if (rawUnchunked.byteLength > CF_SCTP_MAX_MESSAGE_BYTES) {
        throw new Error(`SCTP cap exceeded: ${rawUnchunked.byteLength}B > ${CF_SCTP_MAX_MESSAGE_BYTES}B`);
      }
    }, /SCTP cap exceeded/);
  });

  it('mutant: dropping a middle chunk prevents reassembly (never emits partial/corrupt payload)', () => {
    const raw = encodeControlBytes(0, largeMessage);
    const frames = encodeControlFrames(raw, 0, 7);
    assert.ok(frames.length >= 3, `expected >= 3 chunks for 65,536B payload, got ${frames.length}`);
    const pending = new Map<string, PendingControlChunkEntry>();
    let assembled: Uint8Array | null = null;
    for (let i = 0; i < frames.length; i += 1) {
      if (i === 1) continue; // seeded drop-chunk mutant
      const f = frames[i];
      if (!f) continue;
      assembled = reassembleControlChunk(pending, f, 0);
    }
    assert.equal(assembled, null);
    assert.equal(pending.size, 1);
  });
});

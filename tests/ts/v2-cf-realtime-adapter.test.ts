import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CfRealtimeAdapter,
  type MinimalDataChannel,
  type MinimalPeerConnection,
} from '../../web/transport/cf-realtime-adapter.ts';
import { createDefaultPeerConnection } from '../../web/transport/cf-realtime-channels.ts';
import type { SfuMediaTrackLike, SfuRemoteMediaEvent } from '../../web/transport/sfu-adapter.ts';

const stubDc = (label: string): MinimalDataChannel => ({
  label,
  readyState: 'open',
  bufferedAmount: 0,
  binaryType: 'arraybuffer',
  onopen: null,
  onclose: null,
  onmessage: null,
  send() {},
  close() {},
});

describe('CfRealtimeAdapter playoutDelayHint = 0', () => {
  it('forwards receiver in createDefaultPeerConnection and sets playoutDelayHint = 0 on pc.ontrack', async () => {
    const track: SfuMediaTrackLike = { id: 'v1', kind: 'video', readyState: 'live', enabled: true, stop() {} };
    const receiver = { track, playoutDelayHint: 0.4 };
    const origRtc = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
    type NativeTrackEv = { track: SfuMediaTrackLike; streams: readonly never[]; receiver: typeof receiver };
    const nativeHandlers: Array<(ev: NativeTrackEv) => void> = [];
    class FakeRtcPc {
      signalingState = 'stable';
      set ontrack(fn: ((ev: NativeTrackEv) => void) | null) {
        if (fn) nativeHandlers.push(fn);
      }
      get ontrack() {
        return nativeHandlers.at(-1) ?? null;
      }
      createDataChannel = stubDc;
      createOffer = async () => ({ type: 'offer' as const, sdp: 'v=0' });
      createAnswer = async () => ({ type: 'answer' as const, sdp: 'v=0' });
      setLocalDescription = async () => {};
      setRemoteDescription = async () => {};
      close() {}
    }
    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, writable: true, value: FakeRtcPc });
    try {
      const wrapped = createDefaultPeerConnection();
      let forwarded: { playoutDelayHint?: number | undefined } | undefined;
      wrapped.ontrack = (ev) => void (forwarded = ev.receiver);
      nativeHandlers.at(-1)?.({ track, streams: [], receiver });
      assert.equal(forwarded, receiver);
      wrapped.close();

      const pc: MinimalPeerConnection = {
        createDataChannel: stubDc,
        createOffer: async () => ({ type: 'offer' as const, sdp: 'v=0' }),
        setLocalDescription: async () => {},
        setRemoteDescription: async () => {},
        close() {},
        ontrack: null,
      };
      const adapter = new CfRealtimeAdapter({
        localSlot: 0,
        createPeerConnection: () => pc,
        fetchImpl: async (input) =>
          String(input).endsWith('/sessions/new')
            ? Response.json({ sessionId: 'cf-1' })
            : new Response('err', { status: 403 }),
      });
      const events: SfuRemoteMediaEvent[] = [];
      adapter.onRemoteMedia((ev) => events.push(ev));
      await adapter.connect({
        provider: 'cloudflare-realtime',
        endpointUrl: 'https://edge.test/api/v2/sfu/cf',
        sessionId: 'pending',
        token: 'tok',
        role: 'watcher',
        expiresAtMs: Date.now() + 60_000,
      });
      pc.ontrack?.({ track, streams: [], receiver });
      assert.deepEqual([receiver.playoutDelayHint, events.length], [0, 1]);
      pc.ontrack?.({ track, streams: [] });
      assert.equal(events.length, 2);
      const frozenRx = Object.freeze({ track, playoutDelayHint: 0.4 });
      const getterRx = {
        get playoutDelayHint() {
          return 0.4;
        },
      };
      pc.ontrack?.({ track, streams: [], receiver: frozenRx });
      pc.ontrack?.({ track, streams: [], receiver: getterRx });
      assert.deepEqual([frozenRx.playoutDelayHint, getterRx.playoutDelayHint, events.length], [0.4, 0.4, 4]);
      receiver.playoutDelayHint = 0.7;
      adapter.disconnect();
      pc.ontrack?.({ track, streams: [], receiver });
      assert.equal(receiver.playoutDelayHint, 0.7);
    } finally {
      if (origRtc) Object.defineProperty(globalThis, 'RTCPeerConnection', origRtc);
      else Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
    }
  });
});

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createAudioGraph } from '../../web/play/audio-graph.ts';

interface FakeAudioTrack {
  id: string;
  kind: 'audio';
  stopped: boolean;
  stop(): void;
}

function makeFakeAudioTrack(): FakeAudioTrack {
  const track: FakeAudioTrack = {
    id: `audio-${Math.random().toString(16).slice(2)}`,
    kind: 'audio',
    stopped: false,
    stop() {
      track.stopped = true;
    },
  };
  return track;
}

describe('AudioGraph MediaStreamAudioDestinationNode tee', () => {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  afterEach(() => {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
    saved.clear();
  });

  it('exposes stream/track tee unaffected by mute, guards missing destination, handles rejected resume, and cleans up', async () => {
    const audioTrack = makeFakeAudioTrack();
    const audioStream = { getAudioTracks: () => [audioTrack] };
    let destDisconnected = false;
    let workletDisconnected = false;
    const gainNode = { gain: { value: 1 }, connect() {} };
    const destNode = {
      stream: audioStream,
      disconnect() {
        destDisconnected = true;
      },
    };
    type WorkletTarget = typeof gainNode | typeof destNode;
    const workletTargets: WorkletTarget[] = [];

    class TeeAudioContext {
      state = 'suspended';
      sampleRate = 48000;
      readonly destination = {};
      readonly audioWorklet = { addModule: async () => {} };
      createGain() {
        return gainNode;
      }
      createMediaStreamDestination() {
        return destNode;
      }
      resume() {
        return Promise.reject(new Error('NotAllowedError'));
      }
      close() {
        return Promise.resolve();
      }
    }
    class TeeWorkletNode {
      connect(target: WorkletTarget) {
        workletTargets.push(target);
      }
      disconnect() {
        workletDisconnected = true;
      }
    }

    for (const [k, v] of Object.entries({ AudioContext: TeeAudioContext, AudioWorkletNode: TeeWorkletNode })) {
      saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
      Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    }

    const graph = createAudioGraph(new SharedArrayBuffer(16));
    assert.equal(graph.getStreamTrack(), null);
    await graph.ensureStarted();
    graph.resumeOnGesture();
    await new Promise((r) => setImmediate(r));
    graph.setMuted(true);
    assert.deepEqual(workletTargets, [gainNode, destNode]);
    const ms = graph.getMediaStream();
    assert.ok(ms);
    assert.equal(ms.getAudioTracks().length, 1);
    const tr = graph.getStreamTrack();
    assert.ok(tr);
    assert.equal(tr.id, audioTrack.id);
    graph.dispose();
    assert.equal(workletDisconnected, true);
    assert.equal(destDisconnected, true);
    assert.equal(audioTrack.stopped, true);
    assert.equal(graph.getMediaStream(), null);
    assert.equal(graph.getStreamTrack(), null);

    class NoDestAudioContext {
      state = 'running';
      sampleRate = 48000;
      readonly destination = {};
      readonly audioWorklet = { addModule: async () => {} };
      createGain() {
        return { gain: { value: 1 }, connect() {} };
      }
      resume() {
        return Promise.resolve();
      }
      close() {
        return Promise.resolve();
      }
    }
    Object.defineProperty(globalThis, 'AudioContext', {
      value: NoDestAudioContext,
      configurable: true,
      writable: true,
    });
    const noTee = createAudioGraph(new SharedArrayBuffer(16));
    await noTee.ensureStarted();
    assert.equal(noTee.getMediaStream(), null);
    assert.equal(noTee.getStreamTrack(), null);
    noTee.dispose();

    workletTargets.length = 0;
    Object.defineProperty(globalThis, 'AudioContext', { value: TeeAudioContext, configurable: true, writable: true });
    const preloaded = createAudioGraph(new SharedArrayBuffer(16));
    preloaded.preloadOnGesture();
    await preloaded.ensureStarted();
    preloaded.setMuted(true);
    assert.deepEqual(workletTargets, [gainNode, destNode], 'preloaded AudioContext keeps pre-gain streamDest tee');
    preloaded.dispose();
  });
});

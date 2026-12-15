import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { TransportAdapter } from '../../web/netcode/transport-iface.ts';
import {
  isDevNetsimOptIn,
  isLoopbackHost,
  mountPlayNetsimDev,
  withCoordinatedInputs,
} from '../../web/play/netsim-dev.ts';

interface FakeTransportHandle {
  readonly adapter: TransportAdapter & { isConnected(): boolean; getMeasuredRttMs(remoteSlot: number): number };
  readonly sentInputs: Uint8Array[];
  getClosedCount(): number;
}

function makeFakeTransport(): FakeTransportHandle {
  const sentInputs: Uint8Array[] = [];
  let closed = 0;
  return {
    sentInputs,
    getClosedCount: () => closed,
    adapter: {
      localSlot: 0,
      getActivePath: () => 'direct-1v1',
      getRttMs: () => 18,
      sendInputs(payload) {
        sentInputs.push(new Uint8Array(payload));
      },
      sendControl: () => {},
      onInputs: () => () => {},
      onControl: () => () => {},
      switchPath: () => {},
      close() {
        closed += 1;
      },
      isConnected: () => true,
      getMeasuredRttMs: () => 18,
    },
  };
}

describe('M2 dev-only _knNetsim wrapper', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, '_knNetsim');
  });

  it('never exposes _knNetsim on non-loopback production hostnames even with ?netsim=1&debug=1 or forceEnable', () => {
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('kaillera-next.example.com'), false);

    assert.equal(isDevNetsimOptIn({ hostname: 'kaillera-next.example.com', search: '?netsim=1&debug=1' }, true), false);
    assert.equal(isDevNetsimOptIn({ hostname: 'localhost', search: '' }, false), false);
    assert.equal(isDevNetsimOptIn({ hostname: 'localhost', search: '?netsim=1' }, false), true);
    assert.equal(isDevNetsimOptIn({ hostname: '127.0.0.1', search: '?debug=1' }, false), true);

    const fake = makeFakeTransport();
    const prodHandle = mountPlayNetsimDev({
      inner: fake.adapter,
      location: { hostname: 'play.kaillera.gg', search: '?netsim=1&debug=1' },
      forceEnable: true,
    });
    assert.equal(prodHandle.enabled, false);
    assert.equal(prodHandle.controller, null);
    assert.equal(prodHandle.transport, fake.adapter);
    assert.equal(Object.getOwnPropertyDescriptor(globalThis, '_knNetsim')?.value, undefined);
    prodHandle.dispose();
  });

  it('exposes configurable _knNetsim on loopback opt-in, clamps parameters, simulates delay/drops, and cleans up on dispose', async () => {
    const fake = makeFakeTransport();
    const handle = mountPlayNetsimDev({
      inner: fake.adapter,
      location: { hostname: 'localhost', search: '?netsim=1' },
      seed: 1234,
    });

    assert.equal(handle.enabled, true);
    assert.ok(handle.controller);
    assert.equal(Object.getOwnPropertyDescriptor(globalThis, '_knNetsim')?.value, handle.controller);

    const desc = Object.getOwnPropertyDescriptor(globalThis, '_knNetsim');
    assert.equal(desc?.configurable, true);

    // Clamp extreme inputs
    const configured = handle.controller.enable({ dropRate: 2.5, delayMs: 9999, jitterMs: -10 });
    assert.deepEqual(configured, { enabled: true, dropRate: 1, delayMs: 5000, jitterMs: 0, seed: 1234 });
    assert.equal(handle.transport.getRttMs(1), 18 + 5000 * 2);

    // 100% drop rate drops packets before reaching inner transport
    handle.transport.sendInputs(new Uint8Array([1, 2, 3]), 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fake.sentInputs.length, 0);

    // Disable restores pass-through immediately
    handle.controller.disable();
    assert.equal(handle.transport.getRttMs(1), 18);
    handle.transport.sendInputs(new Uint8Array([4, 5, 6]), 1);
    assert.equal(fake.sentInputs.length, 1);

    // delayMs + jitterMs defers packet delivery and close() cancels pending timers
    handle.controller.enable({ dropRate: 0, delayMs: 25, jitterMs: 10 });
    handle.transport.sendInputs(new Uint8Array([7, 8, 9]), 1);
    assert.equal(fake.sentInputs.length, 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fake.sentInputs.length, 2);

    handle.controller.enable({ dropRate: 0, delayMs: 80, jitterMs: 0 });
    handle.transport.sendInputs(new Uint8Array([10, 11]), 1);
    handle.transport.close();
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(fake.sentInputs.length, 2);
    assert.equal(fake.getClosedCount(), 1);

    // withCoordinatedInputs routes sendInputs to coordinated transport while keeping SFU media methods
    const routed: Uint8Array[] = [];
    const coordPort = withCoordinatedInputs(
      {
        sendInputs: () => {},
        isConnected: () => true,
      },
      {
        sendInputs: (p) => routed.push(new Uint8Array(p)),
      },
    );
    assert.equal(coordPort.isConnected?.(), true);
    coordPort.sendInputs(new Uint8Array([1, 2]), 0);
    assert.equal(routed.length, 1);

    // dispose removes global _knNetsim cleanly without closing shared inner coordinator
    const fake2 = makeFakeTransport();
    const h2 = mountPlayNetsimDev({
      inner: fake2.adapter,
      location: { hostname: '127.0.0.1', search: '?debug=1' },
    });
    h2.dispose();
    assert.equal(Object.getOwnPropertyDescriptor(globalThis, '_knNetsim')?.value, undefined);
    assert.equal(fake2.getClosedCount(), 0);

    // Preserves `this` binding on class-based inner coordinators (isConnected & getMeasuredRttMs)
    class StatefulCoordinator {
      private readonly baseRtt = 22;
      private readonly alive = true;
      localSlot = 0;
      getActivePath(): 'direct-1v1' {
        return 'direct-1v1';
      }
      getRttMs() {
        return this.baseRtt;
      }
      sendInputs() {}
      sendControl() {}
      onInputs() {
        return () => {};
      }
      onControl() {
        return () => {};
      }
      switchPath() {}
      close() {}
      isConnected() {
        return this.alive;
      }
      getMeasuredRttMs() {
        return this.baseRtt;
      }
    }
    const stateful = new StatefulCoordinator();
    const h3 = mountPlayNetsimDev({
      inner: stateful,
      location: { hostname: '127.0.0.1', search: '?netsim=1' },
    });
    try {
      h3.controller?.enable({ delayMs: 15, dropRate: 0, jitterMs: 0 });
      const wrapped = h3.transport;
      assert.equal(
        'isConnected' in wrapped && typeof wrapped.isConnected === 'function' && wrapped.isConnected(),
        true,
      );
      assert.equal(
        'getMeasuredRttMs' in wrapped && typeof wrapped.getMeasuredRttMs === 'function' && wrapped.getMeasuredRttMs(1),
        22 + 30,
      );
    } finally {
      h3.dispose();
    }
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { TransportAdapter } from '../../web/netcode/transport-iface.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { mountRomSharingSession } from '../../web/play/rom-sharing-session.ts';
import { ControlTransferManager, type TransferEvent } from '../../web/transport/control-transfer-manager.ts';
import { computeSha256Hex } from '../../web/transport/resumable-transfer.ts';

const noop = () => {};
class FakeEl extends EventTarget {
  disabled = false;
  checked = false;
  hidden = true;
  textContent: string | null = '';
  private cls = new Set<string>();
  classList = {
    add: (c: string) => void this.cls.add(c),
    remove: (c: string) => void this.cls.delete(c),
    toggle: (c: string, f?: boolean) => (
      (f ?? !this.cls.has(c)) ? this.cls.add(c) : this.cls.delete(c),
      this.cls.has(c)
    ),
    contains: (c: string) => this.cls.has(c),
  };
}

const makeDoc = () => {
  const map = new Map<string, FakeEl>();
  for (const id of Object.values(PLAY_IDS)) map.set(id, new FakeEl());
  // SAFETY: minimal Document double with getElementById for RomSharingSession tests.
  const doc = Object.assign(Object.create(null), {
    getElementById: (id: string) => map.get(id) ?? null,
  }) satisfies object as Document;
  return { doc, map };
};

describe('Issue #719 RomSharingSession end-to-end', () => {
  it('connects host rom-offer, guest rom-accept/rom-request, ControlTransferManager.onEvent, and onRomReceived', async () => {
    const prevInput = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement');
    Object.defineProperty(globalThis, 'HTMLInputElement', { value: FakeEl, configurable: true, writable: true });
    try {
      const bytes = new Uint8Array(2048).map((_, i) => (i * 7) & 0xff);
      const sha256 = await computeSha256Hex(bytes);
      const view: RoomView = {
        roomId: 'RM07',
        roomVersion: 1,
        engineVersion: 'v2',
        mode: 'rollback',
        listed: false,
        hasPassword: false,
        captureAllowed: false,
        roomOwnerId: 'p0',
        matchHostSlot: 0,
        attemptId: 2,
        delay: 2,
        gameId: 'ssb64',
        romSha256: sha256,
        sessionSaveHash: null,
        spectatorCount: 0,
        state: 'lobby',
        seats: [0, 1, 2, 3].map((slot) => ({
          slot,
          pid: slot < 2 ? `p${slot}` : null,
          name: null,
          seatGeneration: 1,
          connected: slot < 2,
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: slot === 0,
          sealedAtFrame: null,
        })),
      };
      interface PeerNode {
        tp: Pick<TransportAdapter, 'localSlot' | 'sendControl' | 'onControl'>;
        transfers: ControlTransferManager;
        ctrl: Set<(from: number, msg: ControlMessage) => void>;
        link(other: PeerNode): void;
      }
      const makePeer = (localSlot: number): PeerNode => {
        const ctrl = new Set<(from: number, msg: ControlMessage) => void>();
        let peer: PeerNode | null = null;
        const tp: Pick<TransportAdapter, 'localSlot' | 'sendControl' | 'onControl'> = {
          localSlot,
          sendControl: (msg) => {
            for (const fn of peer?.ctrl ?? []) fn(localSlot, msg);
          },
          onControl: (fn) => (ctrl.add(fn), () => ctrl.delete(fn)),
        };
        // SAFETY: test double TransportAdapter provides only `localSlot`, `sendControl`, and `onControl` used by ControlTransferManager.
        const transfers = new ControlTransferManager({
          transport: tp as TransportAdapter,
          buffer: {
            getControlBufferedAmount: () => 0,
            onControlBufferLow: () => noop,
            hasControlBufferMonitor: () => false,
          },
          nowMs: () => 1000,
        });
        return {
          ctrl,
          tp,
          transfers,
          link(other) {
            peer = other;
          },
        };
      };
      const [hostPeer, guestPeer] = [makePeer(0), makePeer(1)];
      hostPeer.link(guestPeer);
      guestPeer.link(hostPeer);
      const [hostDom, guestDom] = [makeDoc(), makeDoc()];
      const received: Array<{ sha256: string; name: string; bytes: Uint8Array }> = [];
      const hostSession = mountRomSharingSession({
        doc: hostDom.doc,
        transfers: hostPeer.transfers,
        controlPort: hostPeer.tp,
        getSlot: () => 0,
      });
      const guestSession = mountRomSharingSession({
        doc: guestDom.doc,
        transfers: guestPeer.transfers,
        controlPort: guestPeer.tp,
        getSlot: () => 1,
        onRomReceived: (r) => received.push(r),
      });
      hostSession.syncRoomView(view);
      guestSession.syncRoomView(view);
      hostSession.setHostRom({ sha256, name: 'smash.z64', bytes });
      const optShare = hostDom.map.get(PLAY_IDS.optRomSharing)!;
      optShare.checked = true;
      optShare.dispatchEvent(new Event('change'));
      assert.equal(guestDom.map.get(PLAY_IDS.romSharingPrompt)?.hidden, false);
      guestDom.map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(received.length, 1);
      assert.equal(received[0]?.sha256, sha256);
      assert.deepEqual(received[0]?.bytes, bytes);
      hostSession.dispose();
      guestSession.dispose();
      hostPeer.transfers.dispose();
      guestPeer.transfers.dispose();
    } finally {
      if (prevInput) Object.defineProperty(globalThis, 'HTMLInputElement', prevInput);
      else Reflect.deleteProperty(globalThis, 'HTMLInputElement');
    }
  });

  it('rejects spoofed rom-offer, clears stale latestOffer on empty/disabled offer, and rejects invalid rom-request', async () => {
    const prevInput = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement');
    Object.defineProperty(globalThis, 'HTMLInputElement', { value: FakeEl, configurable: true, writable: true });
    try {
      const bytes = new Uint8Array(1024).fill(9);
      const sha256 = await computeSha256Hex(bytes);
      const view: RoomView = {
        roomId: 'RM08',
        roomVersion: 1,
        engineVersion: 'v2',
        mode: 'rollback',
        listed: false,
        hasPassword: false,
        captureAllowed: false,
        roomOwnerId: 'p0',
        matchHostSlot: 0,
        attemptId: 4,
        delay: 2,
        gameId: 'ssb64',
        romSha256: sha256,
        sessionSaveHash: null,
        spectatorCount: 0,
        state: 'lobby',
        seats: [0, 1, 2, 3].map((slot) => ({
          slot,
          pid: slot < 3 ? `p${slot}` : null,
          name: null,
          seatGeneration: 1,
          connected: slot < 3,
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: slot === 0,
          sealedAtFrame: null,
        })),
      };

      const sentGuest: ControlMessage[] = [];
      const guestCtrl = new Set<(from: number, msg: ControlMessage) => void>();
      const guestTp: Pick<TransportAdapter, 'localSlot' | 'sendControl' | 'onControl'> = {
        localSlot: 1,
        sendControl: (m) => void sentGuest.push(m),
        onControl: (fn) => (guestCtrl.add(fn), () => guestCtrl.delete(fn)),
      };
      // SAFETY: test double TransportAdapter provides only `localSlot`, `sendControl`, and `onControl`.
      const guestTransfers = new ControlTransferManager({
        transport: guestTp as TransportAdapter,
        buffer: {
          getControlBufferedAmount: () => 0,
          onControlBufferLow: () => noop,
          hasControlBufferMonitor: () => false,
        },
      });
      const guestDom = makeDoc();
      const guestSession = mountRomSharingSession({
        doc: guestDom.doc,
        transfers: guestTransfers,
        controlPort: guestTp,
        getSlot: () => 1,
      });
      guestSession.syncRoomView(view);

      // 1. Spoofed rom-offer from non-host slot 2 is ignored
      for (const fn of guestCtrl)
        fn(2, { type: 'rom-offer', attemptId: 4, sharingEnabled: true, romSha256: sha256, size: 1024 });
      assert.equal(guestDom.map.get(PLAY_IDS.romSharingPrompt)?.hidden, true);
      guestDom.map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));
      assert.equal(sentGuest.length, 0);

      // 2. Valid offer followed by size: 0 offer clears latestOffer
      for (const fn of guestCtrl)
        fn(0, { type: 'rom-offer', attemptId: 4, sharingEnabled: true, romSha256: sha256, size: 1024 });
      assert.equal(guestDom.map.get(PLAY_IDS.romSharingPrompt)?.hidden, false);
      for (const fn of guestCtrl)
        fn(0, { type: 'rom-offer', attemptId: 4, sharingEnabled: true, romSha256: sha256, size: 0 });
      guestDom.map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));
      assert.equal(sentGuest.length, 0);

      // Also sharingEnabled: false clears latestOffer after valid offer
      for (const fn of guestCtrl)
        fn(0, { type: 'rom-offer', attemptId: 4, sharingEnabled: true, romSha256: sha256, size: 1024 });
      for (const fn of guestCtrl)
        fn(0, { type: 'rom-offer', attemptId: 4, sharingEnabled: false, romSha256: null, size: 0 });
      guestDom.map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));
      assert.equal(sentGuest.length, 0);

      // 3. Host rejects invalid rom-request (mismatched slot vs transferId, out-of-range offset, mismatched attemptId)
      const hostCtrl = new Set<(from: number, msg: ControlMessage) => void>();
      const hostTp: Pick<TransportAdapter, 'localSlot' | 'sendControl' | 'onControl'> = {
        localSlot: 0,
        sendControl: noop,
        onControl: (fn) => (hostCtrl.add(fn), () => hostCtrl.delete(fn)),
      };
      let shareCalls = 0;
      const stubTransfers = {
        startSend: async () => (
          (shareCalls += 1),
          {
            transferId: '',
            recipientSlot: 1,
            totalBytes: 0,
            bytesSent: 0,
            pausedForBackpressure: false,
            cancelled: false,
            complete: false,
          }
        ),
        expectReceive: noop,
        resumeTransfer: () => ((shareCalls += 1), null),
        confirmDelivery: () => false,
        cancelAllSends: noop,
        cancelReceive: () => false,
        getNextExpectedOffset: () => null,
        syncRoomView: noop,
      };
      const hostDom = makeDoc();
      const hostSession = mountRomSharingSession({
        doc: hostDom.doc,
        transfers: stubTransfers,
        controlPort: hostTp,
        getSlot: () => 0,
      });
      hostSession.syncRoomView(view);
      hostSession.setHostRom({ sha256, name: 'smash.z64', bytes });
      const optShare = hostDom.map.get(PLAY_IDS.optRomSharing)!;
      optShare.checked = true;
      optShare.dispatchEvent(new Event('change'));

      const validTidSlot1 = `rom-4-1-${sha256.slice(0, 16)}`;
      for (const fn of hostCtrl) {
        fn(2, { type: 'rom-request', attemptId: 4, transferId: validTidSlot1, romSha256: sha256, offset: 0 }); // slot mismatch
        fn(1, { type: 'rom-request', attemptId: 4, transferId: validTidSlot1, romSha256: sha256, offset: 1025 }); // out-of-range offset
        fn(1, {
          type: 'rom-request',
          attemptId: 99,
          transferId: `rom-99-1-${sha256.slice(0, 16)}`,
          romSha256: sha256,
          offset: 0,
        }); // attemptId mismatch
      }
      assert.equal(shareCalls, 0);

      hostSession.dispose();
      guestSession.dispose();
      guestTransfers.dispose();
    } finally {
      if (prevInput) Object.defineProperty(globalThis, 'HTMLInputElement', prevInput);
      else Reflect.deleteProperty(globalThis, 'HTMLInputElement');
    }
  });

  it('handles ask-after-pause backoff, stalledForUser, handleReconnect, attemptId resets, and transport-ready offers', async () => {
    const prevInput = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement');
    Object.defineProperty(globalThis, 'HTMLInputElement', { value: FakeEl, configurable: true, writable: true });
    try {
      const bytes = new Uint8Array(1024).fill(3);
      const sha256 = await computeSha256Hex(bytes);
      const makeView = (attemptId: number, s1Connected = true): RoomView => ({
        roomId: 'RM09',
        roomVersion: 1,
        engineVersion: 'v2',
        mode: 'rollback',
        listed: false,
        hasPassword: false,
        captureAllowed: false,
        roomOwnerId: 'p0',
        matchHostSlot: 0,
        attemptId,
        delay: 2,
        gameId: 'ssb64',
        romSha256: sha256,
        sessionSaveHash: null,
        spectatorCount: 0,
        state: 'lobby',
        seats: [0, 1, 2, 3].map((slot) => ({
          slot,
          pid: slot < 2 ? `p${slot}` : null,
          name: null,
          seatGeneration: 1,
          connected: slot === 0 || (slot === 1 && s1Connected),
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: slot === 0,
          sealedAtFrame: null,
        })),
      });

      const sentGuest: ControlMessage[] = [];
      const guestCtrl = new Set<(from: number, msg: ControlMessage) => void>();
      const evListeners = new Set<(ev: TransferEvent) => void>();
      let expectedOffset: number | null = 0;
      const guestTransfers = {
        startSend: async () => ({
          transferId: '',
          recipientSlot: 0,
          totalBytes: 0,
          bytesSent: 0,
          pausedForBackpressure: false,
          cancelled: false,
          complete: false,
        }),
        expectReceive: noop,
        resumeTransfer: () => null,
        confirmDelivery: () => false,
        cancelAllSends: noop,
        cancelReceive: () => false,
        getNextExpectedOffset: () => expectedOffset,
        syncRoomView: noop,
        onEvent: (fn: (ev: TransferEvent) => void) => (evListeners.add(fn), () => evListeners.delete(fn)),
      };
      const retries: Array<() => void> = [];
      let cancelledBackoffs = 0;
      const guestDom = makeDoc();
      const guestSession = mountRomSharingSession({
        doc: guestDom.doc,
        transfers: guestTransfers,
        controlPort: {
          sendControl: (m) => void sentGuest.push(m),
          onControl: (fn) => (guestCtrl.add(fn), () => guestCtrl.delete(fn)),
        },
        getSlot: () => 1,
        scheduleRetry: (cb) => {
          retries.push(cb);
          return () => {
            cancelledBackoffs += 1;
          };
        },
      });
      guestSession.syncRoomView(makeView(4));
      for (const fn of guestCtrl)
        fn(0, { type: 'rom-offer', attemptId: 4, sharingEnabled: true, romSha256: sha256, size: 1024 });
      guestDom.map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));
      assert.equal(sentGuest.length, 1);

      const tid4 = `rom-4-1-${sha256.slice(0, 16)}`;
      const emitCancel = (reason: 'error' | 'attempt-closed' = 'error') => {
        for (const fn of evListeners)
          fn({ type: 'cancelled', transferId: tid4, role: 'receiver', reason, remote: false });
      };
      // 1. ask-after-pause schedules backoff retry -> firing re-sends rom-request; retry exhaustion sets stalledForUser
      expectedOffset = 256;
      emitCancel();
      assert.equal(retries.length, 1);
      assert.equal(guestDom.map.get(PLAY_IDS.romTransferRetry)?.hidden, true);
      retries.shift()!();
      assert.equal(sentGuest.length, 2);
      assert.equal(sentGuest[1]?.type === 'rom-request' ? sentGuest[1].offset : -1, 256);

      for (let i = 0; i < 2; i++) {
        emitCancel();
        retries.shift()!();
      }
      emitCancel();
      assert.equal(guestDom.map.get(PLAY_IDS.romTransferRetry)?.hidden, false);

      // 2. handleReconnect() & disconnected->connected seat sync resume active paused transfer
      guestSession.handleReconnect();
      assert.equal(sentGuest.length, 5);
      emitCancel();
      guestSession.syncRoomView(makeView(4, false));
      guestSession.syncRoomView(makeView(4, true));
      assert.equal(sentGuest.length, 6);

      // 3. New attemptId clears latestOffer/hostSharingEnabled + cancels backoff, and stale-attempt offer is rejected
      emitCancel();
      const beforeCancel = cancelledBackoffs;
      guestSession.syncRoomView(makeView(5));
      assert.ok(cancelledBackoffs > beforeCancel);
      assert.equal(guestDom.map.get(PLAY_IDS.romSharingPrompt)?.hidden, true);
      for (const fn of guestCtrl)
        fn(0, { type: 'rom-offer', attemptId: 4, sharingEnabled: true, romSha256: sha256, size: 1024 });
      assert.equal(guestDom.map.get(PLAY_IDS.romSharingPrompt)?.hidden, true);
      guestDom.map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));
      assert.equal(sentGuest.length, 6);

      // 4. Host skips premature lastAnnouncedKey when isConnected() === false until onTransportConnected() fires
      const sentHost: ControlMessage[] = [];
      let connected = false;
      const hostDom = makeDoc();
      const hostSession = mountRomSharingSession({
        doc: hostDom.doc,
        transfers: guestTransfers,
        controlPort: {
          sendControl: (m) => void sentHost.push(m),
          onControl: () => noop,
          isConnected: () => connected,
        },
        getSlot: () => 0,
      });
      hostSession.syncRoomView(makeView(5));
      hostSession.setHostRom({ sha256, name: 'smash.z64', bytes });
      const optShare = hostDom.map.get(PLAY_IDS.optRomSharing)!;
      optShare.checked = true;
      optShare.dispatchEvent(new Event('change'));
      hostSession.syncRoomView(makeView(5));
      assert.equal(sentHost.length, 0);

      connected = true;
      hostSession.onTransportConnected();
      assert.equal(sentHost.length, 1);

      // 5. Issue #723: when matchHostSlot !== roomOwnerId seat, isHostForView agrees with resolveHostSlot
      const mismatchView: RoomView = { ...makeView(6), matchHostSlot: 0, roomOwnerId: 'p1' };
      const ownerGuestDom = makeDoc();
      const ownerGuestSent: ControlMessage[] = [];
      const ownerGuestSession = mountRomSharingSession({
        doc: ownerGuestDom.doc,
        transfers: guestTransfers,
        controlPort: {
          sendControl: (m) => void ownerGuestSent.push(m),
          onControl: () => noop,
          isConnected: () => true,
        },
        getSlot: () => 1,
      });
      ownerGuestSession.syncRoomView(mismatchView);
      ownerGuestSession.setHostRom({ sha256, name: 'smash.z64', bytes });
      assert.equal(ownerGuestDom.map.get(PLAY_IDS.optRomSharing)?.disabled, true);
      ownerGuestDom.map.get(PLAY_IDS.optRomSharing)!.checked = true;
      ownerGuestDom.map.get(PLAY_IDS.optRomSharing)!.dispatchEvent(new Event('change'));
      assert.equal(ownerGuestSent.length, 0);

      ownerGuestSession.dispose();
      hostSession.dispose();
      guestSession.dispose();
    } finally {
      if (prevInput) Object.defineProperty(globalThis, 'HTMLInputElement', prevInput);
      else Reflect.deleteProperty(globalThis, 'HTMLInputElement');
    }
  });
});

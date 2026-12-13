import assert from 'node:assert/strict';
import test from 'node:test';
import { ClientWsMessageSchema, type RoomView } from '../../shared/protocol/room-schemas.ts';
import { RoomWsClient, WS_CLOSE_SERVICE_RESTART, type MinimalWebSocket } from '../../web/transport/room-ws-client.ts';

const mkView = (v: number, seated: boolean): RoomView => ({
  roomId: 'WS0001',
  roomVersion: v,
  engineVersion: 'v2',
  mode: 'rollback',
  listed: true,
  hasPassword: false,
  captureAllowed: false,
  roomOwnerId: seated ? 'p1' : 'p2',
  matchHostSlot: null,
  attemptId: 0,
  delay: 2,
  gameId: 'ssb64',
  romSha256: null,
  sessionSaveHash: null,
  spectatorCount: seated ? 0 : 1,
  state: 'lobby',
  seats: [0, 1, 2, 3].map((slot) => ({
    slot,
    pid: slot === 0 && seated ? 'p1' : null,
    name: slot === 0 && seated ? 'Alice' : null,
    seatGeneration: slot === 0 && seated ? 1 : 0,
    connected: slot === 0 && seated,
    disconnectedAtMs: null,
    sfuOnlyPreferred: false,
    romReady: false,
    sealedAtFrame: null,
  })),
});

test('#743: rejected release-slot keeps token/player role until room-view confirms unseated & onReconnectingChange', () => {
  const sockets: Array<MinimalWebSocket & { sent: string[] }> = [];
  const recon: boolean[] = [];
  let retry: (() => void) | null = null;
  const c = new RoomWsClient({
    url: 'wss://example.test/room/WS0001',
    pid: 'p1',
    name: 'Alice',
    role: 'player',
    sfuOnlyPreferred: false,
    capabilities: ['rollback-v2'],
    createWebSocket: () => {
      const s: MinimalWebSocket & { sent: string[] } = {
        readyState: 1,
        sent: [],
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (d) => void s.sent.push(d),
        close: () => {},
      };
      return (sockets.push(s), s);
    },
    scheduleReconnect: (_ms, fn) => void (retry = fn),
    onRoomView: () => {},
    onReconnectingChange: (r) => void recon.push(r),
  });
  c.connect();
  sockets[0]!.onopen?.();
  const joined = {
    type: 'joined',
    role: 'player',
    slot: 0,
    seatGeneration: 1,
    reconnectToken: 'tok-p1',
    view: mkView(1, true),
  };
  sockets[0]!.onmessage?.({ data: JSON.stringify(joined) });
  assert.equal(c.sendReleaseSlot(), true);
  assert.equal(c.getReconnectToken(), 'tok-p1');
  sockets[0]!.onmessage?.({ data: JSON.stringify({ type: 'error', code: 'RELEASE_SLOT_REJECTED', message: 'busy' }) });
  sockets[0]!.onclose?.({ code: WS_CLOSE_SERVICE_RESTART, reason: 'drop-1' });
  assert.deepEqual(recon, [true]);
  retry!();
  sockets[1]!.onopen?.();
  const j1 = ClientWsMessageSchema.parse(JSON.parse(sockets[1]!.sent[0]!));
  assert.deepEqual(j1.type === 'join' ? [j1.role, j1.reconnectToken] : [], ['player', 'tok-p1']);
  sockets[1]!.onmessage?.({ data: JSON.stringify({ ...joined, view: mkView(2, true) }) });
  assert.deepEqual(recon, [true, false]);
  assert.equal(c.sendReleaseSlot(), true);
  sockets[1]!.onmessage?.({ data: JSON.stringify({ type: 'room-view', view: mkView(3, false) }) });
  assert.equal(c.getReconnectToken(), null);
  sockets[1]!.onclose?.({ code: WS_CLOSE_SERVICE_RESTART, reason: 'drop-2' });
  retry!();
  sockets[2]!.onopen?.();
  const j2 = ClientWsMessageSchema.parse(JSON.parse(sockets[2]!.sent[0]!));
  assert.deepEqual(j2.type === 'join' ? [j2.role, j2.reconnectToken] : [], ['spectator', undefined]);
  c.close();
  assert.deepEqual(recon, [true, false, true, false]);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkPeerJson, checkPeerText, checkRelay, textKind } from '../../web/src/peer-protocol.ts';

const ok = (channel: 'lockstep' | 'sync-state' | 'rom-transfer', text: string): void => {
  assert.equal(checkPeerText(channel, text).issue, null, text);
};
const bad = (channel: 'lockstep' | 'sync-state' | 'rom-transfer', text: string): void => {
  assert.notEqual(checkPeerText(channel, text).issue, null, text);
};

// ── control strings, as web/static/netplay-rollback.js builds them ───────────

test('the bare control words match', () => {
  for (const word of ['ready', 'emu-ready', 'late-join-pause', 'late-join-resume', 'late-join-ready', 'leaving']) {
    ok('lockstep', word);
  }
  ok('lockstep', 'peer-resumed');
  ok('lockstep', 'sync-request-full');
  ok('lockstep', 'sync-request-manual');
  bad('sync-state', 'sync-request-manual');
  bad('lockstep', 'ready:1');
  bad('lockstep', 'Ready');
});

test('unreachable names the slot a guest cannot reach (specs/start_group.qnt, reportApart)', () => {
  ok('lockstep', 'unreachable:2');
  bad('lockstep', 'unreachable:');
  bad('lockstep', 'unreachable:-1');
  bad('lockstep', 'unreachable:two');
});

test('left-out names the slot the host left out of the start (specs/start_group.qnt)', () => {
  ok('lockstep', 'left-out:2');
  ok('lockstep', 'left-out:3');
  bad('lockstep', 'left-out:');
  bad('lockstep', 'left-out:-1');
  bad('lockstep', 'left-out:two');
  bad('lockstep', 'left-out:1:2');
  // A lockstep word only: the sync-state channel carries state.
  bad('sync-state', 'left-out:2');
});

test('roster carries a frame and the slots in play', () => {
  ok('lockstep', 'roster:1840:0,1,3');
  ok('lockstep', 'roster:0:0');
  // No slots: `${frame}:${[].join(',')}`.
  ok('lockstep', 'roster:12:');
  bad('lockstep', 'roster:12');
  bad('lockstep', 'roster:12:0,,1');
  bad('lockstep', 'roster:x:0');
});

test('menu and phase messages carry integers', () => {
  ok('lockstep', 'phase:412:7:1');
  ok('lockstep', 'menu-ready:300:16');
  ok('lockstep', 'resend:77');
  ok('lockstep', 'rb-delay:3');
  ok('lockstep', 'rb-delay:0'); // a solo match a friend joins runs at 0
  ok('lockstep', 'rb-init-frame:0');
  ok('lockstep', 'sync-request-full-at:980');
  // The number of the request that follows it.
  ok('lockstep', 'sync-request-id:3');
  ok('lockstep', 'sync-base-ack:1');
  bad('lockstep', 'sync-base-ack:');
  bad('lockstep', 'sync-base-ack:-1');
  bad('sync-state', 'sync-base-ack:1');
  bad('lockstep', 'sync-request-id:');
  bad('lockstep', 'sync-request-id:-1');
  bad('lockstep', 'phase:412:7');
  bad('lockstep', 'menu-ready:300:NaN');
  bad('lockstep', 'resend:undefined');
  bad('lockstep', 'rb-delay:');
});

test('rollback checks: hashes are signed integers, the game hash optional', () => {
  ok('lockstep', 'rb-check:1200:-889275714:305419896');
  ok('lockstep', 'rb-check:1200:4294967295');
  bad('lockstep', 'rb-check:1200');
  bad('lockstep', 'rb-check:1200:0xdeadbeef');
});

test('confirmed rollback checks: frame and both hashes, unsigned', () => {
  ok('lockstep', 'rb-final:1200:3405691582:0');
  ok('lockstep', 'rb-final:0:4294967295:305419896');
  bad('lockstep', 'rb-final:1200:3405691582');
  bad('lockstep', 'rb-final:1200:-5:0');
  bad('lockstep', 'rb-final:-1:5:0');
  bad('lockstep', 'rb-final:1200:0xdeadbeef:0');
});

test('block, region and sub-hash lists are hex', () => {
  ok('lockstep', 'rb-blocks:1200:00000000deadbeef0badf00d');
  ok('lockstep', 'rb-blocks:1200:');
  bad('lockstep', 'rb-blocks:1200:deadbee');
  ok('lockstep', 'rb-regions:1200:1a2b,ffffffff,0');
  bad('lockstep', 'rb-regions:1200:1a2b,,0');
  ok('lockstep', 'rb-subhash:1200:3:aa,bb,cc');
  bad('lockstep', 'rb-subhash:1200:aa,bb');
});

test('only the lockstep channel admits the three input transport modes', () => {
  ok('lockstep', 'rb-transport:reliable');
  ok('lockstep', 'rb-transport:unreliable');
  ok('lockstep', 'rb-transport:dual');
  bad('sync-state', 'rb-transport:dual');
  bad('lockstep', 'rb-transport:fast');
});

test('the sync-state channel has its own headers', () => {
  ok('sync-state', 'sync-start:900:23:1:0');
  ok('sync-state', 'sync-regions-start:900:4');
  // The request the state that follows answers.
  ok('sync-state', 'sync-answer-id:3');
  ok('sync-state', 'sync-base-id:0:1');
  ok('sync-state', 'sync-base-id:4:5');
  bad('sync-state', 'sync-base-id:0');
  bad('sync-state', 'sync-base-id:-1:1');
  bad('lockstep', 'sync-base-id:0:1');
  ok('sync-state', 'sync-request-id:3');
  bad('sync-state', 'sync-answer-id:x');
  bad('sync-state', 'sync-start:900:23:yes:no');
  bad('sync-state', 'sync-start:900:23:1');
  // A lockstep word on the wrong channel is unknown there.
  assert.equal(checkPeerText('sync-state', 'rb-check:1:2').kind, 'sync-state (unknown)');
  bad('sync-state', '{"type":"digest"}');
});

test('an unknown control string is a mismatch and its text is not echoed', () => {
  const verdict = checkPeerText('lockstep', 'secret-token-abc:123');
  assert.equal(verdict.kind, 'lockstep (unknown)');
  assert.ok(verdict.issue !== null && !verdict.issue.includes('secret-token-abc'));
  assert.equal(textKind('rb-check:1:2:3'), 'rb-check');
  assert.equal(textKind('ready'), 'ready');
});

test('every string the engine dispatches on is in the grammar', () => {
  // The dispatchers compare `e.data` with a word or test a `prefix:`. A new
  // one added there without a line in peer-protocol.ts fails here.
  const engine = readFileSync(new URL('../../web/static/netplay-rollback.js', import.meta.url), 'utf8');
  // `(?<!typeof )` skips the `typeof e.data === 'string'` type tests.
  const words = [...engine.matchAll(/(?<!typeof )e\.data === '([a-z-]+)'/g)].map((m) => m[1] ?? '');
  const prefixes = [...engine.matchAll(/e\.data\.startsWith\('([a-z-]+):'\)/g)].map((m) => m[1] ?? '');
  assert.ok(words.length >= 8 && prefixes.length >= 12, 'the dispatchers were not found');
  for (const kind of new Set([...words, ...prefixes])) {
    const onLockstep = checkPeerText('lockstep', kind).kind !== 'lockstep (unknown)';
    const onSync = checkPeerText('sync-state', kind).kind !== 'sync-state (unknown)';
    assert.ok(onLockstep || onSync, `${kind} is dispatched by the engine but not described`);
  }
});

// ── JSON on a DataChannel ───────────────────────────────────────────────────

test('JSON messages on the lockstep channel match by type', () => {
  ok('lockstep', JSON.stringify({ type: 'delay-ping', ts: 15234.300000011921 }));
  ok('lockstep', JSON.stringify({ type: 'delay-pong', ts: 15234.3 }));
  const caps = { rdpReplaySkip: true, trueRollback: true, inputModel: 2, stateBackend: 'split-rdram' };
  ok('lockstep', JSON.stringify({ type: 'lockstep-ready', delay: 2, extraDelay: 0, caps }));
  ok('lockstep', JSON.stringify({ type: 'lockstep-ready', delay: 2, fixedDelay: 2, caps }));
  bad('lockstep', JSON.stringify({ type: 'lockstep-ready', delay: 2, fixedDelay: '2', caps }));
  ok(
    'lockstep',
    JSON.stringify({ type: 'lockstep-ready', delay: 2, extraDelay: 0, caps: { ...caps, startupDrain: true } }),
  );
  ok('lockstep', JSON.stringify({ type: 'digest', frame: 600, hashes: [1, 2, 3], replayMeta: null }));
  ok('lockstep', JSON.stringify({ type: 'rom-accepted' }));
  bad('lockstep', JSON.stringify({ type: 'delay-ping' }));
  bad('lockstep', JSON.stringify({ type: 'digest', frame: 600, hashes: 'abc' }));
  bad('lockstep', '{"type":"delay-ping",');
  assert.equal(checkPeerText('lockstep', '{"type":"made-up"}').kind, 'lockstep (unknown type)');
  assert.equal(checkPeerText('lockstep', '{"ts":1}').kind, 'lockstep (no type)');
});

test('the ROM transfer channel carries three JSON messages', () => {
  ok('rom-transfer', JSON.stringify({ type: 'rom-resume', offset: 0 }));
  ok('rom-transfer', JSON.stringify({ type: 'rom-header', name: 'Smash.z64', size: 16777216, hash: 'ab'.repeat(32) }));
  ok('rom-transfer', JSON.stringify({ type: 'rom-header', name: 'Smash.z64', size: 16777216 }));
  ok('rom-transfer', JSON.stringify({ type: 'rom-complete' }));
  bad('rom-transfer', JSON.stringify({ type: 'rom-header', name: 'Smash.z64' }));
  bad('rom-transfer', JSON.stringify({ type: 'rom-resume', offset: '0' }));
  bad('rom-transfer', 'ready');
});

// ── relayed Socket.IO events ────────────────────────────────────────────────

const issueOf = (event: string, data: Parameters<typeof checkRelay>[1]): string | null | undefined =>
  checkRelay(event, data)?.issue;

test('data-message relays match by type', () => {
  assert.equal(issueOf('data-message', { type: 'mode-select', mode: 'streaming' }), null);
  assert.equal(issueOf('data-message', { type: 'mode-select', mode: 'lockstep' }), null);
  assert.equal(issueOf('data-message', { type: 'mode-select', mode: 'classic' }), null);
  assert.notEqual(issueOf('data-message', { type: 'mode-select', mode: 'turbo' }), null);
  assert.equal(issueOf('data-message', { type: 'rom-accepted', sender: 'sid-guest' }), null);
  assert.equal(issueOf('data-message', { type: 'request-late-join', requesterSid: 'sid-guest' }), null);
  assert.equal(issueOf('data-message', { type: 'late-join-ready', senderSid: 'sid-guest' }), null);
  const lateJoinReady = { type: 'streaming-late-join-ready', senderSid: 'sid-guest', isSpectator: true };
  assert.equal(issueOf('data-message', lateJoinReady), null);
  const request = { type: 'sync-request-full-socket', targetSid: 'h', requesterSid: 'g', reason: 'stall', frame: 9 };
  assert.equal(issueOf('data-message', request), null);
  // Numbered, and as a page that does not number its requests sends it.
  assert.equal(issueOf('data-message', { ...request, requestId: 3 }), null);
  assert.notEqual(issueOf('data-message', { ...request, requestId: '3' }), null);
  assert.notEqual(issueOf('data-message', { type: 'request-late-join' }), null);
  assert.equal(checkRelay('data-message', { type: 'made-up' })?.kind, 'data-message (unknown type)');
});

test('state transfers over Socket.IO match with and without their sidecars', () => {
  const saveState = {
    type: 'save-state',
    frame: 0,
    stateFormat: 'kn-sync',
    sourceRuntimeFamily: 'chromium',
    hiddenWords: [1, 2, 3],
    audioFifo: { head: 0 },
    data: 'H4sIAAAAAAAAA...',
    saveRam: null,
    toPlayers: true,
  };
  assert.equal(issueOf('data-message', saveState), null);
  assert.equal(issueOf('data-message', { ...saveState, hle: 'AQI=' }), null);
  assert.notEqual(issueOf('data-message', { ...saveState, hle: 123 }), null);
  assert.equal(issueOf('data-message', { type: 'save-state', frame: 0, data: 'H4sI' }), null);
  assert.notEqual(issueOf('data-message', { type: 'save-state', frame: 0 }), null);
  const lateJoin = {
    type: 'late-join-state',
    targetSid: 'sid-guest',
    frame: 4200,
    data: 'H4sI',
    effectiveDelay: 3,
    rbTransport: 'unreliable',
    rngValues: { a: 1 },
    saveRam: 'H4sI',
  };
  assert.equal(issueOf('data-message', lateJoin), null);
  // The host says its C engine runs (a delay of 0 included); a host from
  // before sends nothing, and the field is the schema's, so not anything goes.
  assert.equal(issueOf('data-message', { ...lateJoin, effectiveDelay: 0, cEngine: true }), null);
  assert.notEqual(issueOf('data-message', { ...lateJoin, cEngine: 'yes' }), null);
  const syncState = {
    type: 'sync-state-socket',
    targetSid: 'g',
    senderSid: 'h',
    frame: 900,
    full: true,
    proactive: false,
    reason: 'socket-sync',
    rawSize: 3500000,
    compressedSize: 900000,
    data: 'H4sI',
  };
  assert.equal(issueOf('data-message', syncState), null);
  assert.equal(issueOf('data-message', { ...syncState, requestId: 3 }), null);
  assert.notEqual(issueOf('data-message', { ...syncState, full: 'yes' }), null);
  // The hidden words and HLE state taken with the state; an older host sends neither.
  const extras = { hiddenWords: [1, 4294967295], hle: 'AQID' };
  assert.equal(issueOf('data-message', { ...syncState, ...extras }), null);
  assert.notEqual(issueOf('data-message', { ...syncState, hiddenWords: 'x' }), null);
  assert.notEqual(issueOf('data-message', { ...syncState, hle: [1, 2] }), null);
});

test("signal relays carry a sender; the server's own renegotiate request does not", () => {
  const offer = { type: 'offer', sdp: 'v=0...' };
  assert.equal(issueOf('webrtc-signal', { sender: 'a', target: 'b', offer, reconnect: true }), null);
  const startupRetry = { sender: 'a', target: 'b', offer, reconnect: true, startupReconnect: true };
  assert.equal(issueOf('webrtc-signal', startupRetry), null);
  assert.notEqual(issueOf('webrtc-signal', { ...startupRetry, startupReconnect: 'yes' }), null);
  assert.equal(issueOf('webrtc-signal', { sender: 'a', target: 'b', answer: { type: 'answer', sdp: 'v=0' } }), null);
  const candidate = { candidate: 'candidate:1 1 udp ...', sdpMid: '0', sdpMLineIndex: 0 };
  assert.equal(issueOf('webrtc-signal', { sender: 'a', target: 'b', candidate }), null);
  assert.equal(issueOf('webrtc-signal', { sender: 'a', target: 'b', candidate: null }), null);
  assert.equal(checkRelay('webrtc-signal', { requestRenegotiate: true })?.kind, 'webrtc-signal (renegotiate)');
  assert.notEqual(issueOf('webrtc-signal', { target: 'b', offer }), null);
  assert.equal(issueOf('rom-signal', { sender: 'a', target: 'b', offer }), null);
  assert.notEqual(issueOf('rom-signal', { requestRenegotiate: true }), null);
  assert.equal(checkRelay('users-updated', {}), null);
});

test('a renegotiate request relayed from a peer is still held to the relay schema', () => {
  // The server whitelists `requestRenegotiate` on relays and adds `sender`.
  const relayed = { sender: 'a', target: 'b', requestRenegotiate: true };
  assert.equal(checkRelay('webrtc-signal', relayed)?.kind, 'webrtc-signal');
  assert.equal(issueOf('webrtc-signal', relayed), null);
  assert.notEqual(issueOf('webrtc-signal', { ...relayed, offer: 'not-a-description' }), null);
  assert.notEqual(issueOf('webrtc-signal', { ...relayed, candidate: 7 }), null);
});

test('checkPeerJson names the route and type', () => {
  assert.deepEqual(checkPeerJson('rom-transfer', { type: 'rom-complete' }), {
    kind: 'rom-transfer rom-complete',
    issue: null,
  });
});

test('inputs-settled carries the frame alone, whether or not inputs follow it', () => {
  // _settleInputsAtResync sends it after every state the guest applies, with
  // its own inputs (if any) as separate binary packets: the host's
  // escalation push is answered by it (specs/ask_escalation.qnt).
  ok('lockstep', 'inputs-settled:1168');
  // `from` is Math.max(0, frame - DELAY_FRAMES): a state at the first frames.
  ok('lockstep', 'inputs-settled:0');
  bad('lockstep', 'inputs-settled:');
  bad('lockstep', 'inputs-settled:NaN');
});

test('dropped names why the host dropped the player', () => {
  ok('lockstep', 'dropped:desync');
  ok('lockstep', 'dropped:host');
  bad('lockstep', 'dropped:');
  bad('lockstep', 'dropped:anything');
  bad('lockstep', 'dropped');
});

test('resync extras carry hidden words and base64 HLE bytes, either part empty', () => {
  ok('sync-state', 'sync-extras:0,1,4294967295:AQID');
  ok('sync-state', 'sync-extras:1:AQI=');
  ok('sync-state', 'sync-extras::AQ==');
  ok('sync-state', 'sync-extras:7:');
  ok('sync-state', 'sync-extras::');
  ok('sync-state', 'sync-extras:1:AQIDBA==');
  for (const text of [
    'sync-extras',
    'sync-extras:1',
    'sync-extras:-1:',
    'sync-extras:1,:',
    'sync-extras:1:A=A',
    'sync-extras:1:AQ:x',
    // Not whole quartets: atob throws on these.
    'sync-extras::A',
    'sync-extras::AQIDB',
    'sync-extras::AQ=',
  ])
    bad('sync-state', text);
  // Only the state channel carries it.
  bad('lockstep', 'sync-extras:1:AQ==');
});

test('recovery attempt metadata is separate from legacy headers and rejects malformed IDs', () => {
  ok('sync-state', 'sync-recovery-id:17');
  ok('sync-state', 'sync-start:1000:2:1:0');
  ok('lockstep', 'recovery-settled:997:17');
  ok('lockstep', 'inputs-settled:997');
  for (const id of ['-1', '1.5', 'NaN', '1x', '', '1:2']) {
    bad('sync-state', `sync-recovery-id:${id}`);
    bad('lockstep', `recovery-settled:997:${id}`);
  }
});

test('protected reconnect uses a dedicated request and an atomic full-state header', () => {
  ok('lockstep', 'reconnect-sync-request-v1:19');
  bad('sync-state', 'reconnect-sync-request-v1:19');
  bad('lockstep', 'reconnect-sync-request-v1:-1');
  bad('lockstep', 'reconnect-sync-request-v1:19:20');
  ok('sync-state', 'sync-start:520:2:1:0:19');
  ok('sync-state', 'sync-start:520:2:1:0');
  bad('sync-state', 'sync-start:520:2:1:0:19:20');
  bad('sync-state', 'sync-start:520:2:0:0:19');
  bad('sync-state', 'sync-start:520:2:1:1:19');
  bad('sync-state', 'sync-start:520:2:1:0:0');
  assert.equal(
    checkPeerJson('data-message', {
      type: 'reconnect-sync-request-v1-socket',
      targetSid: 'host',
      requesterSid: 'guest',
      matchId: 'current-match',
      requestId: 19,
    }).issue,
    null,
  );
  assert.notEqual(
    checkPeerJson('data-message', {
      type: 'reconnect-sync-request-v1-socket',
      targetSid: 'host',
      requesterSid: 'guest',
      requestId: 19,
    }).issue,
    null,
  );
});

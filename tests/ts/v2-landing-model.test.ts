import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as io from '../../web/landing/landing-io.ts';
import * as lm from '../../web/landing/landing-model.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const room = (over: Partial<lm.BoardRoom> = {}): lm.BoardRoom => ({
  room_code: 'RM1',
  status: 'lobby',
  player_count: 2,
  max_players: 4,
  spectator_count: 0,
  max_spectators: 16,
  host_name: 'Alice',
  game: 'Super Smash Bros. 64',
  started_at: null,
  frame_url: null,
  frame_age_s: null,
  ...over,
});
const roomJson = (): io.JsonValue => ({
  room_code: 'RM1',
  status: 'lobby',
  player_count: 2,
  max_players: 4,
  spectator_count: 0,
  max_spectators: 16,
  host_name: 'Alice',
  game: 'Super Smash Bros. 64',
  started_at: null,
  frame_url: null,
  frame_age_s: null,
});

describe('v2 landing-model & landing-io', () => {
  it('projects board state, signatures, featured room, actions, frames, and codes', () => {
    assert.deepEqual(lm.BOARD_STATES, ['loading', 'live', 'empty', 'error']);
    assert.equal(`${lm.stateAfterFailedList('loading')}:${lm.stateAfterFailedList('live')}`, 'error:live');
    assert.equal(`${lm.refreshesOnReturn(false, 'loading')}:${lm.refreshesOnReturn(false, 'live')}`, 'false:true');
    assert.equal(
      `${lm.liveText(0, true)}|${lm.liveText(3, false)}`,
      'no open rooms right now|3 people playing right now',
    );
    assert.equal(`${lm.weekText(1)}|${lm.weekText(null)}`, '1 match this week|');
    const r1 = room({ room_code: 'A1', status: 'playing', started_at: 1000, frame_url: '/f.webp', frame_age_s: 31 });
    const r2 = room({ room_code: 'B2', status: 'playing', started_at: 2000, player_count: 4 });
    assert.equal(lm.featuredRoom([r2, r1])?.room_code, 'A1');
    assert.match(lm.featuredWhy(r1), /open slot/);
    assert.match(lm.featuredWhy(r2), /when a slot does/);
    assert.equal(lm.statusText(r1, 1000 * 1000 + 180_000), 'in game · 3 min');
    assert.equal(`${lm.frameUrl('', r1)}|${lm.isStaleFrame(r1)}`, '/f.webp|true');
    assert.equal(lm.rowSignature(r1), lm.rowSignature({ ...r1, frame_age_s: 2 }));
    assert.deepEqual(
      lm.roomActions(r1, false).map((a) => `${a.act}:${a.primary}`),
      ['watch:false', 'join:true'],
    );
    assert.deepEqual(
      lm.roomActions(r1, true).map((a) => `${a.act}:${a.primary}`),
      ['watch:true', 'join:false'],
    );
    assert.equal(lm.codeFromInput(' https://kn.test/join?room=AbC123 '), 'AbC123');
    assert.equal(
      `${lm.codeFromInput('ab-12!')}|${lm.isVideoId('dQw4w9WgXcQ')}|${lm.isVideoId('bad/id')}`,
      'AB12|true|false',
    );
  });

  it('builds play URLs preserving ?sfu=, computes marks/stick pose, and decodes wire payloads', () => {
    assert.equal(lm.buildPlayUrl('RM1', { role: 'host' }), '/play/play-v2.html?room=RM1&role=host');
    assert.equal(
      lm.buildPlayUrl('RM1', { role: 'host', sfu: 'livekit' }),
      '/play/play-v2.html?room=RM1&role=host&sfu=livekit',
    );
    assert.equal(lm.buildPlayUrl('RM1', { spectate: true, sfu: 'evil' }), '/play/play-v2.html?room=RM1&role=spectator');
    const ret = lm.buildPlayUrl('RM1', { returnPlayer: 'p1', sfu: 'livekit' });
    assert.equal(ret, '/play/play-v2.html?room=RM1&sfu=livekit#returnPlayer=p1');
    assert.equal(lm.parseSfuChoice('?sfu=cloudflare-realtime'), 'cloudflare-realtime');
    assert.equal(
      `${lm.parseSfuChoice('?sfu=evil')}|${lm.MARKS.length}:${lm.nextMarkIndex(6)}:${lm.stillAt('seats')}`,
      'null|7:0:3',
    );
    assert.equal(lm.markIndexFor(0, 'v1'), lm.markIndexFor(0, 'v1'));
    assert.equal(`${lm.stickPose(16, 4).dir}:${lm.stickPose(16, 16).dir}`, 'n:');
    assert.equal(lm.decodeBoardRooms([roomJson(), { status: 'lobby' }]).length, 1);
    assert.equal(lm.decodePublicStats([1]), null);
    assert.equal(lm.parseCreatedRoomResponse({ roomId: 'NEW1' }), 'NEW1');
    assert.equal(lm.parseCreatedRoomResponse({ roomId: '' }), null);
    const seat: lm.SeatLookup = {
      role: 'host',
      room_name: 'One',
      returnDeadline: 2000,
      serverTime: 1000,
      player_name: 'A',
      slot: 0,
    };
    const links = lm.buildHostReturnLinks([{ key: 'k1', code: 'RM1', pid: 'p1', room: seat, remainingSec: 65 }], {
      sfu: 'livekit',
    });
    assert.equal(links[0]?.timerText, 'Room closes in 1:05');
    assert.equal(links[0]?.href, '/play/play-v2.html?room=RM1&returnHost=1&sfu=livekit');
    const claimsB64 = btoa(JSON.stringify({ kind: 'reconnect', roomId: 'RM1', pid: 'p1', exp: 2000 }))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
    const tok = `${claimsB64}.${'A'.repeat(43)}`;
    assert.deepEqual(lm.parseReconnectClaims('RM1', tok, 1000), { persistentId: 'p1', token: tok });
    assert.equal(lm.parseReconnectClaims('RM2', tok, 1000), null);
  });

  it('handles createRoom (?sfu=), bounded fetchJson deadline, safe storage fallback, and source hygiene', async () => {
    const seenBodies: string[] = [];
    const fetchImpl: io.LandingFetch = async (_u, init) => {
      seenBodies.push(init.body ?? '');
      return { ok: true, status: 201, json: async () => ({ roomId: 'RM99' }) };
    };
    const url = await io.createRoom(fetchImpl, '', 'livekit', 1_000, new AbortController().signal);
    assert.equal(url, '/play/play-v2.html?room=RM99&role=host&sfu=livekit');
    assert.deepEqual(JSON.parse(seenBodies[0] ?? '{}'), {
      roomName: 'Open room',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
      sfuProvider: 'livekit',
    });
    const urlNoSfu = await io.createRoom(fetchImpl, '', null, 1_000, new AbortController().signal);
    assert.equal(urlNoSfu, '/play/play-v2.html?room=RM99&role=host');
    assert.deepEqual(JSON.parse(seenBodies[1] ?? '{}'), {
      roomName: 'Open room',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
    });
    let aborted = false;
    const stall: io.LandingFetch = (_u, init) =>
      new Promise(() => init.signal?.addEventListener('abort', () => (aborted = true)));
    await assert.rejects(io.fetchJson(stall, '/list', {}, 15, new AbortController().signal), /aborted/);
    const store = io.createSafeStorage({
      get localStorage(): Storage {
        throw new Error('blocked');
      },
    });
    store.set('localStorage', 'k1', 'v1');
    assert.equal(`${aborted}|${store.get('localStorage', 'k1')}|${store.keys('localStorage', 'k')}`, 'true|v1|k1');
    const badRe = /\.style\.|\.cssText|\bwindow\.|\binnerHTML\b|:\s*any\b|\bas\s+any\b/;
    assert.doesNotMatch(readFileSync(`${ROOT}web/landing/landing-model.ts`, 'utf8'), badRe);
    assert.doesNotMatch(readFileSync(`${ROOT}web/landing/landing-io.ts`, 'utf8'), badRe);
  });
});

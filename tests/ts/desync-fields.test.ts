import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import {
  decodeDesyncDigest,
  decodePackedDesyncDigest,
  encodePackedDesyncDigest,
  PACKED_DIGEST_TYPE,
} from '../../web/src/desync-digest.ts';
import { checkPeerText } from '../../web/src/peer-protocol.ts';
import { REPEATED_INPUT_HISTORY_CAP } from '../../web/src/input-wire.ts';
import {
  FIELD_COUNT,
  MATCH_PHASE_FIELD,
  fieldEligibleInPhase,
  fieldName,
  fieldsToFlag,
  slotForField,
} from '../../web/src/desync-fields.ts';
import type { SceneIds } from '../../web/src/address-maps.ts';
import {
  createDesyncDetector,
  type DesyncConfirmed,
  type DesyncSuspect,
  type DetectorCore,
  type DetectorPage,
  type DetectorPeer,
} from '../../web/src/page/desync-detector.ts';
import { lcg } from './load-shared.ts';

// The rule takes the game's own scene numbers; these tests use SSB64's.
const SCENE_IN_GAME_VS = 22;
const SCENE_STAGE_VS = 21;
const SCENE_CSS_VS = 16;

const never = (): number[] => Array.from({ length: FIELD_COUNT }, () => -1);
const hashes = (seed: number): number[] => Array.from({ length: FIELD_COUNT }, (_, fid) => seed * 100 + fid);

test('RTT probes negotiate wire formats on the selected channel with a compatible decoder', () => {
  const source = readFileSync(new URL('../../web/static/netplay-rollback.js', import.meta.url), 'utf8');
  const pingStart = source.indexOf('  const sendNextPing =');
  const pingEnd = source.indexOf('  const handleDelayPong =', pingStart);
  const replyStart = source.indexOf("} else if (msg.type === 'delay-ping') {");
  const replyEnd = source.indexOf("} else if (msg.type === 'delay-pong')", replyStart);
  assert.ok(pingStart >= 0 && pingEnd > pingStart && replyStart >= 0 && replyEnd > replyStart);

  const messages: unknown[] = [];
  const send = (message: string) => messages.push(JSON.parse(message));
  const dc = { send };
  const peer = { dc, _rttPingCount: 0 };
  const accepted: (typeof dc)[] = [];
  const historyChannels = new WeakSet<typeof dc>();
  const detectors = {
    legacy: {},
    packed: { packedDigestType: PACKED_DIGEST_TYPE, notePackedDigestChannel: (ch: typeof dc) => accepted.push(ch) },
  };
  const page = (detector: keyof typeof detectors) => ({
    KNDesync: detectors[detector],
    KNCore: detector === 'packed' ? { repeatedInputHistoryCap: REPEATED_INPUT_HISTORY_CAP } : {},
  });
  const ping = (detector: keyof typeof detectors) =>
    vm.runInNewContext(`{ ${source.slice(pingStart, pingEnd)} sendNextPing(peer); }`, {
      window: page(detector),
      peer,
      performance: { now: () => 100 },
    });
  const reply = (ch: typeof dc, detector: keyof typeof detectors) => {
    const msg = { type: 'delay-ping', ts: 50, packedDigestV1: true, [REPEATED_INPUT_HISTORY_CAP]: true };
    vm.runInNewContext(`try { if (false) { ${source.slice(replyStart, replyEnd)} } } catch (_) {}`, {
      peer,
      ch,
      window: page(detector),
      _repeatInputHistoryChannels: historyChannels,
      msg,
    });
  };

  ping('legacy');
  reply(dc, 'legacy');
  assert.deepEqual(messages.splice(0), [
    { type: 'delay-ping', ts: 100 },
    { type: 'delay-pong', ts: 50 },
  ]);
  assert.equal(historyChannels.has(dc), false);

  ping('packed');
  const previous = peer.dc;
  peer.dc = { send };
  reply(previous, 'packed');
  reply(peer.dc, 'packed');
  assert.deepEqual(messages, [
    { type: 'delay-ping', ts: 100, packedDigestV1: true, [REPEATED_INPUT_HISTORY_CAP]: true },
    { type: 'delay-pong', ts: 50 },
    { type: 'delay-pong', ts: 50 },
  ]);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0], peer.dc);
  assert.equal(historyChannels.has(previous), false);
  assert.equal(historyChannels.has(peer.dc), true);
});

test('field names and slots follow the registry layout', () => {
  const names = Array.from({ length: FIELD_COUNT }, (_, fid) => fieldName(fid));
  assert.deepEqual(names, [
    ...Array.from({ length: 4 }, () => 'stocks'),
    ...Array.from({ length: 4 }, () => 'character_id'),
    ...Array.from({ length: 4 }, () => 'css_cursor'),
    ...Array.from({ length: 4 }, () => 'css_selected'),
    'rng',
    'match_phase',
    'vs_battle_hdr',
    'physics_motion',
    'ft_buffer',
  ]);
  const slots = Array.from({ length: FIELD_COUNT }, (_, fid) => slotForField(fid));
  assert.deepEqual(slots, [0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3, null, null, null, null, null]);
});

test('a phase mismatch is the only thing flagged for the frame', () => {
  const a = hashes(1);
  const b = hashes(2);
  assert.deepEqual(
    fieldsToFlag(a, b, SCENE_IN_GAME_VS, 100, never(), 60, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS),
    [MATCH_PHASE_FIELD],
  );
});

test('equal digests flag nothing, in any scene', () => {
  for (const phase of [0, SCENE_CSS_VS, SCENE_STAGE_VS, SCENE_IN_GAME_VS]) {
    assert.deepEqual(
      fieldsToFlag(hashes(1), hashes(1), phase, 100, never(), 60, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS),
      [],
    );
  }
});

test('battle fields are flagged only in a battle, select-screen fields only there, ft_buffer and boot scenes never', () => {
  const a = hashes(1);
  const b = hashes(2);
  b[MATCH_PHASE_FIELD] = a[MATCH_PHASE_FIELD]!;
  // ft_buffer (20) is excluded even in battle.
  assert.deepEqual(
    fieldsToFlag(a, b, SCENE_IN_GAME_VS, 100, never(), 60, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS),
    [0, 1, 2, 3, 4, 5, 6, 7, 16, 18, 19],
  );
  assert.deepEqual(
    fieldsToFlag(a, b, SCENE_CSS_VS, 100, never(), 60, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS),
    [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
  );
  assert.deepEqual(
    fieldsToFlag(a, b, SCENE_STAGE_VS, 100, never(), 60, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS),
    [4, 5, 6, 7, 16],
  );
  // Boot, splash, and transition scenes never flag character_id, rng, or anything else when match_phase matches.
  for (const unstableScene of [0, 1, 10, 23]) {
    assert.deepEqual(
      fieldsToFlag(a, b, unstableScene, 100, never(), 60, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS),
      [],
    );
  }
});

test("another game's scene numbers decide which fields count", () => {
  const a = hashes(1);
  const b = hashes(2);
  b[MATCH_PHASE_FIELD] = a[MATCH_PHASE_FIELD]!;
  // A game whose battle is scene 5, character select is scene 9, and stage select is scene 11.
  assert.deepEqual(fieldsToFlag(a, b, 5, 100, never(), 60, 5, 9, 11), [0, 1, 2, 3, 4, 5, 6, 7, 16, 18, 19]);
  assert.deepEqual(fieldsToFlag(a, b, 9, 100, never(), 60, 5, 9, 11), [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  assert.deepEqual(fieldsToFlag(a, b, 11, 100, never(), 60, 5, 9, 11), [4, 5, 6, 7, 16]);
  // SSB64's battle scene means nothing to it.
  assert.deepEqual(fieldsToFlag(a, b, SCENE_IN_GAME_VS, 100, never(), 60, 5, 9, 11), []);
});

test('a field flagged within the dedup window stays quiet until it has passed', () => {
  const a = hashes(1);
  const b = hashes(1);
  b[16] = 7;
  const last = never();
  // Never-flagged fields bypass the dedup window even on early frames (< dedupWindow).
  assert.deepEqual(
    fieldsToFlag(a, b, SCENE_STAGE_VS, 10, last, 600, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS),
    [16],
  );
  last[16] = 100;
  assert.deepEqual(
    fieldsToFlag(a, b, SCENE_STAGE_VS, 699, last, 600, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS),
    [],
  );
  assert.deepEqual(
    fieldsToFlag(a, b, SCENE_STAGE_VS, 700, last, 600, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS),
    [16],
  );
});

test('fieldsToFlag keeps its contract on random digests', () => {
  const next = lcg(21);
  for (let n = 0; n < 20000; n++) {
    const a = Array.from({ length: FIELD_COUNT }, () => next() % 3);
    const b = Array.from({ length: FIELD_COUNT }, () => next() % 3);
    const last = Array.from({ length: FIELD_COUNT }, () => (next() % 200) - 1);
    const phase = [0, SCENE_CSS_VS, SCENE_STAGE_VS, SCENE_IN_GAME_VS][next() % 4]!;
    const frame = next() % 260;
    const flagged = fieldsToFlag(a, b, phase, frame, last, 60, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS);
    if (a[MATCH_PHASE_FIELD] !== b[MATCH_PHASE_FIELD]) {
      assert.deepEqual(flagged, [MATCH_PHASE_FIELD]);
      continue;
    }
    // Exactly the fields that differ, mean something here and are not muted.
    const expected: number[] = [];
    for (let fid = 0; fid < FIELD_COUNT; fid++) {
      if (
        a[fid] !== b[fid] &&
        fieldEligibleInPhase(fid, phase, SCENE_IN_GAME_VS, SCENE_CSS_VS, SCENE_STAGE_VS) &&
        (last[fid]! < 0 || frame - last[fid]! >= 60)
      )
        expected.push(fid);
    }
    assert.deepEqual(flagged, expected);
  }
});

// ── The detector itself ───────────────────────────────────────────────────

/** Something a peer could send in place of a digest. */
type MalformedDigest =
  | null
  | string
  | { frame?: number | string; hashes?: (number | string | null)[] | string | null; replayMeta?: string | number };

// The engine's rollback window in the scripted match: digests are for the
// frame this many ticks back.
const CONFIRM_WINDOW = 7;
// FNV-1a of one byte: what the core's match_phase hash is for a scene.
const sceneHash = (scene: number): number => Math.imul(0x811c9dc5 ^ scene, 0x01000193) >>> 0;
const SSB64: SceneIds = { characterSelect: SCENE_CSS_VS, stageSelect: 21, battle: SCENE_IN_GAME_VS };

/**
 * Run the detector (web/src/page/desync-detector.ts) through a scripted
 * match against one peer whose digests now and then differ, and return every
 * suspect it emits. `malformed`, if given, is sent as that peer's digest
 * every tenth frame. `scenes`, if given, is another ROM's scene numbering,
 * handed over with an address map as the engine does.
 */
const runDetector = (
  mode: string,
  isLocalHost: boolean,
  malformed?: readonly MalformedDigest[],
  scenes?: SceneIds,
  packed = false,
): DesyncSuspect[] => {
  const slot = isLocalHost ? 1 : 0;
  const peer: DetectorPeer = { slot, dc: { readyState: 'open', send: () => undefined } };
  const page: DetectorPage = {
    KNState: { isLocalHost, matchId: 'm1', peers: { peerA: { slot } } },
    _peers: { peerA: peer },
  };
  const detector = createDesyncDetector(page);

  const ids = scenes ?? SSB64;
  const sceneAt = (frame: number): number =>
    frame < 500 ? ids.characterSelect : frame < 1200 ? ids.battle : ids.stageSelect;
  // The match_phase hash says which scene a frame was in; the detector reads
  // the scene from the digest, since a digest is a rollback window old.
  const local = (fid: number, frame: number): number =>
    fid === MATCH_PHASE_FIELD ? sceneHash(sceneAt(frame)) : fid * 1000 + (frame % 7) + 1;
  const perSlot = (base: number) => (slot: number, frame: number) => local(base + slot, frame);
  const installed: number[][] = [];
  const module = {
    _kn_hash_stocks: perSlot(0),
    _kn_hash_character_id: perSlot(4),
    _kn_hash_css_cursor: perSlot(8),
    _kn_hash_css_selected: perSlot(12),
    _kn_hash_rng: (frame: number) => local(16, frame),
    _kn_hash_match_phase: (frame: number) => local(17, frame),
    _kn_hash_vs_battle_hdr: (frame: number) => local(18, frame),
    _kn_hash_physics_motion: (frame: number) => local(19, frame),
    _kn_hash_ft_buffer: (frame: number) => local(20, frame),
    _kn_get_pre_replay_hash: () => 0,
    _kn_get_post_replay_hash: () => 0,
    _kn_get_last_replay_target_frame: () => -1,
    _kn_get_last_replay_final_frame: () => -1,
    _kn_get_replay_frame_hash: () => 0,
    _kn_get_last_replay_length: () => 0,
    _kn_get_scene_curr: () => sceneAt(0),
    _malloc: () => 64,
    _free: () => undefined,
    _kn_field_map_set: () => 1,
    HEAPU32: { set: (values: readonly number[]) => void installed.push([...values]) },
  } satisfies DetectorCore;

  const suspects: DesyncSuspect[] = [];
  detector.events.addEventListener('desync-suspect', (event) => {
    if (event instanceof CustomEvent) suspects.push(structuredClone(event.detail));
  });
  if (scenes) {
    const rom = { name: 'other-rom', values: [1, 2, 3], scenes, battleStatus: { offset: 0, ongoing: 1, pointer: 0 } };
    detector.init(module, mode, rom);
    assert.deepEqual(installed, [[1, 2, 3]], "the ROM's address map is handed to the core");
  } else {
    detector.init(module, mode);
  }
  detector.setConfirmWindow(CONFIRM_WINDOW);
  const next = lcg(2026);
  for (let frame = 0; frame < 1500; frame++) {
    detector.tick(frame);
    const theirs = Array.from({ length: FIELD_COUNT }, (_, fid) => local(fid, frame));
    const r = next() % 100;
    if (r < 12) theirs[next() % FIELD_COUNT] = 99;
    if (r === 12) theirs[MATCH_PHASE_FIELD] = 98;
    if (packed) {
      const packet = encodePackedDesyncDigest({ frame, hashes: theirs });
      assert.ok(packet);
      detector.onPackedPeerDigest('peerA', JSON.parse(packet));
    } else detector.onPeerDigest('peerA', { frame, hashes: theirs });
    if (malformed && frame % 10 === 0) detector.onPeerDigest('peerA', malformed[(frame / 10) % malformed.length]!);
  }
  return suspects;
};

const digestOf = (suspects: DesyncSuspect[]): string =>
  createHash('sha256').update(JSON.stringify(suspects)).digest('hex');

// What kn-desync-detector.js on main emitted for this script at 9cb2e8b,
// where the flag decision was still inline in it (digests for the frame a
// rollback window back, the scene read from the digest): the number of
// suspects and a hash of all of them, per comparison mode. The detector has
// since moved to TypeScript and must still emit exactly these.
const GOLDEN: { mode: string; isLocalHost: boolean; count: number; sha256: string }[] = [
  {
    mode: 'B',
    isLocalHost: false,
    count: 41,
    sha256: '1c7039f60d26cf4652bc9e7fb31a95b0bb44e5b1d61f889debddada2ebbbafa7',
  },
  {
    mode: 'B',
    isLocalHost: true,
    count: 41,
    sha256: '1c7039f60d26cf4652bc9e7fb31a95b0bb44e5b1d61f889debddada2ebbbafa7',
  },
  {
    mode: 'C',
    isLocalHost: true,
    count: 12,
    sha256: '44d53eae0300760621529ecd30708841821e823aa042492dffe4fe4d610d17d7',
  },
  {
    mode: 'C',
    isLocalHost: false,
    count: 12,
    sha256: '493f3182155d4bcedb3fee685b46f30cb196f76cd1c005076319fead5bd9b21a',
  },
];

test('the detector emits deterministic suspects with ft_buffer excluded and 600-frame dedup', () => {
  for (const g of GOLDEN) {
    const where = `mode ${g.mode}, ${g.isLocalHost ? 'host' : 'guest'}`;
    const suspects = runDetector(g.mode, g.isLocalHost);
    assert.equal(suspects.length, g.count, where);
    assert.equal(digestOf(suspects), g.sha256, where);
    assert.ok(g.count >= 7, `${where}: the script should produce suspects to compare`);
  }
});

test("a ROM with its own scene numbers is gated on those, not on SSB64's", () => {
  // The same match under a map whose battle and character-select scenes have
  // other numbers (and whose stage select is SSB64's battle id): the same
  // fields are flagged on the same frames.
  const others: SceneIds = { characterSelect: 40, stageSelect: SCENE_IN_GAME_VS, battle: 42 };
  const what = (s: DesyncSuspect) => [s.frame, s.field, s.slot, s.trigger];
  for (const g of GOLDEN) {
    const where = `mode ${g.mode}, ${g.isLocalHost ? 'host' : 'guest'}`;
    assert.deepEqual(
      runDetector(g.mode, g.isLocalHost, undefined, others).map(what),
      runDetector(g.mode, g.isLocalHost).map(what),
      where,
    );
  }
});

// ── Digests from a peer are decoded before they are compared ──────────────

const fullHashes = (): number[] => Array.from({ length: FIELD_COUNT }, (_, fid) => fid + 1);

const MALFORMED: readonly MalformedDigest[] = [
  null,
  'digest',
  {},
  { frame: 30 },
  { frame: 30, hashes: null },
  { frame: 30, hashes: 'abc' },
  { frame: 30, hashes: [1, 2, 3] },
  { frame: 30, hashes: fullHashes().map(String) },
  { frame: 30, hashes: [...fullHashes().slice(1), null] },
  { frame: '30', hashes: fullHashes() },
  { frame: 30.5, hashes: fullHashes() },
  { hashes: fullHashes() },
];

test('a digest that is not one is dropped', () => {
  for (const g of GOLDEN) {
    const where = `mode ${g.mode}, ${g.isLocalHost ? 'host' : 'guest'}`;
    // Every malformed digest is dropped, so the suspects are exactly those of
    // the same match without them. Before, some of these threw inside the
    // DataChannel handler and a short `hashes` flagged every missing field.
    assert.equal(digestOf(runDetector(g.mode, g.isLocalHost, MALFORMED)), g.sha256, where);
  }
});

test('decodeDesyncDigest accepts what the detector sends and nothing else', () => {
  for (const bad of MALFORMED) assert.equal(decodeDesyncDigest(bad), null, JSON.stringify(bad));
  // The message as sent: a type tag, the digest, and no replay data.
  assert.deepStrictEqual(decodeDesyncDigest({ type: 'digest', frame: 7, hashes: fullHashes(), replayMeta: null }), {
    frame: 7,
    hashes: fullHashes(),
    replayMeta: null,
  });
  const replayMeta = {
    target: 100,
    final: 104,
    length: 4,
    pre: fullHashes(),
    post: fullHashes(),
    firstTrajectoryDivergence: {
      offset: 2,
      absoluteFrame: 103,
      fieldId: 16,
      field: 'rng',
      slot: null,
      replayHash: 5,
      forwardHash: 6,
    },
  };
  assert.deepStrictEqual(decodeDesyncDigest({ frame: 7, hashes: fullHashes(), replayMeta })?.replayMeta, replayMeta);
  // Replay data is forwarded with a desync report, so it must fit as well.
  assert.equal(decodeDesyncDigest({ frame: 7, hashes: fullHashes(), replayMeta: 'x' }), null);
  assert.equal(decodeDesyncDigest({ frame: 7, hashes: fullHashes(), replayMeta: { ...replayMeta, pre: ['a'] } }), null);
});

test('packed digests keep the same finalized-frame suspects in both modes', () => {
  for (const g of GOLDEN) {
    assert.equal(digestOf(runDetector(g.mode, g.isLocalHost, undefined, undefined, true)), g.sha256);
  }
});

test('packed digests carry exact unsigned field and replay hashes', () => {
  const hashes = fullHashes();
  const pre = hashes.map((hash, i) => (i % 3 ? hash : 0xffffffff));
  const post = pre.map((hash, i) => (i % 2 ? hash : 0));
  const replayMeta = { target: 42, final: 44, length: 2, pre, post, firstTrajectoryDivergence: null };
  for (const meta of [null, replayMeta, { ...replayMeta, pre: pre.map(() => 0), post: post.map(() => 0xffffffff) }]) {
    const digest = { frame: 37, hashes, replayMeta: meta };
    const packet = encodePackedDesyncDigest(digest);
    assert.ok(packet);
    assert.equal(checkPeerText('lockstep', packet).issue, null);
    assert.deepStrictEqual(decodePackedDesyncDigest(JSON.parse(packet)), digest);
  }
  assert.equal(encodePackedDesyncDigest({ frame: 0x100000000, hashes, replayMeta }), null);
  assert.equal(encodePackedDesyncDigest({ frame: 37, hashes: [...hashes, 0], replayMeta }), null);
});

test('packed digests reject invalid Base64, replay masks and trailing words', () => {
  const hashes = fullHashes();
  const replayMeta = { target: 42, final: 44, length: 2, pre: hashes, post: hashes, firstTrajectoryDivergence: null };
  const packet = encodePackedDesyncDigest({ frame: 37, hashes, replayMeta });
  assert.ok(packet);
  const message = JSON.parse(packet);
  assert.notEqual(checkPeerText('lockstep', JSON.stringify({ ...message, data: '////' })).issue, null);
  assert.notEqual(
    checkPeerText('lockstep', JSON.stringify({ ...message, data: message.data.replace(/^./, '!') })).issue,
    null,
  );
  assert.notEqual(checkPeerText('lockstep', JSON.stringify({ ...message, type: 'digest' })).issue, null);
  const bytes = Buffer.from(message.data, 'base64');
  assert.equal(
    decodePackedDesyncDigest({ type: PACKED_DIGEST_TYPE, data: bytes.subarray(0, -4).toString('base64') }),
    null,
  );
  assert.equal(
    decodePackedDesyncDigest({
      type: PACKED_DIGEST_TYPE,
      data: Buffer.concat([bytes, Buffer.alloc(4)]).toString('base64'),
    }),
    null,
  );
  bytes.writeUInt32LE(2 ** FIELD_COUNT, bytes.length - 4);
  assert.equal(decodePackedDesyncDigest({ type: PACKED_DIGEST_TYPE, data: bytes.toString('base64') }), null);
});

test('a resync that runs frames again drops the digests built for them', () => {
  const page: DetectorPage = { KNState: { isLocalHost: false, matchId: 'm1', peers: {} }, _peers: {} };
  const detector = createDesyncDetector(page);
  const digests = detector._testHooks.localDigests;
  for (const frame of [100, 110, 120, 130]) digests.set(frame, { frame, hashes: [frame] });
  detector.forgetFrom(120);
  assert.deepEqual([...digests.keys()], [100, 110]);
});

test('multi-frame confirmation (K_confirm = 3) and 600-frame episode hysteresis', () => {
  const logs: string[] = [];
  const confirmed: DesyncConfirmed[] = [];
  const suspects: DesyncSuspect[] = [];
  const peer: DetectorPeer = { slot: 1, dc: { readyState: 'open', send: () => undefined } };
  const page: DetectorPage = {
    KNState: { isLocalHost: true, matchId: 'm-r2', peers: { peerA: { slot: 1 } } },
    _peers: { peerA: peer },
    _knSyncLog: (msg) => logs.push(msg),
  };
  const detector = createDesyncDetector(page);
  assert.equal(detector._testHooks.CONFIG.confirmThreshold, 3);
  assert.equal(detector._testHooks.CONFIG.dedupWindowFrames, 600);

  let currentScene = SCENE_IN_GAME_VS;
  const localHash = (fid: number): number => (fid === MATCH_PHASE_FIELD ? sceneHash(currentScene) : fid * 10 + 1);
  const perSlot = (base: number) => (slot: number) => localHash(base + slot);
  const module: DetectorCore = {
    _kn_hash_stocks: perSlot(0),
    _kn_hash_character_id: perSlot(4),
    _kn_hash_css_cursor: perSlot(8),
    _kn_hash_css_selected: perSlot(12),
    _kn_hash_rng: () => localHash(16),
    _kn_hash_match_phase: () => localHash(17),
    _kn_hash_vs_battle_hdr: () => localHash(18),
    _kn_hash_physics_motion: () => localHash(19),
    _kn_hash_ft_buffer: () => localHash(20),
    _kn_get_pre_replay_hash: () => 0,
    _kn_get_post_replay_hash: () => 0,
    _kn_get_last_replay_target_frame: () => -1,
    _kn_get_last_replay_final_frame: () => -1,
    _kn_get_replay_frame_hash: () => 0,
    _kn_get_last_replay_length: () => 0,
    _kn_get_scene_curr: () => currentScene,
  };
  detector.events.addEventListener('desync-suspect', (e) => {
    if (e instanceof CustomEvent) suspects.push(e.detail);
  });
  detector.events.addEventListener('desync-confirmed', (e) => {
    if (e instanceof CustomEvent) confirmed.push(e.detail);
  });

  detector.init(module, 'B');
  detector.setConfirmWindow(0);

  const sendFrame = (frame: number, overrides: Record<number, number> = {}) => {
    detector.tick(frame);
    const frameHashes = Array.from({ length: FIELD_COUNT }, (_, fid) => overrides[fid] ?? localHash(fid));
    detector.onPeerDigest('peerA', { frame, hashes: frameHashes });
  };

  // 1-2 frame transient glitch emits an early suspect (before frame 599) but never emits desync-confirmed.
  sendFrame(10, { 0: 999 });
  assert.equal(suspects.length, 1, 'never-flagged field must emit suspect immediately before frame 599');
  assert.equal(suspects[0]?.frame, 10);
  sendFrame(11, { 0: 999 });
  assert.equal(confirmed.length, 0);

  // Re-convergence resets the streak; 2 more frames still do not confirm.
  sendFrame(12, {});
  sendFrame(13, { 0: 999 });
  sendFrame(14, { 0: 999 });
  assert.equal(confirmed.length, 0);

  // 3rd consecutive mismatch confirms once, then episode hysteresis suppresses repeats for >=600 frames.
  sendFrame(15, { 0: 999 });
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0]?.field, 'stocks');
  assert.equal(confirmed[0]?.slot, 0);
  assert.equal(confirmed[0]?.streak, 3);
  assert.equal(confirmed[0]?.trigger, 'confirmed');
  assert.ok(logs.some((l) => l.includes('confirmed frame=15 field=stocks slot=0 streak=3 trigger=confirmed')));

  // Continued mismatch in the same active episode does not re-emit even past 600 frames until re-convergence/resync/scene change.
  sendFrame(16, { 0: 999 });
  sendFrame(700, { 0: 999 });
  assert.equal(suspects.length, 2, 'second suspect fires once dedupWindowFrames (600) has passed since frame 10');
  assert.equal(confirmed.length, 1);

  // Re-converge at frame 701 -> episode clears; 3 more mismatches can confirm again because >=600 frames passed since frame 15.
  sendFrame(701, {});
  sendFrame(702, { 0: 999 });
  sendFrame(703, { 0: 999 });
  assert.equal(confirmed.length, 1);
  sendFrame(704, { 0: 999 });
  assert.equal(confirmed.length, 2);

  // Re-converge within 600 frames -> episode hysteresis suppresses re-confirm until forgetFrom() or scene change.
  sendFrame(705, {});
  sendFrame(706, { 0: 999 });
  sendFrame(707, { 0: 999 });
  sendFrame(708, { 0: 999 });
  assert.equal(confirmed.length, 2);

  // Resync (forgetFrom) resets hysteresis so a fresh 3-frame mismatch confirms immediately.
  detector.forgetFrom(700);
  sendFrame(709, { 0: 999 });
  sendFrame(710, { 0: 999 });
  sendFrame(711, { 0: 999 });
  assert.equal(confirmed.length, 3);

  // Scene change resets episode & hysteresis too.
  currentScene = SCENE_CSS_VS;
  sendFrame(712, { 8: 888 });
  sendFrame(713, { 8: 888 });
  sendFrame(714, { 8: 888 });
  assert.equal(confirmed.length, 4);
  assert.equal(confirmed[3]?.field, 'css_cursor');

  // ft_buffer mismatches never emit suspect or confirmed.
  sendFrame(715, { 20: 777 });
  sendFrame(716, { 20: 777 });
  sendFrame(717, { 20: 777 });
  assert.equal(confirmed.length, 4);
  assert.equal(
    suspects.some((s) => s.field === 'ft_buffer'),
    false,
  );
});

test('delayed digests from another peer in a different scene do not erase a peer streak', () => {
  const confirmed: DesyncConfirmed[] = [];
  const peerA: DetectorPeer = { slot: 1, dc: { readyState: 'open', send: () => undefined } };
  const peerB: DetectorPeer = { slot: 2, dc: { readyState: 'open', send: () => undefined } };
  const page: DetectorPage = {
    KNState: { isLocalHost: true, matchId: 'm-3p', peers: { peerA: { slot: 1 }, peerB: { slot: 2 } } },
    _peers: { peerA, peerB },
  };
  const detector = createDesyncDetector(page);

  const sceneForFrame = (frame: number): number => (frame < 100 ? SCENE_CSS_VS : SCENE_IN_GAME_VS);
  const localHash = (fid: number, frame: number): number =>
    fid === MATCH_PHASE_FIELD ? sceneHash(sceneForFrame(frame)) : fid * 10 + 1;
  const perSlot = (base: number) => (slot: number, frame: number) => localHash(base + slot, frame);
  const module: DetectorCore = {
    _kn_hash_stocks: perSlot(0),
    _kn_hash_character_id: perSlot(4),
    _kn_hash_css_cursor: perSlot(8),
    _kn_hash_css_selected: perSlot(12),
    _kn_hash_rng: (frame) => localHash(16, frame),
    _kn_hash_match_phase: (frame) => localHash(17, frame),
    _kn_hash_vs_battle_hdr: (frame) => localHash(18, frame),
    _kn_hash_physics_motion: (frame) => localHash(19, frame),
    _kn_hash_ft_buffer: (frame) => localHash(20, frame),
    _kn_get_pre_replay_hash: () => 0,
    _kn_get_post_replay_hash: () => 0,
    _kn_get_last_replay_target_frame: () => -1,
    _kn_get_last_replay_final_frame: () => -1,
    _kn_get_replay_frame_hash: () => 0,
    _kn_get_last_replay_length: () => 0,
    _kn_get_scene_curr: () => SCENE_IN_GAME_VS,
  };
  detector.events.addEventListener('desync-confirmed', (e) => {
    if (e instanceof CustomEvent) confirmed.push(e.detail);
  });

  detector.init(module, 'C');
  detector.setConfirmWindow(0);

  // Build local digests across CSS (frames 90, 96) and battle (frames 102, 108, 114).
  for (const frame of [90, 96, 102, 108, 114]) {
    detector.tick(frame);
  }
  const hashesFor = (frame: number, overrides: Record<number, number> = {}) =>
    Array.from({ length: FIELD_COUNT }, (_, fid) => overrides[fid] ?? localHash(fid, frame));

  // Interleave peerA battle mismatches with delayed peerB CSS digests: peerB's scene must not reset peerA's streak.
  detector.onPeerDigest('peerA', { frame: 102, hashes: hashesFor(102, { 0: 999 }) });
  detector.onPeerDigest('peerB', { frame: 90, hashes: hashesFor(90) });
  detector.onPeerDigest('peerA', { frame: 108, hashes: hashesFor(108, { 0: 999 }) });
  detector.onPeerDigest('peerB', { frame: 96, hashes: hashesFor(96) });
  assert.equal(confirmed.length, 0);
  detector.onPeerDigest('peerA', { frame: 114, hashes: hashesFor(114, { 0: 999 }) });
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0]?.field, 'stocks');
  assert.equal(confirmed[0]?.frame, 114);
  assert.equal(confirmed[0]?.streak, 3);
});

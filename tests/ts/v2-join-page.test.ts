import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as io from '../../web/join/join-io.ts';
import { mountJoinV2Dom } from '../../web/join/index.ts';
import * as jm from '../../web/join/join-model.ts';

const HTML_PATH = fileURLToPath(new URL('../../web/join/join-v2.html', import.meta.url));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const room = (over: Partial<io.RoomLookup> = {}): io.RoomLookup => ({
  status: 'lobby',
  player_count: 2,
  max_players: 4,
  host_name: 'Alice',
  game_id: 'ssb64',
  romName: null,
  closed: false,
  ...over,
});
const inv = (code = 'ABC123', spectate = false, sfu: jm.SfuChoice | null = null): jm.InviteParams => ({
  code,
  spectate,
  sfu,
});
const loc = (q = '?room=ABC123') => ({ search: q, href: `https://kn.test/join${q}` });
const evalState = (over: Partial<jm.JoinInput> = {}) =>
  jm.evaluateJoinState({ invite: inv(), room: room(), supported: true, lookupFailed: false, ...over });

describe('v2 /join model', () => {
  it('parseInviteParams, detectInAppBrowser and buildPlayLink handle inputs & ?sfu=', () => {
    assert.deepEqual(jm.parseInviteParams('?room=ABC123'), { code: 'ABC123', spectate: false, sfu: null });
    const p = jm.parseInviteParams('?room=abc&spectate=1&sfu=livekit');
    assert.equal(`${p.code}|${p.spectate}|${p.sfu}`, 'abc|true|livekit');
    assert.equal(jm.parseInviteParams('?room=ABC123&sfu=cloudflare-realtime').sfu, 'cloudflare-realtime');
    assert.equal(jm.parseInviteParams('?room=ABC123&sfu=evil').sfu, null);
    assert.equal(jm.parseInviteParams('?room=ABC123&spectate=true').spectate, false);
    for (const bad of ['', '?room=ab', `?room=${'a'.repeat(17)}`, '?room=a-b-c', '?room=<b>x</b>', '?x=1'])
      assert.equal(jm.parseInviteParams(bad).code, '', bad);
    for (const pair of 'Instagram 300=Instagram,Discord/1=Discord,[FBAN]=Facebook,musical_ly=TikTok,Twitter=X,Safari='.split(
      ',',
    )) {
      const [ua = '', app = ''] = pair.split('=');
      assert.equal(jm.detectInAppBrowser(ua), app || null, ua);
    }
    assert.match(jm.inAppBannerText('Discord'), /Discord's built-in browser.*Safari or Chrome/);
    assert.equal(jm.buildPlayLink('ABC123'), '/play/play-v2.html?room=ABC123');
    assert.equal(jm.buildPlayLink('ABC123', { sfu: 'livekit' }), '/play/play-v2.html?room=ABC123&sfu=livekit');
    const spec = '/play/play-v2.html?room=ABC123&role=spectator&sfu=cloudflare-realtime';
    assert.equal(jm.buildPlayLink('ABC123', { spectate: true, sfu: 'cloudflare-realtime' }), spec);
    assert.equal(jm.buildPlayLink('ABC123', { sfu: 'evil' }), '/play/play-v2.html?room=ABC123');
  });

  it('evaluateJoinState covers open, full, spectator, playing, recoverable closed and terminal stops', () => {
    const w = evalState({ invite: inv('ABC123', false, 'livekit') });
    assert.equal(
      `${w.kind}|${w.section}|${w.watchFirst}|${w.fullLineHidden}|${w.polling}`,
      'waiting|inv-main|false|true|true',
    );
    assert.equal(`${w.title} / ${w.kicker}`, 'Super Smash Bros. 64 / Alice invited you to play');
    assert.equal(w.joinLabel, 'Join the room');
    assert.match(w.facts, /2 of 4 in the room · waiting for players/);
    assert.equal(w.joinHref, '/play/play-v2.html?room=ABC123&sfu=livekit');
    assert.equal(w.watchHref, '/play/play-v2.html?room=ABC123&role=spectator&sfu=livekit');
    const full = evalState({ room: room({ player_count: 4 }) });
    assert.equal(`${full.kind}|${full.watchFirst}|${full.fullLineHidden}`, 'full|true|false');
    assert.equal(full.joinLabel, 'Join when a slot opens');
    const watch = evalState({ invite: inv('ABC123', true), room: room({ status: 'playing' }) });
    assert.equal(`${watch.kicker}|${watch.watchFirst}|${watch.fullLineHidden}`, "Watch Alice's room|true|true");
    assert.match(watch.facts, /in game/);
    assert.match(evalState({ room: room({ status: 'playing' }) }).next, /match in progress/);

    const chk = (o: Partial<jm.JoinInput>, k: string, sec: string, title: string, poll: boolean) => {
      const s = evalState(o);
      assert.equal(`${s.kind}|${s.section}|${s.title}|${s.polling}`, `${k}|${sec}|${title}|${poll}`);
    };
    chk({ room: room({ closed: true, status: 'lobby' }) }, 'closed', 'inv-closed', "Alice's room has closed.", true);
    chk({ room: room({ closed: true, status: 'closed' }) }, 'closed', 'inv-closed', "Alice's room has closed.", false);
    chk({ room: null }, 'closed', 'inv-closed', 'This room has closed.', false);
    chk({ invite: inv(''), room: null }, 'invalid', 'inv-closed', "This invite link isn't valid.", false);
    chk({ supported: false }, 'unsupported', 'inv-unsupported', "This browser can't run the game.", false);
    chk({ room: null, lookupFailed: true }, 'closed', 'inv-closed', "Can't reach the room right now.", true);
  });

  it('wire parsers accept the server shapes and reject everything else', () => {
    const min = room({ player_count: 1, host_name: null, game_id: null });
    assert.deepEqual(io.parseRoomLookup({ status: 'lobby', player_count: 1, max_players: 4 }), min);
    for (const bad of [{ status: 'lobby', player_count: '1', max_players: 4 }, null, 'room'] as const)
      assert.equal(io.parseRoomLookup(bad), null);
    assert.equal(io.parseCreatedRoom({ roomId: 'NEWRM1' }), 'NEWRM1');
    assert.equal(io.parseCreatedRoom({ roomId: '' }), null);
    assert.equal(io.parseCreatedRoom({ id: 'x' }), null);
  });
});

describe('v2 /join markup', () => {
  const html = readFileSync(HTML_PATH, 'utf8');
  it('is CSP-clean, has all required ids, and omits waking/Encore/origin', () => {
    const bad = /\sstyle\s*=|<style[\s>]|\son[a-z]+\s*=|javascript:|inv-waking|waking|__KN_ORIGIN__|encore/i;
    assert.doesNotMatch(html, bad);
    const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
    assert.deepEqual(scripts, ['<script type="module" src="/static/dist/v2-join.js"></script>']);
    assert.match(html, /href="\/static\/landing\.css"[\s\S]*href="\/privacy"/);
    for (const id of io.IDS) assert.match(html, new RegExp(`id="${id}"`), `#${id}`);
  });
});

class FakeEl implements io.JoinEl<FakeEl> {
  hidden = false;
  textContent: string | null = '';
  className = '';
  href: string | undefined = undefined;
  disabled = false;
  tagName = 'DIV';
  children: FakeEl[] = [];
  firstElementChild: FakeEl | null = null;
  replaceCount = 0;
  readonly focusCalls: (boolean | undefined)[] = [];
  readonly attrs = new Map<string, string>();
  private readonly clicks: (() => void)[] = [];
  addEventListener = (_t: 'click', fn: () => void): number => this.clicks.push(fn);
  click = (): void => this.clicks.forEach((l) => l());
  setAttribute = (k: string, v: string): void => void this.attrs.set(k, v);
  append = (...ns: FakeEl[]): number => ((this.firstElementChild ??= ns[0] ?? null), this.children.push(...ns));
  replaceChildren = (...ns: FakeEl[]): void =>
    void (this.replaceCount++, (this.children = [...ns]), (this.firstElementChild = ns[0] ?? null));
  focus = (opts?: { preventScroll?: boolean }): number => this.focusCalls.push(opts?.preventScroll);
}

class FakeDoc implements io.JoinDocument<FakeEl> {
  hidden = false;
  activeElement: FakeEl | null = null;
  readonly els: Map<string, FakeEl>;
  private readonly vis = new Set<() => void>();
  constructor(ids: readonly string[] = io.IDS) {
    this.els = new Map(ids.map((id) => [id, new FakeEl()]));
  }
  getElementById = (id: string): FakeEl | null => this.els.get(id) ?? null;
  createElement = (): FakeEl => new FakeEl();
  el = (id: string): FakeEl => this.els.get(id) ?? assert.fail(`#${id}`);
  addEventListener = (t: 'visibilitychange', fn: () => void): void =>
    void (t === 'visibilitychange' && this.vis.add(fn));
  removeEventListener = (t: 'visibilitychange', fn: () => void): void => void this.vis.delete(fn);
  emitVis = (h: boolean): void => ((this.hidden = h), this.vis.forEach((fn) => fn()));
}

const reply = (status: number, body: io.JsonValue): io.JoinResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const roomBody = (over: Partial<io.RoomLookup> = {}): io.JsonValue => ({ ...room(over) });
const vis = (d: FakeDoc) =>
  ['inv-loading', 'inv-main', 'inv-closed', 'inv-unsupported'].filter((id) => !d.el(id).hidden);
type Req = { url: string; init: Parameters<io.JoinFetch>[1] };

function scripted(handler: (c: Req, i: number) => Promise<io.JoinResponse> | io.JoinResponse) {
  const calls: Req[] = [];
  const fetchImpl: io.JoinFetch = async (url, init) => (
    calls.push({ url, init }),
    handler({ url, init }, calls.length - 1)
  );
  return { fetchImpl, calls };
}

function fakePT() {
  type Fn = (e: { readonly persisted?: boolean }) => void;
  const ls = { pagehide: new Set<Fn>(), pageshow: new Set<Fn>() };
  return {
    addEventListener: (k: 'pagehide' | 'pageshow', fn: Fn) => void ls[k].add(fn),
    removeEventListener: (k: 'pagehide' | 'pageshow', fn: Fn) => void ls[k].delete(fn),
    emit: (k: 'pagehide' | 'pageshow', ev: { readonly persisted?: boolean } = {}) => ls[k].forEach((fn) => fn(ev)),
    count: () => ls.pagehide.size + ls.pageshow.size,
  };
}

function mount(t: TestContext, doc: FakeDoc, opts: io.JoinOptions = {}) {
  const base: io.JoinOptions = {
    location: loc(),
    navigator: { userAgent: 'Safari/605' },
    supported: true,
    pageTarget: null,
    pollMs: 60_000,
  };
  const h = mountJoinV2Dom(doc, { ...base, ...opts });
  assert.ok(h, 'page mounted');
  t.after(() => h.dispose());
  return h;
}

describe('mountJoinV2Dom', () => {
  it('renders open room safely, preserves focus/stack DOM when order unchanged, and restores focus on reorder', async (t) => {
    const doc = new FakeDoc();
    let count = 2;
    const { fetchImpl, calls } = scripted(() => reply(200, roomBody({ player_count: count })));
    const handle = mount(t, doc, { fetchImpl, location: loc('?room=ABC123&sfu=livekit') });
    await handle.refresh();
    assert.equal(calls[0]?.url, '/room/ABC123');
    assert.deepEqual(vis(doc), ['inv-main']);
    assert.equal(doc.el('inv-fullline').hidden, true);
    assert.equal(
      `${doc.el('inv-title').textContent} | ${doc.el('inv-kicker').textContent}`,
      'Super Smash Bros. 64 | Alice invited you to play',
    );
    assert.equal(doc.el('inv-join').href, '/play/play-v2.html?room=ABC123&sfu=livekit');
    assert.equal(doc.el('inv-watch').href, '/play/play-v2.html?room=ABC123&role=spectator&sfu=livekit');
    const [slots, facts] = doc.el('inv-facts').children;
    const onCount = slots?.children.filter((s) => s.className.includes(' on')).length;
    assert.equal(`${slots?.attrs.get('aria-hidden')}|${slots?.children.length}|${onCount}`, 'true|4|2');
    assert.match(facts?.textContent ?? '', /2 of 4 in the room/);

    const stack = doc.el('inv-stack');
    const r0 = stack.replaceCount;
    doc.activeElement = doc.el('inv-join');
    await handle.refresh();
    assert.equal(stack.replaceCount, r0);
    assert.deepEqual(doc.el('inv-join').focusCalls, []);
    count = 4;
    await handle.refresh();
    assert.equal(stack.replaceCount, r0 + 1);
    assert.equal(stack.firstElementChild, doc.el('inv-watch'));
    assert.deepEqual(doc.el('inv-join').focusCalls, [true]);
  });

  it('recoverable closed keeps polling and can reopen; terminal 404/closed stops polling', async (t) => {
    const doc = new FakeDoc();
    let step = 0;
    const { fetchImpl, calls } = scripted(() => {
      step++;
      if (step === 1) return reply(200, roomBody({ closed: true, status: 'lobby' }));
      return reply(step === 2 ? 200 : 404, step === 2 ? roomBody({ closed: false, status: 'lobby' }) : { error: 'no' });
    });
    mount(t, doc, { fetchImpl, pollMs: 5 });
    await sleep(60);
    assert.deepEqual(vis(doc), ['inv-closed']);
    assert.equal(doc.el('closed-title').textContent, 'This room has closed.');
    assert.equal(calls.length, 3);
  });

  it('pauses on pagehide, restores polling & #open-own on persisted pageshow, and detaches on dispose', async (t) => {
    const doc = new FakeDoc();
    const navs: string[] = [];
    const { fetchImpl, calls } = scripted((c) =>
      c.url === '/api/v2/rooms' ? reply(200, { roomId: 'RM2' }) : reply(200, roomBody()),
    );
    const pt = fakePT();
    const handle = mount(t, doc, { fetchImpl, pollMs: 5, pageTarget: pt, navigate: (u) => void navs.push(u) });
    assert.equal(pt.count(), 2);
    await sleep(30);
    assert.ok(calls.length >= 2);
    doc.el('open-own').disabled = true;
    pt.emit('pagehide');
    const paused = calls.length;
    await sleep(30);
    assert.equal(`${calls.length}|${pt.count()}`, `${paused}|2`);
    pt.emit('pageshow', { persisted: false });
    assert.equal(calls.length, paused);
    pt.emit('pageshow', { persisted: true });
    await sleep(30);
    assert.ok(calls.length >= paused + 2);
    assert.equal(doc.el('open-own').disabled, false);
    doc.el('open-own').click();
    await sleep(10);
    assert.deepEqual(navs, ['/play/play-v2.html?room=RM2']);
    handle.dispose();
    const settled = calls.length;
    pt.emit('pageshow', { persisted: true });
    await sleep(30);
    assert.equal(`${calls.length}|${pt.count()}`, `${settled}|0`);
  });

  it('cuts stalled lookups at deadline and keeps open room on transient re-check error', async (t) => {
    const doc = new FakeDoc();
    const aborted: boolean[] = [];
    const stall = scripted(
      (c) => new Promise<io.JoinResponse>(() => c.init.signal?.addEventListener('abort', () => aborted.push(true))),
    );
    const handle = mount(t, doc, { fetchImpl: stall.fetchImpl, deadlineMs: 25 });
    const t0 = Date.now();
    await handle.refresh();
    assert.ok(Date.now() - t0 < 1_000);
    assert.deepEqual(vis(doc), ['inv-closed']);
    assert.equal(doc.el('closed-title').textContent, "Can't reach the room right now.");
    assert.ok(aborted.length >= 1);

    const doc2 = new FakeDoc();
    const h2 = mount(t, doc2, {
      fetchImpl: scripted((_c, i) => (i === 0 ? reply(200, roomBody()) : reply(500, null))).fetchImpl,
    });
    await sleep(5);
    await h2.refresh();
    assert.deepEqual(vis(doc2), ['inv-main']);
  });

  it('handles #open-own (?sfu=), unsupported, invalid, copy and missing DOM', async (t) => {
    const doc = new FakeDoc();
    const navs: string[] = [];
    const copied: string[] = [];
    let refuse = false;
    let fail = true;
    const { fetchImpl, calls } = scripted((c) =>
      c.url === '/api/v2/rooms' ? reply(fail ? 500 : 200, fail ? null : { roomId: 'NEWRM1' }) : reply(404, null),
    );
    const clip = {
      writeText: (x: string) => (copied.push(x), refuse ? Promise.reject(new Error('no')) : Promise.resolve()),
    };
    const handle = mount(t, doc, {
      fetchImpl,
      navigate: (u) => void navs.push(u),
      location: loc('?room=ABC123&sfu=livekit'),
      navigator: { userAgent: 'Instagram 300', clipboard: clip },
    });
    await handle.refresh();
    doc.el('open-own').click();
    await sleep(10);
    assert.deepEqual([navs, doc.el('open-own').disabled], [[], false]);
    assert.match(doc.el('closed-line').textContent ?? '', /Couldn't open a room/);
    fail = false;
    doc.el('open-own').click();
    await sleep(10);
    const s = JSON.parse(calls.filter((c) => c.url === '/api/v2/rooms').at(-1)?.init.body ?? 'null');
    const sentStr = `${s.roomName}|${s.mode}|${s.listed}|${s.hasPassword}|${s.captureAllowed}`;
    assert.equal(sentStr, 'Open room|rollback|false|false|false');
    assert.deepEqual(navs, ['/play/play-v2.html?room=NEWRM1&sfu=livekit']);
    assert.equal(doc.el('open-own').disabled, true);

    assert.equal(doc.el('inapp').hidden, false);
    assert.match(doc.el('inapp-text').textContent ?? '', /Instagram/);
    doc.el('inapp-copy').click();
    await sleep(5);
    assert.deepEqual(copied, ['https://kn.test/join?room=ABC123&sfu=livekit']);
    assert.equal(doc.el('inapp-copy').textContent, 'Copied');
    refuse = true;
    doc.el('unsup-copy').click();
    await sleep(5);
    assert.equal(doc.el('unsup-copy').textContent, 'Copy failed');

    const unsup = new FakeDoc();
    const bad = new FakeDoc();
    const idle = scripted(() => reply(200, roomBody()));
    unsup.el('inapp').hidden = true;
    mount(t, unsup, { fetchImpl: idle.fetchImpl, supported: false });
    mount(t, bad, { fetchImpl: idle.fetchImpl, location: loc('?room=a-b') });
    assert.equal(
      `${vis(unsup)}|${unsup.el('inapp').hidden}|${vis(bad)}|${bad.el('closed-title').textContent}|${idle.calls.length}`,
      "inv-unsupported|true|inv-closed|This invite link isn't valid.|0",
    );
    assert.equal(mountJoinV2Dom(new FakeDoc(io.IDS.filter((id) => id !== 'inv-stack')), { pageTarget: null }), null);
  });

  it('handles holding countdown, return tokens, spectate hiding, visibility pause/resume, and expiry', async (t) => {
    const [nowMs, exp] = [1_700_000_000_000, 1_700_000_120];
    const b = (p: string) =>
      Buffer.from(JSON.stringify({ k: 'reconnect', room: 'ABC123', exp, pid: p })).toString('base64url') + '.s';
    const map = new Map([
      ['kn-host-return:ABC123', b('h1')],
      ['kn-player-return:ABC123:p2', b('p2')],
    ]);
    const st: io.JoinStorage = {
      length: 2,
      key: (i) => [...map.keys()][i] ?? null,
      getItem: (k) => map.get(k) ?? null,
    };
    const expHrefs = ['/play/play-v2.html?room=ABC123&returnHost=1', '/play/play-v2.html?room=ABC123#returnPlayer=p2'];
    assert.deepEqual(
      jm.findValidReturnTokens('ABC123', { storage: st, nowMs }).map((x) => x.href),
      expHrefs,
    );
    assert.deepEqual(jm.findValidReturnTokens('ABC123', { storage: st, spectate: true, nowMs }), []);
    const sec = jm.hostReturnSeconds(jm.hostReturnClock({ hostReturnDeadline: 120_000, serverTime: 100_000 }, 50), 50);
    assert.equal(`${sec}|${jm.formatReturnDuration(65)}`, '20|1:05');

    let [perfMs, gone, fail] = [1_000, false, false];
    const [doc, hold] = [new FakeDoc(), () => roomBody({ hostReturnDeadline: 120_000, serverTime: 100_000 })];
    const { fetchImpl, calls } = scripted(() => (fail ? reply(500, {}) : reply(gone ? 404 : 200, gone ? {} : hold())));
    const o = { fetchImpl, pollMs: 35, holdTickMs: 8, storage: null, now: () => nowMs, perfNow: () => perfMs };
    const h = mount(t, doc, o);
    await sleep(6);
    assert.equal(
      `${doc.el('closed-title').textContent}|${doc.el('closed-timer').textContent}`,
      'Waiting for the host|0:20',
    );
    assert.deepEqual([doc.el('closed-timer').hidden, doc.el('room-returns').hidden], [false, true]);
    perfMs = 2_000;
    await sleep(14);
    assert.equal(doc.el('closed-timer').textContent, '0:19');
    doc.emitVis(true);
    const pausedCalls = calls.length;
    perfMs = 5_000;
    await sleep(45);
    assert.equal(`${calls.length}|${doc.el('closed-timer').textContent}`, `${pausedCalls}|0:19`);
    fail = true;
    doc.emitVis(false);
    await sleep(14);
    assert.ok(calls.length > pausedCalls && doc.el('closed-timer').textContent === '0:16');
    [perfMs, gone, fail] = [25_000, true, false];
    await h.refresh();
    assert.equal(doc.el('closed-line').textContent, 'The host did not return before the timer ended.');

    const [retDoc, specDoc, holdF] = [new FakeDoc(), new FakeDoc(), scripted(() => reply(200, hold())).fetchImpl];
    mount(t, retDoc, { fetchImpl: holdF, storage: st, now: () => nowMs, perfNow: () => 0 });
    mount(t, specDoc, { fetchImpl: holdF, location: loc('?room=ABC123&spectate=1'), storage: st, now: () => nowMs });
    await sleep(6);
    const retState = [
      retDoc.el('closed-title').textContent,
      retDoc.el('closed-timer').hidden,
      retDoc.el('room-returns').hidden,
    ];
    assert.deepEqual(retState, ['Return to your room', true, false]);
    assert.deepEqual(
      retDoc.el('room-returns').children.map((r) => r.children.find((c) => c.href !== undefined)?.href),
      expHrefs,
    );
    assert.equal(
      `${specDoc.el('closed-title').textContent}|${specDoc.el('room-returns').hidden}`,
      'Waiting for the host|true',
    );
    const pSt: io.JoinStorage = { getItem: (k) => (k === 'kn-player-return:ABC123' ? b('p2') : null) };
    const seatF = scripted(() => reply(200, roomBody({ returnDeadline: 115_000, serverTime: 100_000 })));
    const seatDoc = new FakeDoc();
    mount(t, seatDoc, { fetchImpl: seatF.fetchImpl, storage: pSt, now: () => nowMs, perfNow: () => 0 });
    await sleep(6);
    assert.equal(seatF.calls[0]?.init.headers?.Authorization, `Bearer ${b('p2')}`);
    assert.deepEqual([seatDoc.el('inv-closed').hidden, seatDoc.el('room-returns').hidden], [true, false]);
    assert.equal(seatDoc.el('room-returns').children[0]?.children[1]?.textContent, 'Seat reserved for 0:15');
  });
});

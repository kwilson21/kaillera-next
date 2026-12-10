import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as io from '../../web/join/join-io.ts';
import { mountJoinV2Dom, type JoinOptions, type PageTarget } from '../../web/join/index.ts';
import * as jm from '../../web/join/join-model.ts';

const HTML_PATH = fileURLToPath(new URL('../../web/join/join-v2.html', import.meta.url));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const BASE_ROOM: io.RoomLookup = {
  status: 'lobby',
  player_count: 2,
  max_players: 4,
  host_name: 'Alice',
  game_id: 'ssb64',
  romName: null,
  closed: false,
};
const BASE_INV: jm.InviteParams = { code: 'ABC123', spectate: false, sfu: null };
const room = (over: Partial<io.RoomLookup> = {}): io.RoomLookup => ({ ...BASE_ROOM, ...over });
const inv = (over: Partial<jm.InviteParams> = {}): jm.InviteParams => ({ ...BASE_INV, ...over });
const loc = (search = '?room=ABC123') => ({ search, href: `https://kn.test/join${search}` });
const evalState = (over: Partial<jm.JoinInput> = {}) =>
  jm.evaluateJoinState({ invite: BASE_INV, room: BASE_ROOM, supported: true, lookupFailed: false, ...over });

describe('v2 /join model', () => {
  it('jm.parseInviteParams keeps only well-formed room codes, spectate=1 and known providers', () => {
    assert.deepEqual(jm.parseInviteParams('?room=ABC123'), { code: 'ABC123', spectate: false, sfu: null });
    assert.deepEqual(jm.parseInviteParams('?room=abc&spectate=1&sfu=livekit'), {
      code: 'abc',
      spectate: true,
      sfu: 'livekit',
    });
    assert.equal(jm.parseInviteParams('?room=ABC123&sfu=cloudflare-realtime').sfu, 'cloudflare-realtime');
    assert.equal(jm.parseInviteParams('?room=ABC123&sfu=evil').sfu, null);
    assert.equal(jm.parseInviteParams('?room=ABC123&spectate=true').spectate, false);
    for (const bad of ['', '?room=ab', `?room=${'a'.repeat(17)}`, '?room=a-b-c', '?room=<b>x</b>', '?x=1']) {
      assert.equal(jm.parseInviteParams(bad).code, '', bad);
    }
  });

  it('detectInAppBrowser names the app and ignores real browsers', () => {
    for (const [ua, app] of [
      ['Mozilla/5.0 Instagram 300.0', 'Instagram'],
      ['Mozilla/5.0 Discord/1.0', 'Discord'],
      ['Mozilla/5.0 [FBAN/FBIOS;FBAV/400]', 'Facebook'],
      ['Mozilla/5.0 musical_ly_30', 'TikTok'],
      ['Mozilla/5.0 Twitter for iPhone', 'X'],
      ['Mozilla/5.0 (Macintosh) Safari/605.1.15', null],
    ] as const)
      assert.equal(jm.detectInAppBrowser(ua), app, ua);
    assert.match(jm.inAppBannerText('Discord'), /Discord's built-in browser.*Safari or Chrome/);
  });

  it('buildPlayLink targets the v2 room page, marks spectators as role=spectator and keeps ?sfu=', () => {
    assert.equal(jm.buildPlayLink('ABC123'), '/play/play-v2.html?room=ABC123');
    assert.equal(jm.buildPlayLink('ABC123', { sfu: 'livekit' }), '/play/play-v2.html?room=ABC123&sfu=livekit');
    assert.equal(
      jm.buildPlayLink('ABC123', { spectate: true, sfu: 'cloudflare-realtime' }),
      '/play/play-v2.html?room=ABC123&role=spectator&sfu=cloudflare-realtime',
    );
    assert.equal(jm.buildPlayLink('ABC123', { sfu: 'evil' }), '/play/play-v2.html?room=ABC123');
  });

  it('evaluateJoinState: waiting, full, spectator and playing states', () => {
    const w = evalState({ invite: inv({ sfu: 'livekit' }) });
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
    const watch = evalState({ invite: inv({ spectate: true }), room: room({ status: 'playing' }) });
    assert.equal(`${watch.kicker}|${watch.watchFirst}|${watch.fullLineHidden}`, "Watch Alice's room|true|true");
    assert.match(watch.facts, /in game/);
    assert.match(evalState({ room: room({ status: 'playing' }) }).next, /match in progress/);
  });

  it('evaluateJoinState: closed, missing, invalid, unsupported and unreachable', () => {
    const check = (over: Partial<jm.JoinInput>, kind: string, section: string, title: string, polling: boolean) => {
      const s = evalState(over);
      assert.equal(`${s.kind}|${s.section}|${s.title}|${s.polling}`, `${kind}|${section}|${title}|${polling}`);
    };
    check({ room: room({ closed: true }) }, 'closed', 'inv-closed', "Alice's room has closed.", false);
    check({ room: null }, 'closed', 'inv-closed', 'This room has closed.', false);
    check({ invite: inv({ code: '' }), room: null }, 'invalid', 'inv-closed', "This invite link isn't valid.", false);
    check({ supported: false }, 'unsupported', 'inv-unsupported', "This browser can't run the game.", false);
    check({ room: null, lookupFailed: true }, 'closed', 'inv-closed', "Can't reach the room right now.", true);
  });

  it('wire parsers accept the server shapes and reject everything else', () => {
    assert.deepEqual(io.parseRoomLookup({ status: 'lobby', player_count: 1, max_players: 4 }), {
      ...room({ player_count: 1, host_name: null, game_id: null }),
    });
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
    assert.doesNotMatch(
      html,
      /\sstyle\s*=|<style[\s>]|\son[a-z]+\s*=|javascript:|inv-waking|waking|__KN_ORIGIN__|encore/i,
    );
    assert.deepEqual(html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [], [
      '<script type="module" src="/static/dist/v2-join.js"></script>',
    ]);
    assert.match(html, /href="\/static\/landing\.css"/);
    assert.match(html, /href="\/privacy"/);
    for (const id of io.IDS) assert.match(html, new RegExp(`id="${id}"`), `#${id}`);
  });
});

class FakeEl implements io.JoinEl<FakeEl> {
  hidden = false;
  textContent: string | null = '';
  className = '';
  href: string | undefined = undefined;
  disabled = false;
  children: FakeEl[] = [];
  readonly attrs = new Map<string, string>();
  private readonly clicks: (() => void)[] = [];
  addEventListener = (_type: 'click', listener: () => void): number => this.clicks.push(listener);
  click = (): void => this.clicks.forEach((l) => l());
  setAttribute = (name: string, value: string): void => void this.attrs.set(name, value);
  append = (...nodes: FakeEl[]): number => this.children.push(...nodes);
  replaceChildren = (...nodes: FakeEl[]): void => void (this.children = [...nodes]);
}

class FakeDoc implements io.JoinDocument<FakeEl> {
  readonly els: Map<string, FakeEl>;
  constructor(ids: readonly string[] = io.IDS) {
    this.els = new Map(ids.map((id) => [id, new FakeEl()]));
  }
  getElementById = (id: string): FakeEl | null => this.els.get(id) ?? null;
  createElement = (_tag: string): FakeEl => new FakeEl();
  el(id: string): FakeEl {
    const node = this.els.get(id);
    assert.ok(node, `#${id}`);
    return node;
  }
}

const reply = (status: number, body: io.JsonValue): io.JoinResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: () => Promise.resolve(body),
});
const roomBody = (over: Partial<io.RoomLookup> = {}): io.JsonValue => ({ ...BASE_ROOM, ...over });
const vis = (doc: FakeDoc) =>
  ['inv-loading', 'inv-main', 'inv-closed', 'inv-unsupported'].filter((id) => !doc.el(id).hidden);

function scripted(
  handler: (
    call: { url: string; init: Parameters<io.JoinFetch>[1] },
    index: number,
  ) => Promise<io.JoinResponse> | io.JoinResponse,
) {
  const calls: { url: string; init: Parameters<io.JoinFetch>[1] }[] = [];
  const fetchImpl: io.JoinFetch = async (url, init) => (
    calls.push({ url, init }),
    handler({ url, init }, calls.length - 1)
  );
  return { fetchImpl, calls };
}

function mount(t: TestContext, doc: FakeDoc, opts: JoinOptions = {}) {
  const handle = mountJoinV2Dom(doc, {
    location: loc(),
    navigator: { userAgent: 'Mozilla/5.0 Safari/605.1.15' },
    supported: true,
    pageTarget: null,
    pollMs: 60_000,
    ...opts,
  });
  assert.ok(handle, 'page mounted');
  t.after(() => handle.dispose());
  return handle;
}

describe('mountJoinV2Dom', () => {
  it('renders an open room through textContent/hidden/href only and keeps ?sfu= in both links', async (t) => {
    const doc = new FakeDoc();
    const { fetchImpl, calls } = scripted(() => reply(200, roomBody()));
    const handle = mount(t, doc, {
      fetchImpl,
      location: loc('?room=ABC123&sfu=livekit'),
    });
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
    assert.equal(
      `${slots?.attrs.get('aria-hidden')}|${slots?.children.length}|${slots?.children.filter((s) => s.className.includes(' on')).length}`,
      'true|4|2',
    );
    assert.match(facts?.textContent ?? '', /2 of 4 in the room/);
  });

  it('a 404 shows the closed screen and stops polling', async (t) => {
    const doc = new FakeDoc();
    const { fetchImpl, calls } = scripted(() => reply(404, { error: 'not found' }));
    mount(t, doc, { fetchImpl, pollMs: 5 });
    await sleep(60);
    assert.deepEqual(vis(doc), ['inv-closed']);
    assert.equal(doc.el('closed-title').textContent, 'This room has closed.');
    assert.equal(calls.length, 1);
  });

  it('polls an open room until disposed or pagehide, then makes no further request', async (t) => {
    const doc = new FakeDoc();
    const { fetchImpl, calls } = scripted(() => reply(200, roomBody()));
    const listeners: (() => void)[] = [];
    const pageTarget: PageTarget = {
      addEventListener: (_type: 'pagehide', fn: () => void) => void listeners.push(fn),
      removeEventListener: (_type: 'pagehide', fn: () => void) =>
        void (listeners.includes(fn) && listeners.splice(listeners.indexOf(fn), 1)),
    };
    const handle = mount(t, doc, { fetchImpl, pollMs: 5, pageTarget });
    assert.equal(listeners.length, 1);
    await sleep(45);
    assert.ok(calls.length >= 3, `polled repeatedly (saw ${calls.length})`);
    listeners[0]?.();
    assert.equal(listeners.length, 0);
    const settled = calls.length;
    await sleep(45);
    assert.equal(calls.length, settled);
    handle.dispose();
  });

  it('a lookup that never answers is cut off at the wall-clock deadline and shown as unreachable', async (t) => {
    const doc = new FakeDoc();
    const aborted: boolean[] = [];
    const { fetchImpl } = scripted(
      (call) =>
        new Promise<io.JoinResponse>(() => call.init.signal?.addEventListener('abort', () => aborted.push(true))),
    );
    const handle = mount(t, doc, { fetchImpl, deadlineMs: 25 });
    const started = Date.now();
    await handle.refresh();
    assert.ok(Date.now() - started < 1_000);
    assert.deepEqual(vis(doc), ['inv-closed']);
    assert.equal(doc.el('closed-title').textContent, "Can't reach the room right now.");
    assert.ok(aborted.length >= 1);
  });

  it('keeps the open room on failed re-check; unsupported and invalid skip requests', async (t) => {
    const doc = new FakeDoc();
    const { fetchImpl } = scripted((_call, i) => (i === 0 ? reply(200, roomBody()) : reply(500, null)));
    const handle = mount(t, doc, { fetchImpl });
    await sleep(5);
    await handle.refresh();
    assert.deepEqual(vis(doc), ['inv-main']);

    const unsup = new FakeDoc();
    const bad = new FakeDoc();
    const idle = scripted(() => reply(200, roomBody()));
    mount(t, unsup, { fetchImpl: idle.fetchImpl, supported: false });
    mount(t, bad, { fetchImpl: idle.fetchImpl, location: loc('?room=a-b') });
    assert.deepEqual(vis(unsup), ['inv-unsupported']);
    assert.deepEqual(vis(bad), ['inv-closed']);
    assert.equal(bad.el('closed-title').textContent, "This invite link isn't valid.");
    assert.equal(idle.calls.length, 0);
  });

  it('opens a private room on click (keeping ?sfu=) and recovers on failure', async (t) => {
    const doc = new FakeDoc();
    const navigated: string[] = [];
    let failCreate = true;
    const { fetchImpl, calls } = scripted((call) =>
      call.url === '/api/v2/rooms'
        ? failCreate
          ? reply(500, null)
          : reply(200, { roomId: 'NEWRM1' })
        : reply(404, null),
    );
    const handle = mount(t, doc, {
      fetchImpl,
      navigate: (u) => void navigated.push(u),
      location: loc('?room=ABC123&sfu=livekit'),
    });
    await handle.refresh();
    doc.el('open-own').click();
    await sleep(10);
    assert.deepEqual(navigated, []);
    assert.equal(doc.el('open-own').disabled, false);
    assert.match(doc.el('closed-line').textContent ?? '', /Couldn't open a room/);
    failCreate = false;
    doc.el('open-own').click();
    await sleep(10);
    const post = calls.filter((c) => c.url === '/api/v2/rooms').at(-1);
    assert.equal(post?.init.method, 'POST');
    const sent = JSON.parse(post?.init.body ?? 'null');
    assert.equal(
      `${sent.roomName}|${sent.mode}|${sent.listed}|${sent.hasPassword}|${sent.captureAllowed}`,
      'Open room|rollback|false|false|false',
    );
    assert.deepEqual(navigated, ['/play/play-v2.html?room=NEWRM1&sfu=livekit']);
    assert.equal(doc.el('open-own').disabled, true);
  });

  it('flags an in-app browser, copies the link, reports refused copy, and skips hidden/missing DOM', async (t) => {
    const doc = new FakeDoc();
    const written: string[] = [];
    let refuse = false;
    mount(t, doc, {
      fetchImpl: scripted(() => reply(200, roomBody())).fetchImpl,
      navigator: {
        userAgent: 'Mozilla/5.0 Instagram 300.0',
        clipboard: {
          writeText: (txt) => (written.push(txt), refuse ? Promise.reject(new Error('denied')) : Promise.resolve()),
        },
      },
    });
    assert.equal(doc.el('inapp').hidden, false);
    assert.match(doc.el('inapp-text').textContent ?? '', /Instagram/);
    doc.el('inapp-copy').click();
    await sleep(5);
    assert.deepEqual(written, ['https://kn.test/join?room=ABC123']);
    assert.equal(doc.el('inapp-copy').textContent, 'Copied');
    refuse = true;
    doc.el('unsup-copy').click();
    await sleep(5);
    assert.equal(doc.el('unsup-copy').textContent, 'Copy failed');

    const clean = new FakeDoc();
    clean.el('inapp').hidden = true;
    mount(t, clean, { fetchImpl: scripted(() => reply(200, roomBody())).fetchImpl });
    assert.equal(clean.el('inapp').hidden, true);
    assert.equal(mountJoinV2Dom(new FakeDoc(io.IDS.filter((id) => id !== 'inv-stack')), { pageTarget: null }), null);
  });
});

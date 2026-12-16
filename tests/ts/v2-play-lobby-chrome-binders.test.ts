import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { bindUnsupportedBrowserOverlay, probeBrowserCapabilities } from '../../web/play/browser-probe.ts';
import { bindPlayerNameDom } from '../../web/play/name-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { bindRosterDom } from '../../web/play/roster-binder.ts';
import {
  mountSlice3Binders,
  createLocalRosterHints,
  detectMobileDevice,
  syncRoomRoster,
} from '../../web/play/lobby-chrome-binders.ts';
import { initShellState } from '../../web/play/shell-machine.ts';
import { bindSiteMetaDom } from '../../web/play/site-meta-binder.ts';

class FakeEl {
  hidden = false;
  readOnly = false;
  textContent = '';
  value = '';
  readonly classes = new Set<string>();
  readonly attrs = new Map<string, string>();
  readonly children: FakeEl[] = [];
  readonly bySelector = new Map<string, FakeEl>();
  readonly listeners = new Map<string, Set<(ev: Event) => void>>();
  readonly classList = {
    toggle: (token: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
    contains: (token: string): boolean => this.classes.has(token),
  };
  parent: FakeEl | null = null;
  readonly tagName: string;
  constructor(tagName = 'div') {
    this.tagName = tagName;
  }
  addEventListener(type: string, fn: (ev: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set<(ev: Event) => void>();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string): void {
    // SAFETY: synthetic Event carries type, target, and preventDefault for binder click/input tests.
    const ev = Object.assign(Object.create(null), {
      type,
      target: this,
      preventDefault() {},
    }) satisfies object as Event;
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  querySelector(sel: string): FakeEl | null {
    return this.bySelector.get(sel) ?? null;
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  append(...nodes: FakeEl[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  appendChild(node: FakeEl): FakeEl {
    node.parent = this;
    this.children.push(node);
    return node;
  }
  remove(): void {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx >= 0) this.parent.children.splice(idx, 1);
    this.parent = null;
  }
}

function createFakeDoc() {
  const byId = new Map<string, FakeEl>();
  const body = new FakeEl('body');
  const reg = (id: string, el = new FakeEl()): FakeEl => {
    byId.set(id, el);
    return el;
  };
  const hiddenIds = new Set<string>([
    PLAY_IDS.unsupportedBrowser,
    PLAY_IDS.unsupportedWatch,
    PLAY_IDS.spectatorList,
    PLAY_IDS.nameHint,
    PLAY_IDS.knVersion,
  ]);
  for (const id of Object.values(PLAY_IDS)) reg(id).hidden = hiddenIds.has(id);
  const playerList = byId.get(PLAY_IDS.playerList)!;
  for (let s = 0; s < 4; s += 1) {
    const slotEl = new FakeEl();
    for (const cls of ['.name', '.rom-status', '.claim-slot-btn', '.gamepad', '.device']) {
      slotEl.bySelector.set(cls, new FakeEl());
    }
    playerList.bySelector.set(`.player-slot[data-slot="${s}"]`, slotEl);
  }

  // SAFETY: fake Document implements only the DOM members our Slice 3B binders touch in unit tests.
  const doc = Object.assign(Object.create(null), {
    body,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeEl(tag),
  }) satisfies object as Document;
  return { doc, byId, body };
}

test('browser-probe evaluates capabilities and toggles #unsupported-browser and #unsupported-watch', () => {
  const caps = probeBrowserCapabilities({
    RTCPeerConnection: function () {},
    WebAssembly: {},
    crossOriginIsolated: false,
    SharedArrayBuffer: undefined,
    OffscreenCanvas: undefined,
  });
  assert.equal(caps.rtcPeerConnection, true);
  assert.equal(caps.crossOriginIsolated, false);

  const { doc, byId } = createFakeDoc();
  let watched = false;
  let copied = '';
  const unwired = bindUnsupportedBrowserOverlay({ doc, capabilities: caps });
  assert.equal(byId.get(PLAY_IDS.unsupportedWatch)?.hidden, true);
  unwired.dispose();
  const handle = bindUnsupportedBrowserOverlay({
    doc,
    capabilities: caps,
    shareUrl: 'https://example.test/play',
    onCopyLink: (url) => {
      copied = url;
    },
    onWatchInstead: () => {
      watched = true;
    },
  });
  assert.equal(handle.verdict.supported, false);
  assert.equal(byId.get(PLAY_IDS.unsupportedBrowser)?.hidden, false);
  assert.equal(byId.get(PLAY_IDS.unsupportedWatch)?.hidden, false);
  assert.match(byId.get(PLAY_IDS.unsupportedDetail)?.textContent ?? '', /SharedArrayBuffer/);
  byId.get(PLAY_IDS.unsupportedCopy)?.dispatch('click');
  byId.get(PLAY_IDS.unsupportedWatch)?.dispatch('click');
  assert.equal(copied, 'https://example.test/play');
  assert.equal(watched, true);
  handle.dispose();
});

test('roster-binder renders all 4 slots (0..3) and spectator line via setShown', () => {
  const { doc, byId } = createFakeDoc();
  let claimed = -1;
  const roster = bindRosterDom({
    doc,
    onClaimSlot: (slot) => {
      claimed = slot;
    },
  });
  const view = roster.render({
    ownerId: 'p0',
    selfId: 'p0',
    players: [
      { id: 'p0', slot: 0, name: 'Host', romReady: true, inputType: 'keyboard', deviceType: 'desktop' },
      { id: 'p3', slot: 3, name: 'a21', romReady: false, inputType: 'gamepad', deviceType: 'mobile' },
    ],
    spectators: [{ id: 'sp1', name: 'Watcher' }],
  });
  assert.equal(view.occupiedCount, 2);
  const slot0 = byId.get(PLAY_IDS.playerList)?.querySelector('.player-slot[data-slot="0"]');
  const slot2 = byId.get(PLAY_IDS.playerList)?.querySelector('.player-slot[data-slot="2"]');
  const slot3 = byId.get(PLAY_IDS.playerList)?.querySelector('.player-slot[data-slot="3"]');
  assert.equal(slot0?.querySelector('.name')?.textContent, 'Host (host)');
  assert.equal(slot0?.querySelector('.rom-status')?.classList.contains('ready'), true);
  assert.equal(slot2?.querySelector('.name')?.textContent, 'Open');
  assert.equal(slot0?.querySelector('.gamepad')?.textContent, '\u2328\uFE0F');
  assert.equal(slot0?.querySelector('.gamepad')?.attrs.get('title'), 'Keyboard');
  assert.equal(slot0?.querySelector('.gamepad')?.attrs.get('aria-label'), 'Keyboard');
  assert.equal(slot0?.querySelector('.device')?.textContent, '\uD83D\uDDA5\uFE0F');
  assert.equal(slot0?.querySelector('.device')?.attrs.get('title'), 'Desktop');
  assert.equal(slot2?.querySelector('.gamepad')?.textContent, '');
  assert.equal(slot2?.querySelector('.gamepad')?.attrs.get('aria-hidden'), 'true');
  assert.equal(slot3?.querySelector('.name')?.textContent, 'a21');
  assert.equal(slot3?.classes.has('flair'), true);
  assert.equal(slot3?.querySelector('.gamepad')?.textContent, '\uD83C\uDFAE');
  assert.equal(slot3?.querySelector('.gamepad')?.attrs.get('title'), 'Gamepad');
  assert.equal(slot3?.querySelector('.gamepad')?.attrs.get('aria-label'), 'Gamepad');
  assert.equal(slot3?.querySelector('.device')?.textContent, '\uD83D\uDCF1');
  assert.equal(slot3?.querySelector('.device')?.attrs.get('title'), 'Mobile');
  assert.equal(slot3?.querySelector('.device')?.attrs.get('aria-label'), 'Mobile');
  slot2?.querySelector('.claim-slot-btn')?.dispatch('click');
  assert.equal(claimed, 2);
  assert.equal(byId.get(PLAY_IDS.spectatorList)?.hidden, false);
  assert.equal(byId.get(PLAY_IDS.spectatorList)?.textContent, 'Watching: Watcher');
  roster.render({ ownerId: 'p0', selfId: 'p0', players: [], spectators: [], canClaim: false });
  assert.equal(slot2?.querySelector('.claim-slot-btn')?.hidden, true);
  roster.dispose();
});

test('name-binder normalizes input before commit and drives #name-hint via setShown', () => {
  const { doc, byId } = createFakeDoc();
  const committed: string[] = [];
  const binder = bindPlayerNameDom({
    doc,
    initialName: '   ',
    onNameCommit: (name) => {
      committed.push(name);
    },
  });
  const input = byId.get(PLAY_IDS.playerNameInput)!;
  const hint = byId.get(PLAY_IDS.nameHint)!;
  assert.deepEqual([input.value, hint.hidden, input.readOnly], ['Player', false, false]);

  input.value = '  <script>Fox</script>  ';
  input.dispatch('input');
  assert.equal(hint.hidden, true);
  input.dispatch('change');
  assert.deepEqual(committed, ['scriptFox/script']);
  assert.equal(input.value, 'scriptFox/script');
  binder.dispose();

  const ro = bindPlayerNameDom({ doc, initialName: 'Alice' });
  assert.deepEqual([input.value, input.readOnly], ['Alice', true]);
  ro.dispose();
});

test('site-meta-binder loads version and opens About and Changelog dialogs without inline styles', async () => {
  const { doc, byId, body } = createFakeDoc();
  const fetchImpl = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes('version.json')) return new Response(JSON.stringify({ version: '0.21.0' }), { status: 200 });
    return new Response(
      JSON.stringify([{ version: '0.21.0', date: '2026-12-06', changes: [{ type: 'feat', message: 'v2' }] }]),
      { status: 200 },
    );
  }) satisfies typeof fetch;
  const siteMeta = bindSiteMetaDom({ doc, fetchImpl });
  assert.equal(await siteMeta.loadVersion(), 'v0.21.0');
  assert.equal(byId.get(PLAY_IDS.knVersion)?.hidden, false);
  byId.get(PLAY_IDS.knAbout)?.dispatch('click');
  assert.equal(body.children.length, 1);
  assert.equal(body.children[0]?.tagName, 'dialog');
  await siteMeta.openChangelog();
  assert.equal(body.children[0]?.children[0]?.children.length, 2);
  siteMeta.dispose();
});

test('mountSlice3Binders dispatches COMPAT_UNSUPPORTED when probe fails', () => {
  const { doc } = createFakeDoc();
  const events: string[] = [];
  const handle = mountSlice3Binders({
    doc,
    probeEnv: { RTCPeerConnection: function () {}, WebAssembly: {}, crossOriginIsolated: false },
    shellBinder: {
      dispatch: (ev) => {
        events.push(ev.type);
        return initShellState({ compatSupported: false });
      },
    },
  });
  assert.deepEqual(events, ['COMPAT_UNSUPPORTED']);
  handle.dispose();
  const { doc: wDoc, byId: wById } = createFakeDoc();
  let watched = false;
  const unwiredWatch = mountSlice3Binders({
    doc: wDoc,
    probeEnv: { RTCPeerConnection: function () {}, WebAssembly: {}, crossOriginIsolated: false },
  });
  assert.equal(wById.get(PLAY_IDS.unsupportedWatch)?.hidden, true);
  unwiredWatch.dispose();

  const wiredWatch = mountSlice3Binders({
    doc: wDoc,
    probeEnv: { RTCPeerConnection: function () {}, WebAssembly: {}, crossOriginIsolated: false },
    onWatchInstead: () => {
      watched = true;
    },
  });
  assert.equal(wById.get(PLAY_IDS.unsupportedWatch)?.hidden, false);
  wById.get(PLAY_IDS.unsupportedWatch)?.dispatch('click');
  assert.equal(watched, true);
  wiredWatch.dispose();
});

test('site-meta-binder aborts stalled fetches after fetchTimeoutMs and index.ts mounts Slice 3 before SAB guard', async () => {
  const { doc, body } = createFakeDoc();
  const signals: AbortSignal[] = [];
  const stalledFetch = ((_url: string | URL | Request, init?: RequestInit) => {
    if (init?.signal) signals.push(init.signal);
    return new Promise<Response>(() => {});
  }) satisfies typeof fetch;
  const siteMeta = bindSiteMetaDom({ doc, fetchImpl: stalledFetch, fetchTimeoutMs: 15 });
  assert.equal(await siteMeta.loadVersion(), null);
  await siteMeta.openChangelog();
  assert.equal(body.children.length, 0);
  assert.equal(signals.length, 2);
  assert.equal(signals.filter((s) => s.aborted).length, 2);
  siteMeta.dispose();

  const indexSrc = readFileSync(new URL('../../web/play/index.ts', import.meta.url), 'utf8');
  const elemIdx = indexSrc.indexOf('if (!elements) return null;');
  const prepIdx = indexSrc.indexOf('const s3 = s3b.prepSlice3(doc, origin, launch, opts, () => wsClientRef);');
  const mountIdx = indexSrc.indexOf('s3b.mountSlice3Binders(s3.options)');
  const gateIdx = indexSrc.indexOf('if (!slice3Binders.support.verdict.supported)');
  const sabIdx = indexSrc.indexOf('createInputSab()');
  assert.ok(
    elemIdx >= 0 && prepIdx > elemIdx && mountIdx > prepIdx && gateIdx > mountIdx && sabIdx > gateIdx,
    'pre-SAB',
  );
  assert.equal(indexSrc.includes("typeof SharedArrayBuffer === 'undefined'"), false);
  assert.ok(indexSrc.includes('compatSupported: slice3Binders.support.verdict.supported'));
  assert.ok(indexSrc.includes('slice3Binders.siteMeta.loadVersion()') && indexSrc.includes('slice3Binders.dispose()'));
  assert.ok(indexSrc.includes('s3b.syncRoomRoster(slice3Binders.roster, view, activePid, canClaim, localHints)'));
});

test('detectMobileDevice, createLocalRosterHints, and syncRoomRoster propagate device and input badges', () => {
  assert.equal(detectMobileDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), true);
  assert.equal(detectMobileDevice({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' }), true);
  assert.equal(
    detectMobileDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 }),
    true,
  );
  assert.equal(detectMobileDevice({ userAgent: 'Mozilla/5.0 (Linux)', userAgentData: { mobile: true } }), true);
  assert.equal(
    detectMobileDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 }),
    false,
  );
  const desktopDefault = createLocalRosterHints();
  assert.equal(desktopDefault.deviceType, 'desktop');
  assert.equal(desktopDefault.inputType, 'keyboard');

  const { doc, byId } = createFakeDoc();
  const roster = bindRosterDom({ doc });
  syncRoomRoster(
    roster,
    {
      roomId: 'R1',
      roomVersion: 2,
      engineVersion: 'v2',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      roomOwnerId: 'p0',
      matchHostSlot: 0,
      attemptId: 0,
      delay: 2,
      gameId: null,
      romSha256: null,
      sessionSaveHash: null,
      seats: [
        {
          slot: 0,
          pid: 'p0',
          name: 'PhoneHost',
          seatGeneration: 1,
          connected: true,
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: true,
          sealedAtFrame: null,
          deviceType: 'mobile',
          inputType: 'gamepad',
        },
        {
          slot: 1,
          pid: 'p1',
          name: 'LocalGuest',
          seatGeneration: 1,
          connected: true,
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: false,
          sealedAtFrame: null,
        },
        {
          slot: 2,
          pid: null,
          name: null,
          seatGeneration: 0,
          connected: false,
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: false,
          sealedAtFrame: null,
        },
        {
          slot: 3,
          pid: null,
          name: null,
          seatGeneration: 0,
          connected: false,
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: false,
          sealedAtFrame: null,
        },
      ],
      spectatorCount: 0,
      state: 'lobby',
    },
    'p1',
    false,
    { deviceType: 'mobile', inputType: 'gamepad' },
  );
  const slot0 = byId.get(PLAY_IDS.playerList)?.querySelector('.player-slot[data-slot="0"]');
  const slot1 = byId.get(PLAY_IDS.playerList)?.querySelector('.player-slot[data-slot="1"]');
  assert.equal(slot0?.querySelector('.device')?.textContent, '\uD83D\uDCF1');
  assert.equal(slot0?.querySelector('.gamepad')?.textContent, '\uD83C\uDFAE');
  assert.equal(slot1?.querySelector('.device')?.textContent, '\uD83D\uDCF1');
  assert.equal(slot1?.querySelector('.gamepad')?.textContent, '\uD83C\uDFAE');
  roster.dispose();
});

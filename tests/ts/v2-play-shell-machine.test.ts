import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { LOBBY_OWNER_GRACE_S, LOCKSTEP_ABSENT_BOUND_S, SEAL_REPORT_DEADLINE_S } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS } from '../../web/play/clipboard.ts';
import { DEFAULT_BOOT_READY_TIMEOUT_MS, DEFAULT_TEARDOWN_TIMEOUT_MS } from '../../web/play/core-host.ts';
import { DEFAULT_IDB_OP_TIMEOUT_MS } from '../../web/play/rom-library.ts';
import { DEFAULT_ROM_LOAD_TIMEOUT_MS } from '../../web/play/rom-loader.ts';
import { DEFAULT_SITE_META_FETCH_TIMEOUT_MS } from '../../web/play/site-meta-binder.ts';
import { DEFAULT_SFU_ATTACH_TIMEOUT_MS } from '../../web/transport/deferred-sfu-transport.ts';
import { DIRECT_CONNECT_DEADLINE_MS } from '../../web/transport/dual-path.ts';
import { DEFAULT_TRANSFER_STALL_DEADLINE_MS } from '../../web/transport/resumable-transfer.ts';
import { WS_CONNECT_DEADLINE_MS } from '../../web/transport/room-ws-client.ts';
import { FREEZE_RECOVERY_MS } from '../../web/workers/frame-clock.ts';
import {
  checkSecondaryChromeInvariant,
  computeStartButton,
  HOST_ONLY_CONTROL_IDS,
  initShellState,
  PRIMARY_SCREEN_ROOT_IDS,
  SHELL_TRANSITIONS,
  shellView,
  transitionShell,
  type ShellBannerKey,
  type ShellEvent,
  type ShellMode,
  type ShellRole,
  type ShellState,
} from '../../web/play/shell-machine.ts';
import {
  applyShellView,
  createShellBinder,
  DEBUG_DIAGNOSTIC_IDS,
  HIDDEN_DEFAULT_EXTRA_IDS,
} from '../../web/play/shell-binder.ts';
import {
  getShellWait,
  renderShellMachineDoc,
  SHELL_WAIT_GAPS,
  SHELL_WAITS,
  startShellWait,
  type ShellWaitId,
} from '../../web/play/shell-waits.ts';
import { collectIds, type ParityManifest } from './play-parity.ts';
import { startButton as oracleStartButton } from '../../web/src/play/room-view.ts';

const REPO_ROOT = new URL('../../', import.meta.url);
const readRepo = (rel: string): string => readFileSync(new URL(rel, REPO_ROOT), 'utf8');

function assertShellInvariants(state: ShellState, context: string): void {
  const view = shellView(state);

  // Invariant 1: exactly one primary screen root ID visible at any time.
  assert.equal(view.visiblePrimaryIds.length, 1, `${context}: visiblePrimaryIds=${view.visiblePrimaryIds.join(',')}`);
  const shownPrimaries = PRIMARY_SCREEN_ROOT_IDS.filter((id) => view.shown[id] === true);
  assert.equal(shownPrimaries.length, 1, `${context}: shown primaries=${shownPrimaries.join(',')}`);
  assert.equal(view.shown['toolbar'], state.screen === 'playing', `${context}: toolbar follows playing`);

  // Invariant 2: host-only controls shown iff role === 'host' (in their owning screen).
  for (const id of HOST_ONLY_CONTROL_IDS) {
    if (state.role !== 'host') {
      assert.equal(view.shown[id], false, `${context}: host control #${id} leaked to ${state.role}`);
    } else if (id === 'toolbar-end') {
      assert.equal(view.shown[id], state.screen === 'playing', `${context}: #toolbar-end in playing for host`);
    } else {
      assert.equal(view.shown[id], state.screen === 'lobby', `${context}: #${id} in lobby for host`);
    }
  }

  // Invariant 3: Start button enabled iff host && ownRomHashed && mode-specific player/ROM gate.
  const expectedStart = computeStartButton(state);
  assert.deepEqual(view.startButton, expectedStart, `${context}: startButton mismatch`);
  if (!state.ownRomHashed || state.role !== 'host' || state.playerCount < 1) {
    assert.equal(view.startButton.enabled, false, `${context}: start must be disabled`);
  }

  // Invariant 5: at most one secondary chrome overlay open at once, only in `playing` without a dialog.
  assert.equal(checkSecondaryChromeInvariant(state, view.shown), true, `${context}: Invariant 5 violated`);
}

const ROSTER_CASES: readonly {
  readonly playerCount: number;
  readonly readyCount: number;
  readonly ownRomHashed: boolean;
  readonly romSharing: boolean;
}[] = [
  { playerCount: 0, readyCount: 0, ownRomHashed: false, romSharing: false },
  { playerCount: 1, readyCount: 0, ownRomHashed: false, romSharing: false },
  { playerCount: 1, readyCount: 0, ownRomHashed: true, romSharing: false },
  { playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false },
  { playerCount: 2, readyCount: 1, ownRomHashed: true, romSharing: false },
  { playerCount: 2, readyCount: 1, ownRomHashed: true, romSharing: true },
  { playerCount: 2, readyCount: 2, ownRomHashed: true, romSharing: false },
  { playerCount: 2, readyCount: 2, ownRomHashed: false, romSharing: false },
];

const BANNERS: readonly ShellBannerKey[] = [
  'reconnecting',
  'matchRecovery',
  'hostWait',
  'desyncNotice',
  'matchSavePrompt',
  'unmutePrompt',
];

function buildBfsEvents(): ShellEvent[] {
  const events: ShellEvent[] = [
    { type: 'COMPAT_UNSUPPORTED' },
    { type: 'START_CLICK' },
    { type: 'MATCH_STARTED' },
    { type: 'NEED_GESTURE' },
    { type: 'GESTURE_ACK' },
    { type: 'CORE_READY' },
    { type: 'RETURN_TO_LOBBY' },
    { type: 'FATAL_ERROR' },
    { type: 'OPEN_DIALOG', dialog: 'host-leave-dialog' },
    { type: 'OPEN_DIALOG', dialog: 'host-return-dialog' },
    { type: 'OPEN_DIALOG', dialog: 'training-consent-dialog' },
    { type: 'CLOSE_DIALOG' },
    { type: 'TOGGLE_OVERLAY', overlay: 'info-overlay' },
    { type: 'TOGGLE_OVERLAY', overlay: 'ingame-remap' },
    { type: 'TOGGLE_OVERLAY', overlay: 'more-dropdown' },
    { type: 'CLOSE_OVERLAY' },
  ];
  for (const role of ['host', 'guest', 'spectator'] as const satisfies readonly ShellRole[]) {
    events.push({ type: 'SET_ROLE', role });
  }
  for (const mode of ['rollback', 'classic', 'streaming'] as const satisfies readonly ShellMode[]) {
    events.push({ type: 'SET_MODE', mode });
  }
  for (const r of ROSTER_CASES) events.push({ type: 'SET_ROSTER', ...r });
  for (const key of BANNERS) {
    events.push({ type: 'SET_BANNER', key, open: true });
    events.push({ type: 'SET_BANNER', key, open: false });
  }
  for (const w of SHELL_WAITS) events.push({ type: w.recoveryEvent });
  return events;
}

test('exhaustive BFS reachability satisfies Invariants 1, 2, 3 across 100% of reachable states', () => {
  const events = buildBfsEvents();
  const seeds = [initShellState(), initShellState({ soloRequested: true }), initShellState({ compatSupported: false })];
  const visited = new Set<string>();
  const queue: ShellState[] = [];
  const screensSeen = new Set<string>();

  for (const seed of seeds) {
    const key = JSON.stringify(seed);
    if (!visited.has(key)) {
      visited.add(key);
      queue.push(seed);
    }
  }

  let cursor = 0;
  while (cursor < queue.length) {
    const state = queue[cursor]!;
    cursor += 1;
    screensSeen.add(state.screen);
    assertShellInvariants(state, `state#${cursor}`);

    for (const ev of events) {
      const next = transitionShell(state, ev);
      if (next.screen !== state.screen) {
        assert.equal(
          next.activeOverlay,
          'none',
          `screen change ${state.screen}->${next.screen} must reset activeOverlay`,
        );
      }
      if (state.screen === 'lobby' && ev.type === 'START_CLICK') {
        assert.equal(next.screen === 'loading', state.role === 'host' && computeStartButton(state).enabled);
      }
      const nextKey = JSON.stringify(next);
      if (!visited.has(nextKey)) {
        visited.add(nextKey);
        queue.push(next);
      }
    }
  }

  assert.equal(screensSeen.size, 6, 'BFS must visit all 6 primary screens');
  assert.ok(visited.size >= 500, `unexpectedly tiny reachable state space (${visited.size})`);
});

test('?solo=1 is an initial-state boundary input bypassing lobby, never a lobby Start relaxation', () => {
  const soloInit = initShellState({ soloRequested: true });
  assert.equal(soloInit.screen, 'loading');
  assert.equal(
    computeStartButton({
      role: 'host',
      playerCount: 1,
      readyCount: 0,
      mode: 'streaming',
      romSharing: false,
      ownRomHashed: true,
    }).enabled,
    false,
  );
});

test('Invariant 3 matches web/src/play/room-view.ts startButton oracle across full parameter grid', () => {
  const modes: readonly ShellMode[] = ['rollback', 'classic', 'streaming'];
  for (let playerCount = 0; playerCount <= 4; playerCount += 1) {
    for (let readyCount = 0; readyCount <= playerCount; readyCount += 1) {
      for (const mode of modes) {
        for (const romSharing of [false, true]) {
          for (const ownRomHashed of [false, true]) {
            const oracle = oracleStartButton(playerCount, readyCount, mode, romSharing, ownRomHashed);
            const host = computeStartButton({
              role: 'host',
              playerCount,
              readyCount,
              mode,
              romSharing,
              ownRomHashed,
            });
            assert.equal(host.enabled, !oracle.disabled, `p=${playerCount} r=${readyCount} m=${mode}`);
            assert.equal(host.label, oracle.label, `label p=${playerCount} r=${readyCount} m=${mode}`);
            for (const nonHost of ['guest', 'spectator'] as const) {
              assert.equal(
                computeStartButton({
                  role: nonHost,
                  playerCount,
                  readyCount,
                  mode,
                  romSharing,
                  ownRomHashed,
                }).enabled,
                false,
              );
            }
          }
        }
      }
    }
  }
});

test('SHELL_WAITS enforces finite ms deadlines, closed-world lookup, and full recovery handling', async () => {
  const expectedByConst = new Map<string, number>([
    ['DEFAULT_TEARDOWN_TIMEOUT_MS', DEFAULT_TEARDOWN_TIMEOUT_MS],
    ['DEFAULT_BOOT_READY_TIMEOUT_MS', DEFAULT_BOOT_READY_TIMEOUT_MS],
    ['DEFAULT_ROM_LOAD_TIMEOUT_MS', DEFAULT_ROM_LOAD_TIMEOUT_MS],
    ['DEFAULT_SITE_META_FETCH_TIMEOUT_MS', DEFAULT_SITE_META_FETCH_TIMEOUT_MS],
    ['DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS', DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS],
    ['DEFAULT_IDB_OP_TIMEOUT_MS', DEFAULT_IDB_OP_TIMEOUT_MS],
    ['SEAL_REPORT_DEADLINE_S * 1000', SEAL_REPORT_DEADLINE_S * 1000],
    ['LOCKSTEP_ABSENT_BOUND_S * 1000', LOCKSTEP_ABSENT_BOUND_S * 1000],
    ['DIRECT_CONNECT_DEADLINE_MS', DIRECT_CONNECT_DEADLINE_MS],
    ['DEFAULT_TRANSFER_STALL_DEADLINE_MS', DEFAULT_TRANSFER_STALL_DEADLINE_MS],
    ['FREEZE_RECOVERY_MS', FREEZE_RECOVERY_MS],
    ['WS_CONNECT_DEADLINE_MS', WS_CONNECT_DEADLINE_MS],
    ['DEFAULT_SFU_ATTACH_TIMEOUT_MS', DEFAULT_SFU_ATTACH_TIMEOUT_MS],
    ['LOBBY_OWNER_GRACE_S * 1000', LOBBY_OWNER_GRACE_S * 1000],
  ]);
  const waitsSrc = readRepo('web/play/shell-waits.ts');
  const ids = new Set<string>();
  for (const w of SHELL_WAITS) {
    assert.equal(ids.has(w.id), false, `duplicate wait id ${w.id}`);
    ids.add(w.id);
    assert.equal(w.id.includes('match-save-ttl'), false, 'TTLs must not appear in SHELL_WAITS');
    assert.ok(Number.isFinite(w.deadlineMs) && w.deadlineMs > 0, `${w.id}: deadlineMs must be finite > 0`);
    assert.equal(w.deadlineMs, expectedByConst.get(w.deadlineConst), `${w.id}: must match imported constant`);
    assert.equal(getShellWait(w.id).id, w.id);

    const rootConst = w.deadlineConst.split(/\s/)[0];
    assert.ok(
      new RegExp(`import\\s*\\{[^}]*\\b${rootConst}\\b`).test(waitsSrc),
      `${w.id}: shell-waits.ts must import ${rootConst}`,
    );
    const escapedExpr = w.deadlineConst.replaceAll('*', '\\*').replaceAll(/\s+/g, '\\s+');
    assert.ok(
      new RegExp(`id:\\s*'${w.id}'[\\s\\S]{0,180}?deadlineMs:\\s*${escapedExpr}\\b`).test(waitsSrc),
      `${w.id}: shell-waits.ts must bind deadlineMs to imported ${w.deadlineConst}, not a numeric literal`,
    );

    for (const activeScreen of w.activeScreens) {
      const hasRule = SHELL_TRANSITIONS.some((t) => t.from === activeScreen && t.event === w.recoveryEvent);
      assert.equal(hasRule, true, `${w.id}: missing transition for (${activeScreen}, ${w.recoveryEvent})`);
      const before: ShellState = { ...initShellState(), screen: activeScreen };
      const after = transitionShell(before, { type: w.recoveryEvent });
      assertShellInvariants(after, `${w.id}@${activeScreen}`);
    }
  }

  assert.throws(() => getShellWait('unknown-wait'), /Unknown shell wait id/);
  // SAFETY: intentionally passing an unlisted ID at runtime to verify closed-world rejection.
  assert.throws(() => startShellWait('unknown-wait' as ShellWaitId, () => {}), /Unknown shell wait id/);

  const handle = startShellWait('frame-clock-freeze', () => {});
  assert.equal(handle.deadlineMs, FREEZE_RECOVERY_MS);
  handle.cancel();
  await Promise.resolve();
});

test('SHELL_WAIT_GAPS bids bidirectionally with bare setTimeout/wait sites and web/play stays free of web/src', () => {
  const playDir = new URL('web/play/', REPO_ROOT);
  const transportDir = new URL('web/transport/', REPO_ROOT);
  const tsFiles = [
    ...readdirSync(playDir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => `web/play/${f}`),
    ...readdirSync(transportDir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => `web/transport/${f}`),
  ];

  // Zero web/src/ imports inside web/play/.
  for (const file of tsFiles.filter((f) => f.startsWith('web/play/'))) {
    const src = readRepo(file);
    assert.equal(/\bfrom\s+['"][^'"]*\/src\//.test(src), false, `${file} must not import web/src/`);
  }

  // Forward check: every remaining wait gap is retired in Stage 2.
  assert.equal(SHELL_WAIT_GAPS.length, 0, 'All Stage 1 & Stage 2 wait gaps must be retired');

  // Reverse check: every setTimeout in web/play & web/transport is a known bounded site backed by SHELL_WAITS.
  const boundedSites = new Map<string, readonly { readonly waitId: ShellWaitId | null; readonly pattern: string }[]>([
    [
      'web/play/core-host.ts',
      [
        { waitId: null, pattern: 'globalThis.setTimeout(resolve, 0)' },
        { waitId: 'worker-teardown', pattern: 'globalThis.setTimeout(resolve, this.teardownTimeoutMs)' },
        { waitId: 'core-worker-boot-ready', pattern: 'this.bootTimer = globalThis.setTimeout(() => {' },
      ],
    ],
    ['web/play/rom-loader.ts', [{ waitId: 'rom-hash-load', pattern: 'activeTimer = globalThis.setTimeout(() => {' }]],
    ['web/play/notices-binder.ts', [{ waitId: null, pattern: 'timerId = globalThis.setTimeout(() => {' }]],
    ['web/play/contextual-reset-v2.ts', [{ waitId: null, pattern: 'const id = globalThis.setTimeout(fn, ms);' }]],
    ['web/play/clipboard.ts', [{ waitId: 'clipboard-copy', pattern: 'timer = globalThis.setTimeout(() => {' }]],
    [
      'web/play/krec-upload-helpers.ts',
      [{ waitId: null, pattern: 'globalThis.setTimeout(() => URL.revokeObjectURL(url), 1_000);' }],
    ],
    [
      'web/play/rom-library.ts',
      [{ waitId: 'idb-rom-library', pattern: 'timer = globalThis.setTimeout(() => resolve(fallback), timeoutMs);' }],
    ],
    ['web/play/shell-waits.ts', [{ waitId: null, pattern: 'globalThis.setTimeout(() =>' }]],
    [
      'web/play/room-connect-guards.ts',
      [{ waitId: 'ws-room-connect', pattern: 'wsReconnectTimer = globalThis.setTimeout(() => {' }],
    ],
    [
      'web/play/sfu-credentials.ts',
      [{ waitId: 'sfu-attach-connect', pattern: 'const timer = globalThis.setTimeout(() => {' }],
    ],
    [
      'web/transport/room-ws-client.ts',
      [{ waitId: 'ws-room-connect', pattern: 'const timer = globalThis.setTimeout(fn, delayMs);' }],
    ],
    [
      'web/transport/deferred-sfu-transport.ts',
      [{ waitId: 'sfu-attach-connect', pattern: 'timer = globalThis.setTimeout(() => {' }],
    ],
    [
      'web/transport/cf-realtime-channels.ts',
      [
        { waitId: 'sfu-attach-connect', pattern: 'const timer = globalThis.setTimeout(() => {' },
        { waitId: 'sfu-attach-connect', pattern: 'const timer = globalThis.setTimeout(() => {' },
      ],
    ],
  ]);
  for (const file of tsFiles) {
    const src = readRepo(file);
    for (const line of src.split('\n')) {
      if (!/\bsetTimeout\s*\(/.test(line)) continue;
      const trimmed = line.trim();
      const boundedMatch = (boundedSites.get(file) ?? []).find((site) => trimmed.includes(site.pattern));
      const inBounded =
        boundedMatch !== undefined &&
        (boundedMatch.waitId === null || SHELL_WAITS.some((wait) => wait.id === boundedMatch.waitId));
      assert.ok(inBounded, `Unlisted or unbacked setTimeout in ${file}: ${trimmed}`);
    }
  }
});

test('docs/v2-play-shell-machine.md matches generated Mermaid stateDiagram-v2 byte-for-byte', () => {
  const actual = readRepo('docs/v2-play-shell-machine.md');
  const expected = renderShellMachineDoc();
  assert.equal(actual, expected);
});

test('binder closed-world: every view-model ID exists in play-v2.html and all state-dependent IDs are controlled', () => {
  const htmlIds = new Set(collectIds(readRepo('web/play/play-v2.html')));
  // SAFETY: committed manifest fixture matches ParityManifest shape; asserted in v2-play-parity-manifest.test.ts.
  const manifest = JSON.parse(readRepo('tests/ts/fixtures/play-parity-manifest.json')) as ParityManifest;
  const viewIds = Object.keys(shellView(initShellState()).shown);

  for (const id of [...viewIds, ...DEBUG_DIAGNOSTIC_IDS, ...HIDDEN_DEFAULT_EXTRA_IDS]) {
    assert.equal(htmlIds.has(id), true, `controlled ID #${id} missing from web/play/play-v2.html`);
  }
  const viewIdSet = new Set(viewIds);
  const stateDeps = [
    ...PRIMARY_SCREEN_ROOT_IDS,
    ...HOST_ONLY_CONTROL_IDS,
    'toolbar',
    'guest-status',
    'player-controls',
  ];
  assert.deepEqual(
    stateDeps.filter((id) => !viewIdSet.has(id)),
    [],
  );
  assert.deepEqual(
    [...PRIMARY_SCREEN_ROOT_IDS, ...HOST_ONLY_CONTROL_IDS].filter((id) => !(id in manifest.ids)),
    [],
  );

  // Verify applyShellView routes every ID through setShown (toggling both hidden and .hidden) and hides extras.
  type FakeEl = { hidden: boolean; classes: Set<string>; classList: { toggle(c: string, f?: boolean): boolean } };
  const els = new Map<string, FakeEl>();
  for (const id of [...viewIds, ...DEBUG_DIAGNOSTIC_IDS, ...HIDDEN_DEFAULT_EXTRA_IDS]) {
    const classes = new Set<string>();
    const toggle = (c: string, f?: boolean) =>
      (f ?? !classes.has(c)) ? (classes.add(c), true) : (classes.delete(c), false);
    els.set(id, { hidden: false, classes, classList: { toggle } });
  }
  // SAFETY: fake Document supplies only getElementById, which is all applyShellView touches.
  const fakeDoc = Object.assign(Object.create(null), {
    getElementById: (id: string) => els.get(id) ?? null,
  }) satisfies object as Document;

  applyShellView(fakeDoc, shellView(initShellState()), false);
  assert.deepEqual([els.get('overlay')?.hidden, els.get('overlay')?.classes.has('hidden')], [false, false]);
  assert.deepEqual([els.get('game')?.hidden, els.get('game')?.classes.has('hidden')], [true, true]);
  for (const id of [...DEBUG_DIAGNOSTIC_IDS, ...HIDDEN_DEFAULT_EXTRA_IDS]) {
    assert.equal(els.get(id)?.hidden, true, `#${id} must be hidden when debugUi=false`);
  }
  const hiddenExtraSet = new Set<string>(HIDDEN_DEFAULT_EXTRA_IDS);
  for (const id of ['v2-audio-controls', 'v2-audio-mute-btn', 'v2-audio-volume'] as const) {
    assert.equal(hiddenExtraSet.has(id), false, `#${id} un-hidden in PR 4A`);
    assert.equal(els.get(id)?.hidden, true, `#${id} hidden in lobby`);
  }
  const playingAudioView = shellView({ ...initShellState(), screen: 'playing' });
  for (const id of ['v2-audio-controls', 'v2-audio-mute-btn', 'v2-audio-volume'] as const) {
    assert.equal(playingAudioView.shown[id], true, `#${id} shown when playing`);
  }
  applyShellView(fakeDoc, shellView(initShellState()), true);
  assert.deepEqual([els.get('v2-diag-meta')?.hidden, els.get('v2-perf-readout')?.hidden], [false, true]);

  const soloBinder = createShellBinder({ doc: fakeDoc, localPid: 'p-solo', soloRequested: true, debugUi: false });
  assert.deepEqual(
    [soloBinder.getState().screen, els.get('overlay')?.hidden, els.get('game-loading')?.hidden],
    ['lobby', false, true],
  );
  soloBinder.noteOwnRom(true, null);
  assert.deepEqual(
    [soloBinder.getState().screen, els.get('overlay')?.hidden, els.get('game-loading')?.hidden],
    ['loading', true, false],
  );
  soloBinder.dispatch({ type: 'CORE_READY' });
  assert.deepEqual(
    [els.get('v2-audio-controls')?.hidden, els.get('v2-audio-mute-btn')?.hidden, els.get('v2-audio-volume')?.hidden],
    [false, false, false],
  );

  const hostRenders: Array<readonly [boolean, ShellMode, boolean]> = [];
  const binder = createShellBinder({
    doc: fakeDoc,
    localPid: 'p0',
    soloRequested: false,
    debugUi: false,
    onHostControlsRender: (hostShown, mode, auth) => hostRenders.push([hostShown, mode, auth]),
  });
  binder.dispatch({ type: 'SET_BANNER', key: 'matchSavePrompt', open: true });
  const base = { name: null, seatGeneration: 1, disconnectedAtMs: null, sfuOnlyPreferred: false, sealedAtFrame: null };
  const viewWithRomReady = (
    p0: boolean,
    p1: boolean,
    state: 'lobby' | 'playing' = 'lobby',
    attemptId = state === 'playing' ? 1 : 0,
    mode: 'rollback' | 'lockstep' | 'streaming' = 'rollback',
  ): RoomView => ({
    roomId: 'RM01',
    roomVersion: 1,
    engineVersion: 'v2',
    mode,
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId,
    delay: 2,
    gameId: 'ssb64',
    romSha256: null,
    sessionSaveHash: null,
    spectatorCount: 0,
    state,
    seats: [0, 1, 2, 3].map((slot) => ({
      ...base,
      slot,
      pid: slot < 2 ? `p${slot}` : null,
      connected: slot < 2,
      romReady: slot === 0 ? p0 : slot === 1 ? p1 : false,
    })),
  });

  binder.syncFromRoomView(viewWithRomReady(false, false), true);
  assert.equal(els.get('v2-match-save-banner')?.hidden, false, 'matchSavePrompt banner survives RoomView sync');
  assert.deepEqual(computeStartButton(binder.getState()), { enabled: false, label: 'Waiting for ROMs (1/2)' });
  binder.syncFromRoomView(viewWithRomReady(true, true), true);
  assert.equal(computeStartButton(binder.getState()).enabled, true);
  binder.syncFromRoomView({ ...viewWithRomReady(true, false), romSharing: true }, true);
  assert.equal(computeStartButton(binder.getState()).enabled, true, 'romSharing clears Waiting for ROMs in Rollback');
  binder.syncFromRoomView({ ...viewWithRomReady(true, false, 'lobby', 0, 'streaming'), romSharing: true }, true);
  assert.equal(binder.getState().romSharing, false, 'romSharing auto-disables in Streaming');

  binder.dispatch({ type: 'SET_MODE', mode: 'classic' });
  binder.syncFromRoomView(viewWithRomReady(true, true, 'lobby', 0, 'rollback'), true);
  assert.deepEqual([binder.getState().mode, hostRenders.at(-1)], ['classic', [true, 'classic', false]]);
  binder.syncFromRoomView(viewWithRomReady(true, true, 'playing', 1, 'streaming'), true);
  assert.deepEqual([binder.getState().mode, hostRenders.at(-1)], ['streaming', [false, 'streaming', true]]);
  binder.syncFromRoomView(viewWithRomReady(true, true, 'lobby', 0, 'rollback'), true);
  assert.deepEqual([binder.getState().mode, hostRenders.at(-1)], ['rollback', [true, 'rollback', true]]);

  // Fresh host binder adopts room's initial streaming mode on first RoomView sync while preserving later edits.
  const streamBinder = createShellBinder({ doc: fakeDoc, localPid: 'p0', soloRequested: false, debugUi: false });
  streamBinder.syncFromRoomView({ ...viewWithRomReady(true, false, 'lobby', 0, 'streaming') }, true);
  assert.equal(streamBinder.getState().mode, 'streaming');
  assert.equal(computeStartButton(streamBinder.getState()).enabled, true);
  streamBinder.dispatch({ type: 'SET_MODE', mode: 'classic' });
  streamBinder.syncFromRoomView({ ...viewWithRomReady(true, false, 'lobby', 0, 'streaming') }, true);
  assert.equal(streamBinder.getState().mode, 'classic');

  binder.syncFromRoomView(viewWithRomReady(true, false), true);
  assert.equal(computeStartButton(binder.getState()).enabled, false);
  assert.equal(computeStartButton(binder.getState()).label, 'Waiting for ROMs (1/2)');

  // P2: selecting/using a ROM in lobby stays in lobby with #overlay visible and #game-loading hidden (never auto-starts).
  binder.noteOwnRom(true, viewWithRomReady(true, false));
  assert.deepEqual(
    [binder.getState().screen, els.get('overlay')?.hidden, els.get('game-loading')?.hidden, els.get('game')?.hidden],
    ['lobby', false, true, true],
  );
  assert.equal(computeStartButton(binder.getState()).enabled, false);

  binder.noteOwnRom(true, viewWithRomReady(true, true));
  assert.deepEqual(
    [binder.getState().screen, els.get('overlay')?.hidden, els.get('game-loading')?.hidden, els.get('game')?.hidden],
    ['lobby', false, true, true],
  );
  assert.equal(
    computeStartButton(binder.getState()).enabled,
    true,
    'Start Game enabled after own ROM selected in ready lobby without auto-starting',
  );

  // P1: guest without ROM or after boot rejection stays on #overlay across syncFromRoomView until new ROM or new attempt.
  const guest = createShellBinder({ doc: fakeDoc, localPid: 'p1', soloRequested: false, debugUi: false });
  const playingView = viewWithRomReady(true, false, 'playing', 1);
  guest.syncFromRoomView(viewWithRomReady(true, false, 'lobby', 0), true);
  guest.syncFromRoomView(playingView, false);
  assert.deepEqual([guest.getState().screen, els.get('overlay')?.hidden], ['lobby', false]);
  guest.noteBootRejected(1);
  guest.syncFromRoomView(playingView, true);
  assert.deepEqual(
    [guest.getState().screen, els.get('overlay')?.hidden, els.get('game-loading')?.hidden],
    ['lobby', false, true],
  );
  guest.noteOwnRom(true, playingView);
  assert.deepEqual([guest.getState().screen, els.get('game-loading')?.hidden], ['loading', false]);
  guest.noteBootRejected(1);
  guest.syncFromRoomView(viewWithRomReady(true, false, 'playing', 2), true);
  assert.equal(guest.getState().screen, 'loading');
  // Pre-RoomView noteOwnRom in room mode keeps lobby overlay visible until Start Game / playing RoomView arrives.
  const early = createShellBinder({ doc: fakeDoc, localPid: 'p0', soloRequested: false, debugUi: false });
  early.noteOwnRom(true, null);
  assert.deepEqual(
    [early.getState().screen, els.get('overlay')?.hidden, els.get('game-loading')?.hidden],
    ['lobby', false, true],
  );
  early.syncFromRoomView(viewWithRomReady(true, false, 'lobby', 0), true);
  assert.deepEqual([early.getState().screen, els.get('overlay')?.hidden], ['lobby', false]);

  // ROM-free streaming guest + watcher advance lobby -> loading -> playing and never bounce on RoomView updates.
  for (const pid of ['p1', 'watcher']) {
    const rx = createShellBinder({ doc: fakeDoc, localPid: pid, soloRequested: false, debugUi: false });
    const streamPlaying = viewWithRomReady(true, false, 'playing', 1, 'streaming');
    rx.syncFromRoomView(viewWithRomReady(true, false, 'lobby', 0, 'streaming'), false);
    rx.syncFromRoomView(streamPlaying, false);
    assert.equal(rx.getState().screen, 'loading');
    rx.dispatch({ type: 'CORE_READY' });
    rx.syncFromRoomView(streamPlaying, false);
    assert.deepEqual(
      [rx.getState().screen, els.get('overlay')?.hidden, els.get('game')?.hidden],
      ['playing', true, false],
    );
    rx.syncFromRoomView(viewWithRomReady(true, false, 'lobby', 1, 'streaming'), false);
    assert.equal(rx.getState().screen, 'lobby');
    rx.dispose();
  }

  let closedCount = 0;
  const sb = createShellBinder({
    doc: fakeDoc,
    localPid: 'p0',
    soloRequested: false,
    debugUi: false,
    onRemapOverlayClosed: () => void (closedCount += 1),
  });
  assert.equal(!sb.isGameplayVisible() && sb.getPreviewPhase() === 'none', true);
  sb.syncFromRoomView(viewWithRomReady(true, true, 'playing', 1), true);
  sb.dispatch({ type: 'CORE_READY' });
  sb.dispatch({ type: 'OPEN_OVERLAY', overlay: 'ingame-remap' });
  sb.dispatch({ type: 'OPEN_OVERLAY', overlay: 'ingame-remap' });
  assert.equal(sb.isGameplayVisible() && sb.getActiveOverlay() === 'ingame-remap', true);
  sb.dispatch({ type: 'TOGGLE_OVERLAY', overlay: 'more-dropdown' });
  sb.dispatch({ type: 'OPEN_OVERLAY', overlay: 'ingame-remap' });
  sb.dispatch({ type: 'RETURN_TO_LOBBY' });
  assert.equal(closedCount, 2);
  sb.dispose();
});

test('PR 4B shell visibility, #v2-room-btn attemptId guard, and popover top-layer fallback', () => {
  const playView = shellView({ ...initShellState(), screen: 'playing', role: 'host' });
  const specPlay = shellView({ ...initShellState(), screen: 'playing', role: 'spectator' });
  const guestLobby = shellView({ ...initShellState(), screen: 'lobby', role: 'guest' });
  const guestLobbyWithRom = shellView({ ...initShellState(), screen: 'lobby', role: 'guest', ownRomHashed: true });
  const hostLobby = shellView({ ...initShellState(), screen: 'lobby', role: 'host' });
  assert.deepEqual([playView.shown['toolbar-resync'], specPlay.shown['toolbar-resync']], [true, false]);
  assert.deepEqual(
    [
      guestLobby.shown['watch-instead-row'],
      guestLobbyWithRom.shown['watch-instead-row'],
      hostLobby.shown['watch-instead-row'],
      playView.shown['watch-instead-row'],
    ],
    [true, false, false, false],
  );

  let [pops, hides, shouldThrow] = [0, 0, false];
  const attrs = new Map<string, string>();
  const mk = () => {
    const cls = new Set<string>();
    return {
      hidden: false,
      cls,
      classList: { toggle: (c: string, f?: boolean) => (f ? cls.add(c) : cls.delete(c), Boolean(f)) },
    };
  };
  const roomBtn = mk();
  const more = {
    ...mk(),
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => attrs.delete(k),
    matches: (s: string) => s === ':popover-open' && attrs.get('popover') === 'manual',
    showPopover: () =>
      shouldThrow
        ? (() => {
            throw new Error('boom');
          })()
        : void (pops += 1),
    hidePopover: () => void (hides += 1),
  };
  const els = new Map([
    ['v2-room-btn', roomBtn],
    ['more-dropdown', more],
    ...['overlay', 'game', 'game-loading', 'toolbar', 'toolbar-info'].map((id) => [id, mk()] as const),
  ]);
  // SAFETY: minimal test Document mock covers only getElementById.
  const doc = { getElementById: (id: string) => els.get(id) ?? null } satisfies object as Document;
  // SAFETY: RoomView stub provides only fields read by syncFromRoomView (#v2-room-btn attemptId guard).
  const mkRoom = (state: RoomView['state'], attemptId: number) =>
    ({
      attemptId,
      state,
      roomOwnerId: 'p0',
      delay: 2,
      mode: 'rollback',
      seats: [
        // SAFETY: Seat stub supplies fields read by syncFromRoomView.
        { slot: 0, pid: 'p0', connected: true, romReady: true } satisfies Partial<
          RoomView['seats'][0]
        > as RoomView['seats'][0],
      ],
    }) satisfies Partial<RoomView> as RoomView;
  const sb = createShellBinder({ doc, localPid: 'p0', soloRequested: false, debugUi: false });
  assert.equal(playView.shown['v2-room-btn'], false);
  sb.syncFromRoomView(mkRoom('playing', 1), true);
  sb.dispatch({ type: 'CORE_READY' });
  assert.equal(roomBtn.hidden, true);
  sb.dispatch({ type: 'CORE_READY' });
  sb.dispatch({ type: 'TOGGLE_OVERLAY', overlay: 'more-dropdown' });
  assert.deepEqual([attrs.get('popover'), pops], ['manual', 1]);
  sb.dispatch({ type: 'OPEN_OVERLAY', overlay: 'info-overlay' });
  assert.equal(els.get('toolbar-info')?.cls.has('active'), true);
  sb.dispatch({ type: 'CLOSE_OVERLAY' });
  assert.deepEqual([attrs.has('popover'), hides, els.get('toolbar-info')?.cls.has('active')], [false, 1, false]);
  shouldThrow = true;
  sb.dispatch({ type: 'TOGGLE_OVERLAY', overlay: 'more-dropdown' });
  assert.equal(attrs.has('popover'), false);
  shouldThrow = false;
  sb.dispatch({ type: 'OPEN_OVERLAY', overlay: 'more-dropdown' });
  assert.equal(attrs.get('popover'), 'manual');
  sb.dispose();
  assert.deepEqual([attrs.has('popover'), hides], [false, 2]);
  const noPop = { ...mk(), hasAttribute: (k: string) => attrs.has(k), removeAttribute: (k: string) => attrs.delete(k) };
  Object.assign(noPop, {
    matches: () => {
      throw new SyntaxError('bad');
    },
  });
  attrs.set('popover', 'manual');
  // SAFETY: minimal Document stub covering #more-dropdown without showPopover.
  const noPopDoc = {
    getElementById: (id: string) => (id === 'more-dropdown' ? noPop : null),
  } satisfies object as Document;
  applyShellView(
    noPopDoc,
    shellView({ ...initShellState(), screen: 'playing', activeOverlay: 'more-dropdown' }),
    false,
  );
  assert.equal(attrs.has('popover'), false);
});

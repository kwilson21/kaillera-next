import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { LOCKSTEP_ABSENT_BOUND_S, SEAL_REPORT_DEADLINE_S } from '../../shared/constants.ts';
import { DEFAULT_TEARDOWN_TIMEOUT_MS } from '../../web/play/core-host.ts';
import {
  computeStartButton,
  HOST_ONLY_CONTROL_IDS,
  initShellState,
  PRIMARY_SCREEN_ROOT_IDS,
  renderShellMachineDoc,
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
  getShellWait,
  SHELL_WAIT_GAPS,
  SHELL_WAITS,
  startShellWait,
  type ShellWaitId,
} from '../../web/play/shell-waits.ts';
import { startButton as oracleStartButton } from '../../web/src/play/room-view.ts';
import { DIRECT_CONNECT_DEADLINE_MS } from '../../web/transport/dual-path.ts';
import { DEFAULT_TRANSFER_STALL_DEADLINE_MS } from '../../web/transport/resumable-transfer.ts';
import { FREEZE_RECOVERY_MS } from '../../web/workers/frame-clock.ts';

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
    ['SEAL_REPORT_DEADLINE_S * 1000', SEAL_REPORT_DEADLINE_S * 1000],
    ['LOCKSTEP_ABSENT_BOUND_S * 1000', LOCKSTEP_ABSENT_BOUND_S * 1000],
    ['DIRECT_CONNECT_DEADLINE_MS', DIRECT_CONNECT_DEADLINE_MS],
    ['DEFAULT_TRANSFER_STALL_DEADLINE_MS', DEFAULT_TRANSFER_STALL_DEADLINE_MS],
    ['FREEZE_RECOVERY_MS', FREEZE_RECOVERY_MS],
  ]);
  const ids = new Set<string>();
  for (const w of SHELL_WAITS) {
    assert.equal(ids.has(w.id), false, `duplicate wait id ${w.id}`);
    ids.add(w.id);
    assert.equal(w.id.includes('match-save-ttl'), false, 'TTLs must not appear in SHELL_WAITS');
    assert.ok(Number.isFinite(w.deadlineMs) && w.deadlineMs > 0, `${w.id}: deadlineMs must be finite > 0`);
    assert.equal(w.deadlineMs, expectedByConst.get(w.deadlineConst), `${w.id}: must match imported constant`);
    assert.equal(getShellWait(w.id).id, w.id);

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

  // Forward check: every pinned GAP anchor must still exist in its declared file.
  const gapAnchoredFiles = new Set<string>();
  for (const gap of SHELL_WAIT_GAPS) {
    const src = readRepo(gap.file);
    assert.ok(src.includes(gap.anchor), `GAP "${gap.id}" anchor "${gap.anchor}" missing in ${gap.file}`);
    gapAnchoredFiles.add(gap.file);
  }

  // Reverse check: every setTimeout in web/play & web/transport is either a known bounded site or pinned in SHELL_WAIT_GAPS.
  const boundedSites = new Map<string, readonly string[]>([
    [
      'web/play/core-host.ts',
      ['globalThis.setTimeout(resolve, 0)', 'globalThis.setTimeout(resolve, this.teardownTimeoutMs)'],
    ],
    ['web/play/shell-waits.ts', ['globalThis.setTimeout(() =>']],
  ]);
  const gapTimeoutSites = new Map<string, readonly { readonly gapId: string; readonly pattern: string }[]>([
    ['web/play/index.ts', [{ gapId: 'ws-room-connect', pattern: 'globalThis.setTimeout(fn, delayMs)' }]],
  ]);
  for (const file of tsFiles) {
    const src = readRepo(file);
    for (const line of src.split('\n')) {
      if (!/\bsetTimeout\s*\(/.test(line)) continue;
      const trimmed = line.trim();
      const inBounded = (boundedSites.get(file) ?? []).some((pat) => trimmed.includes(pat));
      const inGap = (gapTimeoutSites.get(file) ?? []).some(
        (g) => trimmed.includes(g.pattern) && SHELL_WAIT_GAPS.some((gap) => gap.id === g.gapId),
      );
      assert.ok(inBounded || inGap, `Unlisted setTimeout in ${file}: ${trimmed}`);
    }
  }
  assert.ok(gapAnchoredFiles.size >= 3);
});

test('docs/v2-play-shell-machine.md matches generated Mermaid stateDiagram-v2 byte-for-byte', () => {
  const actual = readRepo('docs/v2-play-shell-machine.md');
  const expected = renderShellMachineDoc();
  assert.equal(actual, expected);
});

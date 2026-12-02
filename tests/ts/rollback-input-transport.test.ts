import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { decodeInput, decodeWords, encodeInput } from '../../web/src/input-wire.ts';
import { framesToSendAgain } from '../../web/src/input-resend.ts';

const source = readFileSync(new URL('../../web/static/netplay-rollback.js', import.meta.url), 'utf8');
function between(start: string, end: string) {
  const i = source.indexOf(start),
    j = source.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, `missing sender between ${start} and ${end}`);
  return source.slice(i, j);
}
function engineFunction(name: string) {
  return between('  const ' + name + ' =', '\n  };') + '\n  };';
}
for (const mode of ['dual', 'unreliable']) {
  test(`closing the optional channel in ${mode} keeps existing input wait deadlines`, () => {
    const closed = { readyState: 'connecting' };
    const peer = { slot: 2, rbDc: closed, rbDcUnreliable: true };
    const context = vm.createContext({ closed, peer, mode });
    const state = vm.runInContext(
      `
      const _peers = { remote: peer }, _dcBufferStaleStreak = { remote: 2 }, _rbTransport = mode;
      const _rbInputStallAt = new Map([[1, 1000], [2, 1050]]);
      const _lockstepWaitAt = new Map([[2, 1100]]);
      let fallback = null;
      const _syncLog = () => {};
      const _effectivePeerTransport = (p) => p?.rbTransport || _rbTransport;
      const _switchPeerInputsToReliable = (_sid, _p, reason) => { fallback = reason; };
      const _switchInputsToReliable = (reason) => { fallback = reason; };
      ${engineFunction('clearPeerStallTimers')}
      ${engineFunction('resetPeerRollbackTransport')}
      ${engineFunction('setupRollbackInputDataChannel')}
      setupRollbackInputDataChannel('remote', closed);
      closed.onclose();
      [_rbInputStallAt.get(1), _rbInputStallAt.get(2), _lockstepWaitAt.get(2),
        peer.rbDc, peer.rbDcUnreliable, _dcBufferStaleStreak.remote, fallback];
      `,
      context,
    );
    assert.deepEqual(Array.from(state), [
      1000,
      1050,
      1100,
      null,
      false,
      0,
      mode === 'unreliable' ? 'rb-dc-close' : null,
    ]);
  });
}

const pad = { buttons: 8, lx: -48, ly: 29, cx: -12, cy: 24 };
const frame = 140;
function sender(mode: 'dual' | 'reliable' | 'unreliable' = 'dual', mesh = false) {
  const writes: { channel: string; data: ArrayBuffer }[] = [];
  const channel = (label: string) => ({
    label,
    readyState: 'open',
    bufferedAmount: 0,
    fail: false,
    send(data: ArrayBuffer) {
      if (this.fail) throw new Error('channel closed while sending');
      if (typeof data !== 'string') writes.push({ channel: label, data });
    },
  });
  const peer = {
    slot: 1,
    lastAckFromPeer: 0,
    lastFrameFromPeer: 118,
    rbDcUnreliable: true,
    dc: channel('lockstep'),
    rbDc: channel('rollback-input'),
  };
  const activePeers = [peer];
  if (mesh) {
    activePeers.push({ ...peer, slot: 2, dc: channel('lockstep-2'), rbDc: channel('rollback-input-2') });
  }
  const resendAtSwitch: Record<number, { from: number; upTo: number; ack: number }> = {};
  const historyChannels = new WeakSet();
  let now = 1000;
  const context = vm.createContext({
    performance: { now: () => now },
    activePeers,
    _rbTransport: mode,
    _frameNum: frame,
    _syncQueueEpoch: 0,
    _trainingCapture: null,
    KNState: { matchId: 'match' },
    socket: { id: 'guest' },
    menuStartBarrier: { suppressInput: false },
    _resendAtSwitch: resendAtSwitch,
    _repeatInputHistoryChannels: historyChannels,
    // A resync can rewind the guest into an already authored range.
    _localInputs: Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [frame - 30 + i, { ...pad, buttons: i + 1 }] as const).filter(
        ([tag]) => tag !== frame,
      ),
    ),
    window: { KNCore: { framesToSendAgain }, EJS_emulator: { paused: false } },
    KNShared: { encodeInput, ZERO_INPUT: { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 } },
    localInput: pad,
  });
  const tick = vm.runInContext(
    `
    let _useCRollback = true, _rbPendingInputLastLogAt = 0, _checkpointBootInput = null;
    const _effectivePeerTransport = (p) => p?.rbTransport || _rbTransport;
    const _catchUpTo = -1, _syncLog = () => {}, _formatInputBrief = () => '';
    const getActivePeers = () => activePeers, _resumeInputGuardUntil = 0, _lifecycleResyncPending = false;
    ${between('  const _resumeSuppressesLocalInput =', ';')};
    ${['KN_MAX_VISIBLE_ROLLBACK_DEPTH', 'RB_RESEND_AT_SWITCH_MAX', 'RB_INPUT_HISTORY_MAX', 'DC_BUFFER_THRESHOLD', 'INPUT_RESEND_EVERY_MS', 'INPUT_RESEND_RELIABLE_MS'].map((k) => between('  const ' + k + ' =', ';') + ';').join('\n')}
    let _rbTransportPacketsSent = 0, _catchUpSendsReliable = 0, _catchUpSendsUnreliable = 0;
    const _authoredOwnerInputs = new Map(), INPUT_PAST_WINDOW_FRAMES = 240;
    const PHASE_RUNNING = 5, _phase = PHASE_RUNNING, _hasKnSync = true;
    const RB_WORKER_COPROC = false, _isSpectator = false, _demoMode = false;
    let _activeRoster = new Set([0, 1, 2]), remix = false, gameplay = true;
    const _isSmashRemix = () => remix, _readMenuPhase = () => ({ gameplay });
    ${between('  const _normalOwnerMode =', '  const _ownerTuple =')}
    const _playerSlot = 1, _extraInputDelay = 0, joinHoldsOwnInput = false, _checkpoint = null;
    const suppressLateJoinBootstrapInput = false, suppressEjsPausedInput = false, suppressResumeGuardInput = false;
    const _auditRecordLocal = () => {}, readLocalInput = () => localInput;
    const _applyExtraInputDelay = (input) => input, _cloneInput = (input) => ({ ...input }), _deadbandStick = (input) => input;
    ${between('  const _ownerTuple =', '  const _ownerSession =')}

    ${engineFunction('_buildInputHistoryTail')}
    let _resyncCount = 0;
    ${between('  let _reconnectHistory =', '  const _sendReconnectInputHistory =')}
    ${engineFunction('_sendFrameInput')}
    ${engineFunction('_sendPendingRollbackInitInput')}
    ${engineFunction('_keepReliableInputs')}
    ${engineFunction('_sendResendAtSwitch')}
    const _peers = { remote: activePeers[0] }, DELAY_FRAMES = 2, _inputAskedAt = {}, _remoteInputs = {};
    const _isPeerPendingLateJoin = () => false, _settleInputsBefore = () => {}, _feedCInput = () => {};
    ${engineFunction('_settleInputsAtResync')}
    () => {
      ${between('    const hadLocalInputForFrame = Object.prototype.hasOwnProperty.call(_localInputs, _frameNum);\n    const inputSuppressed', '    // ── DC health monitor')}
    }
  `,
    context,
  );
  const decoded = () =>
    writes.map(({ data }) => {
      const packet = decodeInput(data);
      assert.equal(packet.frame, frame);
      assert.equal(packet.ackFrame, 118);
      const { buttons, lx, ly, cx, cy } = packet;
      assert.deepEqual({ buttons, lx, ly, cx, cy }, pad);
      const records = ('redundant' in packet && packet.redundant) || [];
      for (const r of records) assert.deepEqual(r, { ...pad, frame: r.frame, buttons: r.frame - frame + 31 });
      return { history: records.map((r) => r.frame) };
    });
  return {
    peer,
    resendAtSwitch,
    tick,
    writes,
    historyChannels,
    activePeers,
    channels: () => writes.map((w) => w.channel),
    decoded,
    advance: (ms: number) => {
      now += ms;
    },
    authored: (tag = frame) => Number(vm.runInContext(`_currentAuthoredOwnerInput(${tag})?.sent ?? false`, context)),
    settle: () => vm.runInContext('_settleInputsAtResync({}, _frameNum + 1)', context),
    nextFrame: () => vm.runInContext('_frameNum++', context),
    waitForInit: () => vm.runInContext('_useCRollback = false', context),
    pendingTick: () => vm.runInContext('_sendPendingRollbackInitInput()', context),
    arm: () => vm.runInContext('_useCRollback = true', context),
    setPlayers: (size: number) => vm.runInContext(`_activeRoster = new Set([0, 1, 2].slice(0, ${size}))`, context),
    setRemixMenu: (active: boolean) => vm.runInContext(`remix = true; gameplay = ${!active}`, context),
    pauseEmulator: () => vm.runInContext('window.EJS_emulator.paused = true', context),
    suppress: (active: boolean) => vm.runInContext(`menuStartBarrier.suppressInput = ${active}`, context),
    replaceEpoch: () => vm.runInContext('_syncQueueEpoch++', context),
    replaceInput: () => vm.runInContext('_localInputs[_frameNum] = { ...localInput }', context),
    forgetInput: (tag: number) => vm.runInContext(`delete _localInputs[${tag}]`, context),
    holdRecentInput: () =>
      vm.runInContext('for (let f = _frameNum - 7; f < _frameNum; f++) _localInputs[f] = localInput;', context),
  };
}

test('dual sends history on the fast channel and the current frame on both channels', () => {
  const f = sender();
  f.peer.lastAckFromPeer = frame - 8;
  f.tick();
  assert.deepEqual(f.channels(), ['rollback-input', 'lockstep']);
  const [fast, reliable] = f.decoded();
  assert.equal(f.writes[1]!.data.byteLength, 24);
  assert.deepEqual(reliable!.history, []);
  assert.equal(f.writes[0]!.data.byteLength, 80);
  assert.deepEqual(
    fast!.history,
    Array.from({ length: 7 }, (_, i) => frame - 7 + i),
  );
  for (const { data } of f.writes) {
    assert.deepEqual(decodeWords(Array.from(new Int32Array(data))), {
      frame,
      ...pad,
      ackFrame: 118,
      redundant: [],
    });
  }
  assert.equal(f.authored(), 1);
});

test('repeated history stays on the peer connection that advertised it', () => {
  const f = sender('dual', true);
  f.holdRecentInput();
  const [modern, legacy] = f.activePeers;
  modern!.lastAckFromPeer = legacy!.lastAckFromPeer = frame - 8;
  f.historyChannels.add(modern!.dc);
  f.tick();
  assert.deepEqual(
    f.writes.map(({ data }) => data.byteLength),
    [28, 80, 24, 24],
  );
  const repeated = decodeInput(f.writes[0]!.data);
  const compact = decodeInput(f.writes[1]!.data);
  assert.deepEqual(repeated, compact);
});

test('ordered history alone repairs a lagging peer if its first admissible fast packet is lost', () => {
  const f = sender();
  f.peer.lastAckFromPeer = frame - 9;
  f.tick();
  const [fast, ordered] = f.decoded();
  assert.ok(!fast!.history.includes(frame - 8));
  assert.deepEqual(
    ordered!.history,
    Array.from({ length: 8 }, (_, i) => frame - 8 + i),
  );
});

test('a failed fast retry cannot reuse an old send to omit ordered history', () => {
  const f = sender();
  f.peer.lastAckFromPeer = frame - 8;
  f.tick();
  assert.deepEqual(f.decoded()[1]!.history, []);

  f.peer.rbDc.fail = true;
  f.advance(100);
  f.tick();
  assert.deepEqual(f.channels(), ['rollback-input', 'lockstep', 'lockstep']);
  assert.ok(f.decoded()[2]!.history.includes(frame - 7));
});

test('a fast packet repairs a recent hole below the highest ack while ordered delivery is blocked', () => {
  const f = sender();
  f.peer.lastAckFromPeer = frame - 1;
  f.tick();
  // Only the fast packet gets through. The receiver already acknowledged a
  // later input, but is still missing the oldest one in its rollback window.
  const [fast, reliable] = f.decoded();
  assert.deepEqual(reliable!.history, []);
  assert.ok(fast!.history.includes(frame - 7));
});

test('an incomplete fast history keeps the ordered fallback history', () => {
  const f = sender();
  f.forgetInput(frame - 5);
  f.tick();
  const [fast, ordered] = f.decoded();
  assert.equal(fast!.history.length, 6);
  assert.equal(ordered!.history.length, 13);
  assert.ok(ordered!.history.includes(frame - 8));
});

test('dual queues fast packets for every peer before an ordered retry backlog', () => {
  const f = sender('dual', true);
  f.resendAtSwitch[1] = { from: frame - 2, upTo: frame - 1, ack: 0 };
  f.tick();
  assert.deepEqual(
    f.writes.map(({ channel, data }) => [channel, decodeInput(data).frame]),
    [
      ['rollback-input', frame],
      ['rollback-input-2', frame],
      ['lockstep', frame - 2],
      ['lockstep', frame - 1],
      ['lockstep', frame],
      ['lockstep-2', frame],
    ],
  );
  assert.equal(f.authored(), 1);
});

for (const problem of ['closed', 'reliable-instead', 'backpressured', 'throwing'] as const) {
  test(`dual preserves reliable delivery when the fast channel is ${problem}`, () => {
    const f = sender();
    if (problem === 'closed') f.peer.rbDc.readyState = 'closed';
    if (problem === 'reliable-instead') f.peer.rbDcUnreliable = false;
    if (problem === 'backpressured') f.peer.rbDc.bufferedAmount = 8192;
    if (problem === 'throwing') f.peer.rbDc.fail = true;
    f.tick();
    assert.deepEqual(f.channels(), ['lockstep']);
    assert.deepEqual(
      f.decoded()[0]!.history,
      Array.from({ length: 14 }, (_, i) => frame - 14 + i),
    );
    assert.equal(f.writes[0]!.data.byteLength, 136);
    assert.equal(f.authored(), 1);
  });
}

test('settlement confirms a cached authored input after resending it', () => {
  const f = sender();
  f.peer.dc.fail = f.peer.rbDc.fail = true;
  f.tick();
  assert.equal(f.authored(), 0);
  f.settle();
  assert.equal(f.authored(), 0);

  f.peer.dc.fail = false;
  f.settle();
  assert.deepEqual(
    f.writes.map(({ data }) => decodeInput(data).frame),
    [frame - 1, frame],
  );
  assert.equal(f.authored(frame - 1), 0);
  assert.equal(f.authored(), 1);
});

test('a cached input can prove its first successful fast or queued reliable retry', () => {
  for (const carrier of ['rbDc', 'dc'] as const) {
    const f = sender();
    f.peer.dc.fail = f.peer.rbDc.fail = true;
    f.tick();
    assert.equal(f.writes.length, 0);
    assert.equal(f.authored(), 0);

    f.peer[carrier].fail = false;
    f.advance(250);
    f.tick();
    assert.deepEqual(f.channels(), [f.peer[carrier].label]);
    assert.equal(f.authored(), 1);
  }
});

test('a successful later packet can prove a failed older input in its history', () => {
  const f = sender();
  f.peer.dc.fail = f.peer.rbDc.fail = true;
  f.tick();
  assert.equal(f.authored(), 0);
  f.nextFrame();
  f.peer.rbDc.fail = false;
  f.advance(250);
  f.tick();
  assert.deepEqual(f.channels(), ['rollback-input']);
  const packet = decodeInput(f.writes[0]!.data);
  assert.equal(packet.frame, frame + 1);
  assert.ok('redundant' in packet && packet.redundant.some((record) => record.frame === frame));
  assert.equal(f.authored(), 1);
});

test('startup retains the input sampled before the guest arms', () => {
  const f = sender();
  f.waitForInit();
  f.peer.dc.fail = true;
  f.pendingTick();
  assert.equal(f.authored(), 0);
  f.arm();
  f.tick();
  assert.deepEqual(f.channels(), ['rollback-input']);
  assert.equal(f.authored(), 1);

  const paused = sender();
  paused.waitForInit();
  paused.pauseEmulator();
  paused.pendingTick();
  assert.deepEqual(paused.channels(), ['lockstep']);
  assert.equal(paused.authored(), 0);
});

test('startup keeps the owner proof eligibility from the time the input was sampled', () => {
  const checks = [
    (f: ReturnType<typeof sender>, eligible: boolean) => f.setPlayers(eligible ? 3 : 2),
    (f: ReturnType<typeof sender>, eligible: boolean) => f.setRemixMenu(!eligible),
  ];
  for (const setEligibility of checks) {
    const f = sender();
    f.waitForInit();
    setEligibility(f, false);
    f.pendingTick();
    assert.deepEqual(f.channels(), ['lockstep']);

    setEligibility(f, true);
    f.arm();
    f.tick();
    assert.equal(f.authored(), 0);
  }
});

test('a retry cannot prove a suppressed input, a previous epoch or a replacement input', () => {
  const invalidate = [
    (f: ReturnType<typeof sender>) => f.suppress(false),
    (f: ReturnType<typeof sender>) => f.replaceEpoch(),
    (f: ReturnType<typeof sender>) => f.replaceInput(),
  ];
  for (const [index, change] of invalidate.entries()) {
    const f = sender();
    if (index === 0) f.suppress(true);
    f.peer.dc.fail = f.peer.rbDc.fail = true;
    f.tick();
    change(f);
    f.peer.rbDc.fail = false;
    f.advance(250);
    f.tick();
    assert.deepEqual(f.channels(), ['rollback-input']);
    assert.equal(f.authored(), 0);
  }
});

test('an owner receipt requires the original eligible sample to reach a carrier', () => {
  const paths = {
    cached: (f: ReturnType<typeof sender>) => f.tick(),
    history: (f: ReturnType<typeof sender>) => {
      f.nextFrame();
      f.tick();
    },
    settlement: (f: ReturnType<typeof sender>) => f.settle(),
  };
  const outcomes = ['neither', 'fast', 'ordered', 'both'] as const;
  const deliver = (f: ReturnType<typeof sender>, outcome: (typeof outcomes)[number]) => {
    f.peer.rbDc.fail = outcome !== 'fast' && outcome !== 'both';
    f.peer.dc.fail = outcome !== 'ordered' && outcome !== 'both';
  };
  const packetCarriesSample = ({ data }: ReturnType<typeof sender>['writes'][number]) => {
    const packet = decodeInput(data);
    const records = 'redundant' in packet ? [packet, ...packet.redundant] : [packet];
    return records.some((input) => input.frame === frame && input.buttons === pad.buttons);
  };

  for (const identity of ['current', 'suppressed', 'old epoch', 'replaced sample'] as const) {
    for (const initialDelivery of outcomes) {
      for (const [path, retry] of Object.entries(paths)) {
        for (const retryDelivery of outcomes) {
          const f = sender();
          const scenario = `${identity}, ${initialDelivery} then ${path} on ${retryDelivery}`;
          f.suppress(identity === 'suppressed');
          deliver(f, initialDelivery);
          f.tick();
          assert.equal(f.authored(), Number(identity !== 'suppressed' && f.writes.some(packetCarriesSample)), scenario);

          f.suppress(false);
          if (identity === 'old epoch') f.replaceEpoch();
          if (identity === 'replaced sample') f.replaceInput();
          deliver(f, retryDelivery);
          f.advance(250);
          retry(f);
          assert.equal(f.authored(), Number(identity === 'current' && f.writes.some(packetCarriesSample)), scenario);
        }
      }
    }
  }
});

test('a throwing reliable send still races the current input, and the next tick retries the missing reliable send', () => {
  const f = sender();
  f.peer.dc.fail = true;
  f.tick();
  assert.deepEqual(f.channels(), ['rollback-input']);
  assert.ok(f.decoded()[0]!.history.includes(frame - 1));
  f.peer.lastAckFromPeer = frame; // The fast copy advanced the acknowledgment.
  f.peer.dc.fail = false;
  f.advance(1);
  f.tick();
  assert.deepEqual(f.channels(), ['rollback-input', 'lockstep']);
  assert.equal(f.writes[1]!.data.byteLength, 24);
});

for (const mode of ['reliable', 'unreliable'] as const) {
  test(`explicit ${mode} uses its single carrier`, () => {
    const f = sender(mode);
    f.tick();
    assert.deepEqual(f.channels(), [mode === 'reliable' ? 'lockstep' : 'rollback-input']);
    assert.equal(f.decoded()[0]!.history.length > 0, mode === 'unreliable');
  });
}

test('a stuck simulation frame preserves the independent rate limit on each carrier', () => {
  const f = sender();
  f.tick();
  f.advance(15);
  f.tick();
  assert.deepEqual(f.channels(), ['rollback-input', 'lockstep']);
  f.advance(1);
  f.tick();
  assert.deepEqual(f.channels(), ['rollback-input', 'lockstep', 'rollback-input']);
  f.advance(84);
  f.tick();
  assert.deepEqual(f.channels().slice(-2), ['rollback-input', 'lockstep']);
});

test('the host negotiates the lobby choice unless diagnostics override it', () => {
  const negotiate = (dualInputEnabled?: boolean, overrides: (string | null)[] = [], slot = 0, local = true) => {
    const messages: string[] = [];
    const context = {
      _isLocalDev: local,
      _delayShadow: null,
      _config: { dualInputEnabled },
      _playerSlot: slot,
      _peers: { peer: { dc: { readyState: 'open', send: (message: string) => messages.push(message) } } },
      overrides,
      window: {},
    };
    const transport = vm.runInNewContext(
      `
        const maxDelay = 2, _phase = 0, PHASE_RUNNING = 1, _syncLog = () => {};
        let _rbTransport = 'reliable';
        ${engineFunction('_sendInputTransport')}
        const diag = { ${between('          setTransport(mode) {', '\n          },')} } };
        for (const mode of overrides) diag.setTransport(mode);
        ${between('    // Host broadcasts effective delay so all players', '    _syncLog(`${readyCount + 1} players lockstep-ready')}
        _rbTransport;
      `,
      context,
    );
    return { transport, announcements: messages.filter((message) => message.startsWith('rb-transport:')) };
  };
  const ordered = { transport: 'reliable', announcements: ['rb-transport:reliable'] };
  const dual = { transport: 'dual', announcements: ['rb-transport:reliable', 'rb-transport:dual'] };
  assert.deepEqual(negotiate(), ordered);
  assert.deepEqual(negotiate(false), ordered);
  assert.deepEqual(negotiate(true), dual);
  assert.deepEqual(negotiate(false, ['dual']), dual);
  assert.deepEqual(negotiate(true, ['unreliable'], 0, false), dual);
  assert.deepEqual(negotiate(true, ['reliable']), ordered);
  assert.deepEqual(negotiate(true, ['unreliable']), {
    transport: 'unreliable',
    announcements: ['rb-transport:unreliable'],
  });
  assert.deepEqual(negotiate(true, ['reliable', null]), dual);
  assert.deepEqual(negotiate(false, ['dual', null]), ordered);
  assert.deepEqual(negotiate(true, ['dual'], 1), { transport: 'reliable', announcements: [] });
});

test('a startup resend carries the host policy before the guest arms, with the legacy prefix for dual', () => {
  for (const policy of ['reliable', 'unreliable', 'dual']) {
    const messages: string[] = [];
    const sendStart = vm.runInNewContext(
      `${engineFunction('_sendInputTransport')}
${engineFunction('_sendHostStart')}
_sendHostStart`,
      { DELAY_FRAMES: 3, _rbInitFrame: 42, _rbTransport: policy },
    );
    sendStart({ send: (message: string) => messages.push(message) });
    assert.deepEqual(messages, [
      'rb-delay:3',
      ...(policy === 'dual' ? ['rb-transport:reliable'] : []),
      `rb-transport:${policy}`,
      'rb-init-frame:42',
    ]);
  }
});

test('a retired fast channel cannot deliver queued input from an old connection in a mixed-version room', () => {
  const seen: ArrayBuffer[] = [];
  const open = vm.runInNewContext(
    `
   const peer={pc:{}}; const _peers={guest:peer};
   const _reconnectProofStatus=()=>false, _processInputPacket=(_sid,_peer,data)=>seen.push(data);
   ${engineFunction('setupRollbackInputDataChannel')}
   const channel={readyState:'connecting'}; peer.rbDc=channel;
   setupRollbackInputDataChannel('guest',channel);
   ({channel,peer})
 `,
    { ArrayBuffer, seen },
  );
  const data = encodeInput(frame, pad).buffer;
  open.channel.onmessage({ data });
  assert.deepEqual(seen, [data]);
  open.peer.pc = {};
  open.channel.onmessage({ data });
  assert.deepEqual(seen, [data]);
});

test('a reopened reliable channel gets one bounded packet of its retained input history', () => {
  const packets: ArrayBuffer[] = [];
  const inputs = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i, { ...pad, buttons: 100 + i }]));
  delete inputs[12];
  const ch = { _knPc: {}, send: (data: ArrayBuffer) => packets.push(data) };
  const context = vm.createContext({
    KNState: { matchId: 'battle' },
    _syncQueueEpoch: 2,
    _resyncCount: 3,
    KNShared: { encodeInput },
    window: { KNCore: { framesToSendAgain } },
    _localInputs: inputs,
    _frameNum: 20,
    _rbTransport: 'reliable',
    _useCRollback: true,
    _phase: 'running',
    PHASE_RUNNING: 'running',
    peer: { slot: 1, dc: ch, pc: ch._knPc },
    ch,
    _syncLog() {},
  });
  const send = vm.runInContext(
    `${between('  const RB_INPUT_HISTORY_MAX =', ';')};\n${engineFunction('_buildInputHistoryTail')}\n${between('  let _reconnectHistory =', '  const _sendReconnectInputHistory =')}\n${engineFunction('_sendReconnectInputHistory')}\nlet timeline = _reconnectInputTimeline(); () => _sendReconnectInputHistory(peer, ch, timeline)`,
    context,
  );
  vm.runInContext('for (_frameNum = 0; _frameNum < 20; _frameNum++) _recordReconnectInput()', context);
  send();
  assert.equal(packets.length, 1);
  const decoded = decodeInput(packets[0]!);
  assert.equal(decoded.frame, 19);
  assert.equal(decoded.buttons, inputs[19]!.buttons);
  assert.equal(decoded.ackFrame, -1);
  assert.ok(packets[0]!.byteLength <= 248);
  assert.ok('redundant' in decoded);
  assert.deepEqual(
    decoded.redundant,
    Array.from({ length: 14 }, (_, i) => i + 5)
      .filter((f) => f !== 12)
      .map((f) => ({ frame: f, ...inputs[f] })),
  );

  vm.runInContext('_frameNum = 0; _resyncCount++', context);
  send();
  assert.equal(packets.length, 1);
  vm.runInContext('_recordReconnectInput()', context);
  send();
  assert.equal(packets.length, 1);
  vm.runInContext('timeline = _reconnectInputTimeline()', context);
  send();
  assert.equal(decodeInput(packets[1]!).frame, 0);
  assert.equal(packets[1]!.byteLength, 24);
  for (const change of [
    "_rbTransport = 'dual'",
    "_rbTransport = 'unreliable'",
    "_rbTransport = 'reliable'; _useCRollback = false",
    "_useCRollback = true; _phase = 'menu'",
    "_phase = 'running'; _frameNum = 100",
  ]) {
    vm.runInContext(change, context);
    send();
    assert.equal(packets.length, 2);
  }
  vm.runInContext('_frameNum = 0; _syncQueueEpoch++', context);
  send();
  assert.equal(packets.length, 2);
  vm.runInContext("_recordReconnectInput(); KNState.matchId = 'other'", context);
  send();
  assert.equal(packets.length, 2);
  vm.runInContext(
    "_recordReconnectInput(); timeline = _reconnectInputTimeline(); ch.send = () => { throw Error('closed'); }",
    context,
  );
  assert.doesNotThrow(send);
});

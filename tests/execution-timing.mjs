// Injected by the local Rollback benchmarks. Chrome emits a renderer
// thread timestamp on User Timing instant marks, independent of elapsed time.
export function createExecutionTiming(role, captureTiming = false) {
  let armed = false;
  let stopped = false;
  const captures = { setup: { attempts: 0, bytes: 0 }, battle: { attempts: 0, bytes: 0 } };
  let deadline = null;
  let previous = null;
  let starts = 0;
  let replays = 0;
  let forward = 0;
  let missed = 0;
  const gaps = [];
  const mark = (part) => {
    const name = 'kn-execution-' + role + '-' + part;
    performance.mark(name);
    performance.clearMarks(name);
  };
  return {
    arm() {
      armed = true;
    },
    enter(scheduledDeadline) {
      if (!armed) return;
      starts++;
      deadline = scheduledDeadline;
      mark('start');
    },
    finish(tag) {
      if (!armed || deadline === null) return;
      if (tag === 'replay-burst') {
        replays++;
        mark('replay');
      } else if (tag === 'advance') {
        const at = performance.now();
        if (previous !== null && gaps.length < 8192) gaps.push(at - previous);
        previous = at;
        forward++;
        if (at > deadline) missed++;
      }
      deadline = null;
    },
    capture(frame, read) {
      if (stopped || !captureTiming) return read(frame);
      const phase = armed ? 'battle' : 'setup';
      mark(phase + '-capture');
      try {
        const snapshot = read(frame);
        if (snapshot) {
          captures[phase].bytes +=
            snapshot.bytes.byteLength + snapshot.hidden.byteLength + snapshot.hle.byteLength + snapshot.fifo.byteLength;
        }
        return snapshot;
      } finally {
        mark(phase + '-captured');
        captures[phase].attempts++;
      }
    },
    stop() {
      stopped = true;
      armed = false;
      gaps.sort((a, b) => a - b);
      return {
        starts,
        replays,
        forward,
        missed,
        captures: captureTiming ? captures : null,
        forwardGapP99Ms: gaps.length && gaps.length === forward - 1 ? gaps[Math.ceil(0.99 * gaps.length) - 1] : null,
      };
    },
  };
}

function captureCost(events, expected, role, phase) {
  const prefix = 'kn-execution-' + role + '-' + phase;
  let start;
  let attempts = 0;
  let cpuUs = 0;
  let elapsedUs = 0;
  for (const event of events) {
    if (event.name === prefix + '-capture') {
      if (start) return null;
      start = event;
    } else if (event.name === prefix + '-captured') {
      if (!start || event.pid !== start.pid || event.tid !== start.tid || event.tts < start.tts) return null;
      cpuUs += event.tts - start.tts;
      elapsedUs += event.ts - start.ts;
      attempts++;
      start = undefined;
    }
  }
  if (start || attempts !== expected.attempts) return null;
  return { attempts, snapshotBytes: expected.bytes, threadCpuMs: cpuUs / 1000, elapsedMs: elapsedUs / 1000 };
}

export function summarizeExecutionTrace(events, role, window) {
  if (!window || !window.starts || !Number.isFinite(window.forwardGapP99Ms)) return null;
  let start;
  let cpuUs = 0;
  let elapsedUs = 0;
  let starts = 0;
  let replays = 0;
  const peerEvents = events.filter((e) => e.name.startsWith('kn-execution-' + role + '-')).sort((a, b) => a.ts - b.ts);
  const owner = peerEvents[0];
  for (const event of peerEvents) {
    if (
      !Number.isFinite(event.tts) ||
      !Number.isFinite(event.ts) ||
      !Number.isInteger(event.pid) ||
      !Number.isInteger(event.tid) ||
      event.pid !== owner.pid ||
      event.tid !== owner.tid
    )
      return null;
    if (event.name.endsWith('-start')) {
      starts++;
      start = event;
    } else if (event.name.endsWith('-replay')) {
      if (!start || event.tts < start.tts) return null;
      cpuUs += event.tts - start.tts;
      elapsedUs += event.ts - start.ts;
      replays++;
      start = undefined;
    }
  }
  if (starts !== window.starts || replays !== window.replays) return null;
  const summary = {
    normalFrames: window.forward,
    forwardGapP99Ms: window.forwardGapP99Ms,
    // Each normal completion owns the scheduler's current 60 Hz slot.
    missedFrameDeadlines: window.missed,
    replayTicks: replays,
    replayThreadCpuMs: cpuUs / 1000,
    replayElapsedMs: elapsedUs / 1000,
  };
  if (window.captures) {
    const setup = captureCost(peerEvents, window.captures.setup, role, 'setup');
    const battle = captureCost(peerEvents, window.captures.battle, role, 'battle');
    if (!setup || !battle) return null;
    summary.checkpointCapture = { setup, battle };
  }
  return summary;
}

export async function startExecutionTrace(browser, roles = ['host', 'guest']) {
  const client = await browser.newBrowserCDPSession();
  const events = [];
  const meshThreads = new Map();
  let sharedMeshThread = false;
  let overflow = false;
  client.on('Tracing.dataCollected', ({ value }) => {
    for (const { name, ph, ts, tts, pid, tid } of value) {
      const role = /^kn-execution-(host|guest|p[1-4])-(start|replay|(setup|battle)-captured?)$/.exec(name)?.[1];
      if (ph !== 'I' || !roles.includes(role)) continue;
      if (roles.length > 2) {
        const thread = `${pid}:${tid}`;
        if (meshThreads.has(thread) && meshThreads.get(thread) !== role) sharedMeshThread = true;
        meshThreads.set(thread, role);
      }
      if (events.length < 16384 * roles.length) events.push({ name, ts, tts, pid, tid });
      else overflow = true;
    }
  });
  await client.send('Tracing.start', { categories: 'blink.user_timing', transferMode: 'ReportEvents' });
  return async (...windows) => {
    const done = new Promise((resolve) => client.once('Tracing.tracingComplete', resolve));
    await client.send('Tracing.end');
    const { dataLossOccurred } = await done;
    await client.detach();
    return Object.fromEntries(
      roles.map((role, index) => [
        role,
        dataLossOccurred || overflow || sharedMeshThread ? null : summarizeExecutionTrace(events, role, windows[index]),
      ]),
    );
  };
}

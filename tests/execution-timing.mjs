// Injected only by the local two-player benchmark. Chrome emits a renderer
// thread timestamp on User Timing instant marks, independent of elapsed time.
export function createExecutionTiming(role) {
  let armed = false;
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
    stop() {
      armed = false;
      gaps.sort((a, b) => a - b);
      return {
        starts,
        replays,
        forward,
        missed,
        forwardGapP99Ms: gaps.length && gaps.length === forward - 1 ? gaps[Math.ceil(0.99 * gaps.length) - 1] : null,
      };
    },
  };
}

export function summarizeExecutionTrace(events, role, window) {
  if (!window || !window.starts || !Number.isFinite(window.forwardGapP99Ms)) return null;
  let start;
  let cpuUs = 0;
  let elapsedUs = 0;
  let starts = 0;
  let replays = 0;
  for (const event of events
    .filter((e) => e.name.startsWith('kn-execution-' + role + '-'))
    .sort((a, b) => a.ts - b.ts)) {
    if (!Number.isFinite(event.tts) || !Number.isFinite(event.ts)) return null;
    if (event.name.endsWith('-start')) {
      starts++;
      start = event;
    } else if (event.name.endsWith('-replay')) {
      if (!start || event.pid !== start.pid || event.tid !== start.tid || event.tts < start.tts) return null;
      cpuUs += event.tts - start.tts;
      elapsedUs += event.ts - start.ts;
      replays++;
      start = undefined;
    }
  }
  if (starts !== window.starts || replays !== window.replays) return null;
  return {
    normalFrames: window.forward,
    forwardGapP99Ms: window.forwardGapP99Ms,
    // Each normal completion owns the scheduler's current 60 Hz slot.
    missedFrameDeadlines: window.missed,
    replayTicks: replays,
    replayThreadCpuMs: cpuUs / 1000,
    replayElapsedMs: elapsedUs / 1000,
  };
}

export async function startExecutionTrace(browser) {
  const client = await browser.newBrowserCDPSession();
  const events = [];
  let overflow = false;
  client.on('Tracing.dataCollected', ({ value }) => {
    for (const { name, ph, ts, tts, pid, tid } of value) {
      if (ph !== 'I' || !/^kn-execution-(host|guest)-(start|replay)$/.test(name)) continue;
      if (events.length < 32768) events.push({ name, ts, tts, pid, tid });
      else overflow = true;
    }
  });
  await client.send('Tracing.start', { categories: 'blink.user_timing', transferMode: 'ReportEvents' });
  return async (hostWindow, guestWindow) => {
    const done = new Promise((resolve) => client.once('Tracing.tracingComplete', resolve));
    await client.send('Tracing.end');
    const { dataLossOccurred } = await done;
    await client.detach();
    if (dataLossOccurred || overflow) return { host: null, guest: null };
    return {
      host: summarizeExecutionTrace(events, 'host', hostWindow),
      guest: summarizeExecutionTrace(events, 'guest', guestWindow),
    };
  };
}

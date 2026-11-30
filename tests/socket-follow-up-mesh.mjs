import { verifyResyncSidecars } from './resync-sidecar-evidence.mjs';

const APPLIED = /\tf=(\d+)\tsync #(\d+) applied \(frame (\d+) ->/;
const SEND = /socket sync sent to slot=1: .* frame=(\d+)$/;

export async function exerciseSocketFollowUp([host, guest, author], lastSeq, waitForLine) {
  const result = { hostAt: await lastSeq(host), guestAt: await lastSeq(guest) };
  try {
    await Promise.all(
      [host, guest, author].map((page) =>
        page.evaluate(() => {
          window.__mesh.against = 'neutral';
        }),
      ),
    );
    await author.waitForTimeout(600);
    await host.evaluate(() => {
      window.__knSyncAnswerDrops.push('chunks');
      window.__knHoldSocketRequests = 1;
      window.__knManualSocketRelease = true;
    });
    await guest.evaluate(() => window.dispatchEvent(new Event('online')));
    await host.waitForFunction(() => window.__knSocketRequestsHeld.length === 1, null, { timeout: 9000, polling: 20 });
    const { requestId, requesterSid, slot } = await host.evaluate(() => {
      const request = window.__knSocketRequestsHeld[0];
      return { ...request, slot: window.NetplayRollback._getPeers()[request.requesterSid]?.slot };
    });
    result.requestId = requestId;
    result.requesterSid = requesterSid;
    if (slot !== 1 || !Number.isInteger(requestId) || requestId <= 0)
      throw new Error('missing numbered request from P2');
    await host.evaluate(() => window.__knDirectionalInputGate.arm(2));
    await author.evaluate(() => {
      window.__mesh.against = 'right';
    });
    await author.waitForFunction(() => window.__mesh.rightFrom != null, null, { timeout: 1200, polling: 10 });
    result.tag = await author.evaluate(() => window.__mesh.rightFrom);
    await host.evaluate((tag) => window.__knDirectionalInputGate.pin(tag, Infinity), result.tag);
    await host.waitForFunction(
      (tag) => {
        const { currentFrame, delay } = window.NetplayRollback.getHudCounters();
        return currentFrame > tag + delay && window.__knDirectionalInputGate.stats().queuedFrames.includes(tag);
      },
      result.tag,
      { timeout: 1200, polling: 10 },
    );
    result.socketSendsBefore = await host.evaluate(() => {
      window.__knReleaseSocketRequests();
      return window.__knSocketRequestsHeld[0].socketSendsBefore;
    });
    const first = await guest.waitForFunction(
      ({ after, id }) => {
        const lines = window.NetplayRollback.exportSyncLog().split('\n');
        const ready = lines.findIndex(
          (line) =>
            Number(line.split('\t')[0]) > after &&
            line.includes(`source=socket, answerFor=${id} newest=${id} endsRequest=true`),
        );
        if (ready < 0) return false;
        for (const line of lines.slice(ready + 1)) {
          if (line.includes('resync ready (')) return false;
          if (/\tsync #\d+ applied/.test(line)) return line;
        }
        return false;
      },
      { after: result.guestAt, id: requestId },
      { timeout: 3000, polling: 20 },
    );
    result.firstApply = await first.jsonValue();
    await first.dispose();
    result.gate = await host.evaluate((tag) => {
      const failedBefore = window.NetplayRollback.getHudCounters().failedRollbacks;
      window.__knDirectionalInputGate.release(tag);
      return { ...window.__knDirectionalInputGate.stats(), failedBefore };
    }, result.tag);
    await waitForLine(guest, result.guestAt, /socket sync-state received: .*reason=socket-follow-up/, 5500);
    result.failedAfter = await host.evaluate(() => window.NetplayRollback.getHudCounters().failedRollbacks);
  } catch (error) {
    result.error = String(error);
    await host.evaluate(() => {
      window.__knReleaseSocketRequests();
      const gate = window.__knDirectionalInputGate;
      const state = gate.stats();
      if (state && state.releasedAt === null) gate.release(state.from);
    });
  } finally {
    await host.evaluate(() => {
      window.__knHoldSocketRequests = 0;
      window.__knManualSocketRelease = false;
      window.__knSyncAnswerDrops.length = 0;
    });
  }
  return result;
}

export function reportSocketFollowUp(fault, host, guest, seqOf) {
  const hostLines = host.sync.split('\n').filter((line) => seqOf(line) > fault.hostAt);
  const guestLines = guest.sync.split('\n').filter((line) => seqOf(line) > fault.guestAt);
  const socketAsk = guestLines.findIndex((line) => /sent socket sync-request-full to host/.test(line));
  const received = hostLines.findIndex((line) => {
    const target = /received socket sync-request-full from (\S+)/.exec(line);
    return target && target[1] === fault.requesterSid;
  });
  const firstSend = hostLines.findIndex((line, i) => received >= 0 && i > received && SEND.test(line));
  const firstFrame = Number(SEND.exec(hostLines[firstSend] ?? '')?.[1]);
  const changed = hostLines.findIndex((line, i) => {
    const match = /SYNC-FOLLOW-UP-NEEDED target=(\S+) frame=(\d+) delay=(\d+): slot 2 f=(\d+) differed/.exec(line);
    return (
      i > firstSend &&
      !!match &&
      match[1] === fault.requesterSid &&
      Number(match[2]) === firstFrame &&
      Number(match[4]) === fault.tag &&
      fault.tag <= firstFrame - 1 - Number(match[3])
    );
  });
  const dispatch = hostLines.findIndex(
    (line, i) => changed >= 0 && i > changed && /coord sync dispatch: .*over the socket/.test(line),
  );
  const finalSend = hostLines.findIndex((line, i) => dispatch >= 0 && i > dispatch && SEND.test(line));
  const finalFrame = Number(SEND.exec(hostLines[finalSend] ?? '')?.[1]);
  const delivery = socketAsk < 0 ? [] : guestLines.slice(socketAsk);
  const socketSends = (host.resyncExtras?.socketSends ?? [])
    .slice(fault.socketSendsBefore ?? Infinity)
    .filter((sent) => sent.targetSid === fault.requesterSid);
  const verified = verifyResyncSidecars(
    host.resyncExtras?.reads ?? [],
    guest.resyncExtras?.applies ?? [],
    delivery,
    'socket',
    2,
    { requestId: fault.requestId, socketSends },
  );
  const [initial, followUp] = verified.verified;
  const firstApply = APPLIED.exec(fault.firstApply ?? '');
  const secondApply = delivery.findIndex((line) => {
    const match = APPLIED.exec(line);
    return !!match && Number(match[2]) === followUp?.resync && Number(match[3]) === finalFrame;
  });
  const recoveredAt = secondApply < 0 ? null : Number(APPLIED.exec(delivery[secondApply])[1]);
  const reasked = secondApply >= 0 && delivery.slice(0, secondApply).some((line) => /RESYNC-REASK /.test(line));
  const replayed =
    changed >= 0 &&
    dispatch > changed &&
    hostLines.slice(changed + 1, dispatch).some((line) => /C-REPLAY start: depth=[1-9]/.test(line));
  return {
    ...fault,
    gate: fault.gate && {
      releasedAt: fault.gate.releasedAt,
      held: fault.gate.held,
      tagHeld: fault.gate.frames.includes(fault.tag),
    },
    sends: [hostLines[firstSend] ?? null, hostLines[finalSend] ?? null],
    changed: hostLines[changed] ?? null,
    dispatch: hostLines[dispatch] ?? null,
    verified,
    firstFrame,
    recoveredAt,
    reasked,
    replayed,
    passed:
      !fault.error &&
      !!host.resyncExtras?.stillWrapped &&
      !!guest.resyncExtras?.stillWrapped &&
      firstSend >= 0 &&
      finalSend > firstSend &&
      changed > firstSend &&
      recoveredAt !== null &&
      !reasked &&
      replayed &&
      Number.isInteger(fault.gate?.failedBefore) &&
      fault.gate.failedBefore === fault.failedAfter &&
      fault.gate?.frames.includes(fault.tag) &&
      Number.isInteger(fault.requestId) &&
      fault.requestId > 0 &&
      verified.passed &&
      verified.verified.length === 2 &&
      initial.frame === firstFrame &&
      followUp.frame === finalFrame &&
      initial.resync < followUp.resync &&
      Number(firstApply?.[2]) === initial.resync &&
      Number(firstApply[3]) === firstFrame,
  };
}

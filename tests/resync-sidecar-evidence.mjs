export function sameResyncSidecars(read, apply) {
  return read.fp === apply.fp && samePayload(read, apply);
}

function samePayload(read, apply) {
  return (
    read.hle === apply.hle &&
    read.hleBytes === apply.hleBytes &&
    JSON.stringify(read.words) === JSON.stringify(apply.words)
  );
}

function complete(state) {
  return (
    Number.isInteger(state.fp) &&
    Array.isArray(state.words) &&
    state.words.length === 18 &&
    state.words.every(Number.isInteger) &&
    typeof state.hle === 'string' &&
    state.hle.length > 0 &&
    Number.isInteger(state.hleBytes) &&
    state.hleBytes > 0
  );
}

export function verifyResyncSidecars(reads, applies, lines, source, minimum, { requestId, socketSends } = {}) {
  const verified = [];
  const failures = [];
  const seen = new Set();
  let pending = [];
  for (const line of lines) {
    const ready = /resync ready \([^\n]*\bsource=([^,]+),[^\n]*\banswerFor=(\d+)/.exec(line);
    if (ready) pending.push({ source: ready[1], answerFor: Number(ready[2]) });
    const dropped = /SYNC-LATE-ANSWER-DROPPED .*\banswerFor=(\d+)/.exec(line);
    if (dropped) {
      const matches = pending.filter((stage) => stage.answerFor === Number(dropped[1]));
      if (matches.length === 1) pending = pending.filter((stage) => stage !== matches[0]);
    }
    const applied = /sync #(\d+) applied \(frame (\d+) ->/.exec(line);
    if (!applied) continue;

    const resync = Number(applied[1]);
    const frame = Number(applied[2]);
    const sources = pending.map((stage) => stage.source);
    const answerFor = pending[0]?.answerFor;
    pending = [];
    const sent = socketSends?.[verified.length + failures.length];
    const host = reads.filter((read) => read.frame === frame && (!sent || samePayload(read, sent)));
    const guest = applies.filter((apply) => apply.resync === resync && apply.frame === frame);
    let reason;
    if (seen.has(resync)) reason = 'repeated apply';
    else if (sources.length !== 1 || sources[0] !== source) reason = 'unproven transport';
    else if (requestId !== undefined && answerFor !== requestId) reason = 'different request';
    else if (socketSends && (!sent || sent.frame !== frame || sent.answerFor !== answerFor)) reason = 'unpaired send';
    else if (!host.length || guest.length !== 1) reason = 'unpaired apply';
    else if (!host.every(complete) || !complete(guest[0])) reason = 'incomplete sidecars';
    else if (!host.every((read) => sameResyncSidecars(host[0], read))) reason = 'conflicting host reads';
    else if (!sameResyncSidecars(host[0], guest[0])) reason = 'sidecar mismatch';

    seen.add(resync);
    if (reason) failures.push({ resync, frame, reason, sources });
    else verified.push({ resync, frame, answerFor });
  }
  if (socketSends && verified.length + failures.length < socketSends.length) {
    failures.push({ reason: 'send was not applied' });
  }
  return { source, minimum, verified, failures, passed: verified.length >= minimum && failures.length === 0 };
}

// Bind the answer to the socket send's frame, not an earlier queued DC watch.
export function socketFollowUpEvidence(lines, receiveSeq) {
  const received = lines.findIndex(
    (line) =>
      /received socket sync-request-full/.test(line) &&
      (receiveSeq === undefined || Number(line.split('\t')[0]) === receiveSeq),
  );
  if (received < 0) return { received: -1, watch: -1, reached: false };
  const nextRequest = lines.findIndex((line, i) => i > received && /received socket sync-request-full/.test(line));
  const requestEnd = nextRequest < 0 ? lines.length : nextRequest;
  const sent = lines.findIndex(
    (line, i) => i > received && i < requestEnd && /socket sync sent to slot=.*frame=\d+/.test(line),
  );
  if (sent < 0) return { received, watch: -1, reached: false };
  const frame = Number(/socket sync sent to slot=.*frame=(\d+)/.exec(lines[sent])[1]);
  const watches = lines
    .map((line, i) => ({ i, match: /SYNC-FOLLOW-UP-WATCH target=(\S+) frame=(\d+)/.exec(line) }))
    .filter(({ i, match }) => i > received && i < sent && match && Number(match[2]) === frame);
  if (watches.length === 0) {
    // Historical affected builds do not emit a watch, but still log the read and replay.
    const reads = lines
      .map((line, i) => ({ i, line }))
      .filter(
        ({ i, line }) =>
          i > received &&
          i < sent &&
          /host kn_sync_read:/.test(line) &&
          Number((line.split('\t')[2] || '').replace('f=', '')) === frame,
      );
    const reached =
      reads.length === 1 &&
      lines
        .slice(reads[0].i + 1, requestEnd)
        .some(
          (line) =>
            /C-REPLAY start: depth=[1-9]/.test(line) && Number((line.split('\t')[2] || '').replace('f=', '')) <= frame,
        );
    return { received, watch: -1, reached };
  }
  if (watches.length !== 1) return { received, watch: -1, reached: false };
  const { i: watch, match } = watches[0];
  const nextWatch = lines.findIndex((line, i) => i > watch && /SYNC-FOLLOW-UP-WATCH /.test(line));
  const end = nextWatch < 0 ? requestEnd : Math.min(nextWatch, requestEnd);
  const eventAt = (kind) =>
    lines.findIndex((line, i) => {
      if (i <= watch || i >= end) return false;
      const m = new RegExp(`SYNC-FOLLOW-UP-${kind} target=(\\S+) frame=(\\d+)`).exec(line);
      return m && m[1] === match[1] && Number(m[2]) === frame;
    });
  const needed = eventAt('NEEDED');
  const skipped = eventAt('SKIPPED');
  const read = lines.findIndex((line, i) => i > watch && i < sent && /host kn_sync_read:/.test(line));
  const rewritten =
    read >= 0 &&
    lines
      .slice(read + 1, end)
      .some(
        (line) =>
          /C-REPLAY start: depth=[1-9]/.test(line) && Number((line.split('\t')[2] || '').replace('f=', '')) <= frame,
      );
  return { received, watch, needed, skipped, reached: needed >= 0 || rewritten };
}

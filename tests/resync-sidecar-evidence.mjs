export function sameResyncSidecars(read, apply) {
  return (
    read.fp === apply.fp &&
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

export function verifyResyncSidecars(reads, applies, lines, source, minimum) {
  const verified = [];
  const failures = [];
  const seen = new Set();
  let pending = [];
  for (const line of lines) {
    const ready = /resync ready \([^\n]*\bsource=([^,]+),/.exec(line);
    if (ready) pending.push(ready[1]);
    const applied = /sync #(\d+) applied \(frame (\d+) ->/.exec(line);
    if (!applied) continue;

    const resync = Number(applied[1]);
    const frame = Number(applied[2]);
    const sources = pending;
    pending = [];
    const host = reads.filter((read) => read.frame === frame);
    const guest = applies.filter((apply) => apply.resync === resync && apply.frame === frame);
    let reason;
    if (seen.has(resync)) reason = 'repeated apply';
    else if (sources.length !== 1 || sources[0] !== source) reason = 'unproven transport';
    else if (!host.length || guest.length !== 1) reason = 'unpaired apply';
    else if (!host.every(complete) || !complete(guest[0])) reason = 'incomplete sidecars';
    else if (!host.every((read) => sameResyncSidecars(host[0], read))) reason = 'conflicting host reads';
    else if (!sameResyncSidecars(host[0], guest[0])) reason = 'sidecar mismatch';

    seen.add(resync);
    if (reason) failures.push({ resync, frame, reason, sources });
    else verified.push({ resync, frame });
  }
  return { source, minimum, verified, failures, passed: verified.length >= minimum && failures.length === 0 };
}

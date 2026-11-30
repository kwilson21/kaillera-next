// Read after the guest applied the reconnect state while both peers' tick rings
// still cover channel-open. Only aggregate timing and counts leave the page.
export function readReconnectInputTiming() {
  const rows = window.NetplayRollback.exportSyncLog()
    .split('\n')
    .map((line) => line.split('\t'));
  const resetIndex = rows.findLastIndex((row) => /^PEER-RESET slot=\d+ reason=reconnect\b/.test(row[3] ?? ''));
  if (resetIndex < 0) return null;
  const reset = rows[resetIndex];
  const slot = Number(/slot=(\d+)/.exec(reset[3])[1]);
  const first = rows.slice(resetIndex + 1).find((row) => row[3]?.startsWith(`INPUT-FIRST slot=${slot} `));
  if (!first) return null;
  const openAt = Number(reset[1]);
  const inputAt = Number(first[1]);
  const history = window.__knTickProfile ?? [];
  if (!history.length || history[0].at > openAt || inputAt < openAt) return null;
  const normal = history.find((t) => t.at >= inputAt && t.path === 'normal');
  if (!normal) return null;
  const ticks = history.filter((t) => t.at >= openAt && t.at <= normal.at);
  return {
    version: 1,
    toFirstInputMs: inputAt - openAt,
    toFirstNormalMs: normal.at - openAt,
    stallTicks: ticks.filter((t) => t.path === 'stall').length,
    pacingTicks: ticks.filter((t) => t.path === 'pacing').length,
    bootstrapPackets: rows
      .slice(resetIndex + 1)
      .filter((row) => row[3]?.startsWith(`reconnect input sent slot=${slot} `)).length,
  };
}

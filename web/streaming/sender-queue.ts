export interface QueueSenderLike<TTrack> {
  replaceTrack(withTrack: TTrack | null): Promise<void>;
}

export interface SenderQueueOptions<TSender extends QueueSenderLike<TTrack>, TTrack> {
  readonly senders: Set<TSender>;
  readonly isStopped: () => boolean;
  readonly deadlineMs: number;
  readonly log: (message: string) => void;
}

export interface SenderQueueHandle<TTrack> {
  stopAndClear(): void;
  replace(nextTrack: TTrack | null): Promise<void>;
}

export function createSenderQueue<TSender extends QueueSenderLike<TTrack>, TTrack>(
  opts: SenderQueueOptions<TSender, TTrack>,
): SenderQueueHandle<TTrack> {
  const { senders, isStopped, deadlineMs, log } = opts;
  let seq = 0;
  let inFlight = false;
  let latestTrack: TTrack | null = null;
  let chain: Promise<void> = Promise.resolve();
  const cancelWaiters = new Set<() => void>();

  const replaceWithDeadline = (sender: TSender, track: TTrack | null, callSeq: number): Promise<void> => {
    if ((isStopped() || !senders.has(sender)) && track !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timedOut = false;
      const finish = (): void => {
        cancelWaiters.delete(onTimeout);
        clearTimeout(timer);
        resolve();
      };
      const onTimeout = (): void => {
        if (timedOut) return;
        timedOut = true;
        log(`sender.replaceTrack timed out after ${deadlineMs}ms`);
        finish();
      };
      const timer = setTimeout(onTimeout, deadlineMs);
      cancelWaiters.add(onTimeout);
      void sender.replaceTrack(track).then(
        () => {
          const wasTimedOut = timedOut;
          finish();
          const detached = isStopped() || !senders.has(sender);
          const target = detached ? null : latestTrack;
          if (track !== target && (wasTimedOut || detached || callSeq !== seq)) {
            void replaceWithDeadline(sender, target, seq);
          }
        },
        (err) => {
          log(`sender.replaceTrack failed: ${err instanceof Error ? err.message : String(err)}`);
          finish();
        },
      );
    });
  };

  const clearSenders = (list: readonly TSender[]): Promise<void> =>
    Promise.all(list.map((s) => replaceWithDeadline(s, null, seq))).then(() => undefined);

  return {
    stopAndClear(): void {
      seq += 1;
      latestTrack = null;
      const snapshot = [...senders];
      senders.clear();
      for (const cancel of Array.from(cancelWaiters)) cancel();
      if (snapshot.length === 0) return;
      if (!inFlight) void clearSenders(snapshot);
      else chain = chain.then(() => clearSenders(snapshot));
    },

    async replace(nextTrack: TTrack | null): Promise<void> {
      const current = ++seq;
      latestTrack = nextTrack;
      const run = chain.then(async () => {
        if (isStopped() || current !== seq) return;
        inFlight = true;
        try {
          await Promise.all(Array.from(senders, (s) => replaceWithDeadline(s, nextTrack, current)));
        } finally {
          inFlight = false;
        }
      });
      chain = run.catch(() => {});
      await run;
    },
  };
}

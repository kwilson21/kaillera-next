type BootState = 'idle' | 'preparing' | 'loading';

const raceTimeout = (work: PromiseLike<void> | undefined, ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Emulator boot cancelled'));
      return;
    }
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => done(() => reject(new Error('Emulator boot cancelled')));
    const timer = setTimeout(() => done(() => reject(new Error('Timed out'))), ms);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(work).then(
      () => done(resolve),
      (err) => done(() => reject(err)),
    );
  });

/** Owns one match page's core selection and loader until construction or teardown (specs/emulator_boot.qnt). */
export const startEmulatorBoot = (metadataMs = 15_000, loaderMs = 30_000) => {
  let state: BootState = 'idle';
  let currentOwner: AbortController | null = null;

  const cancel = (): void => {
    const owner = currentOwner;
    state = 'idle';
    currentOwner = null;
    owner?.abort();
  };

  return {
    cancel,
    start: (
      prepare: () => PromiseLike<void> | undefined,
      load: (signal: AbortSignal) => Promise<void>,
      metadataFailed: (message: string) => void,
      failed: (message: string) => void,
    ): boolean => {
      if (state !== 'idle') return false;
      const owner = new AbortController();
      state = 'preparing';
      currentOwner = owner;

      void (async () => {
        try {
          await raceTimeout(prepare(), metadataMs, owner.signal);
        } catch (err) {
          if (currentOwner !== owner || owner.signal.aborted) return;
          try {
            metadataFailed(String(err));
          } catch {
            // Keep boot progressing so a throwing callback does not wedge state in 'preparing'.
          }
        }
        if (currentOwner !== owner || owner.signal.aborted) return;
        state = 'loading';
        try {
          await raceTimeout(load(owner.signal), loaderMs, owner.signal);
          if (currentOwner === owner) cancel();
        } catch (err) {
          if (currentOwner !== owner || owner.signal.aborted) return;
          cancel();
          try {
            failed(String(err));
          } catch {
            // Boot state is already released; avoid an unhandled rejection.
          }
        }
      })();

      return true;
    },
  };
};

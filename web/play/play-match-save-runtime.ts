import { Sha256HexSchema } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import type { PlayLaunchParams } from './launch-params.ts';
import type { LiveEmulatorHandle } from './live-emulator.ts';
import {
  IndexedDbMatchSaveBackend,
  MatchSaveStore,
  type MatchSaveMeta,
  type VerifiedMatchSave,
} from './match-save-v2.ts';
import type { PlayUiViewModel } from './play-ui.ts';
import type { LoadedRomRecord } from './rom-library.ts';
import type { PlaySessionController } from './session-controller.ts';

const CHECKPOINT_INTERVAL_FRAMES = 900;
const CoreManifestSchema = z.object({ coreBuildId: Sha256HexSchema });

export interface PlayMatchSaveRuntimeOptions {
  readonly launch: Pick<PlayLaunchParams, 'roomId' | 'romSha256' | 'coreBuildId'>;
  readonly soloRequested: boolean;
  readonly initialHostAllowed?: boolean | undefined;
  readonly fetchImpl: typeof fetch;
  readonly getLocalPid: () => string;
  readonly controller: Pick<PlaySessionController, 'getLocalSlot' | 'getLatestView'>;
  readonly getLiveEmulator: () => LiveEmulatorHandle | null;
  readonly flushAudio: () => void;
  readonly getViewModel: () => Pick<PlayUiViewModel, 'setStatusMessage' | 'setSavedMatchPrompt' | 'getState'> | null;
  readonly onRestoredSnapshot?: ((record: VerifiedMatchSave) => void) | undefined;
}

export interface PlayMatchSaveRuntimeHandle {
  readonly store: MatchSaveStore;
  peekOnMount(): Promise<void>;
  onRomLoaded(rom: LoadedRomRecord): void;
  syncRoomView(view: RoomView): void;
  onStats(frame: number): void;
  saveMatchCheckpoint(frame: number, snapshotBytes: Uint8Array): Promise<boolean>;
  onResumeSavedMatch(meta: MatchSaveMeta): Promise<void>;
  onDiscardSavedMatch(meta: MatchSaveMeta): void;
  flushOnPageHide(): void;
  clearSavedMatch(deleteFromStore?: boolean): void;
  getLastSnapshotFrame(): number | null;
  dispose(): void;
}

async function loadManifestCoreBuildId(fetchImpl: typeof fetch, fallback: string | null): Promise<string | null> {
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(3_000)
        : undefined;
    const init: RequestInit = signal ? { cache: 'no-store', signal } : { cache: 'no-store' };
    const res = await fetchImpl('/core/core-manifest.json', init);
    if (!res.ok) return fallback;
    const parsed = CoreManifestSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.coreBuildId : fallback;
  } catch {
    return fallback;
  }
}

export function mountPlayMatchSaveRuntime(opts: PlayMatchSaveRuntimeOptions): PlayMatchSaveRuntimeHandle {
  const { launch, controller, getViewModel } = opts;
  const store = new MatchSaveStore({ backend: new IndexedDbMatchSaveBackend() });
  let coreBuildId: string | null = launch.coreBuildId;
  let lastSnapshot: { frame: number; bytes: Uint8Array } | null = null;
  let lastCheckpointFrame = 0;
  let checkpointInFlight = false;
  let promptDismissed = false;
  let prevState: RoomView['state'] | null = null;
  let prevAttemptId = 0;
  let disposed = false;

  const coreBuildIdPromise = loadManifestCoreBuildId(opts.fetchImpl, launch.coreBuildId).then((id) => {
    coreBuildId = id;
    const shown = getViewModel()?.getState().savedMatchPrompt ?? null;
    if (!disposed && shown && id && shown.coreBuildId !== id) getViewModel()?.setSavedMatchPrompt(null);
    return id;
  });

  const getRomSha = (): string | null =>
    opts.getLiveEmulator()?.getRomSha256?.() ?? controller.getLatestView()?.romSha256 ?? launch.romSha256;

  const isHost = (view: RoomView | null = controller.getLatestView()): boolean => {
    if (opts.soloRequested) return true;
    if (!view) return Boolean(opts.initialHostAllowed);
    const slot = controller.getLocalSlot();
    return view.roomOwnerId === opts.getLocalPid() || (slot !== null && slot === view.matchHostSlot);
  };

  const saveMatchCheckpoint = async (frame: number, snapshotBytes: Uint8Array): Promise<boolean> => {
    lastSnapshot = { frame, bytes: snapshotBytes };
    const v = controller.getLatestView();
    const romSha256 = getRomSha();
    const buildId = coreBuildId ?? (await coreBuildIdPromise);
    if (!romSha256 || !buildId) return false;
    await store.save({
      roomId: launch.roomId,
      matchId: `${launch.roomId}-${v?.attemptId ?? 0}`,
      attemptId: v?.attemptId ?? 0,
      mode: v?.mode ?? 'rollback',
      delay: v?.delay ?? 2,
      frame,
      romSha256,
      coreBuildId: buildId,
      sessionSaveHash: v?.sessionSaveHash ?? null,
      snapshotBytes,
    });
    return true;
  };

  const clearSavedMatch = (deleteFromStore = true): void => {
    lastSnapshot = null;
    lastCheckpointFrame = 0;
    promptDismissed = false;
    if (deleteFromStore) void store.deleteRoom(launch.roomId).catch(() => undefined);
  };

  const checkRomMatchPrompt = (romSha: string | null): void => {
    void store
      .peekRoom(launch.roomId)
      .then((m) => {
        if (disposed || !m || promptDismissed) return;
        const view = controller.getLatestView();
        if (view?.state === 'playing' && view.attemptId > 0) return;
        const knownBuild = coreBuildId ?? launch.coreBuildId;
        if (knownBuild && m.coreBuildId !== knownBuild) return;
        if (romSha && m.romSha256 !== romSha) {
          if (getViewModel()?.getState().savedMatchPrompt) getViewModel()?.setSavedMatchPrompt(null);
          return;
        }
        getViewModel()?.setSavedMatchPrompt(m);
      })
      .catch(() => undefined);
  };

  return {
    store,
    async peekOnMount(): Promise<void> {
      if (!opts.soloRequested && (!opts.initialHostAllowed || !isHost())) return;
      const m = await store.peekRoom(launch.roomId).catch(() => null);
      if (disposed || !m || promptDismissed) return;
      if (launch.romSha256 && m.romSha256 !== launch.romSha256) return;
      const knownBuild = coreBuildId ?? launch.coreBuildId;
      if (knownBuild && m.coreBuildId !== knownBuild) return;
      getViewModel()?.setSavedMatchPrompt(m);
    },
    onRomLoaded(rom: LoadedRomRecord): void {
      if (disposed) return;
      lastCheckpointFrame = 0;
      if (opts.soloRequested || isHost()) checkRomMatchPrompt(rom.sha256);
    },
    syncRoomView(view: RoomView): void {
      if (disposed) return;
      if (!opts.soloRequested && !isHost(view)) {
        lastSnapshot = null;
        if (getViewModel()?.getState().savedMatchPrompt) getViewModel()?.setSavedMatchPrompt(null);
      }
      if (prevState === 'playing' && view.state === 'lobby') {
        clearSavedMatch();
      } else if (view.attemptId !== prevAttemptId) {
        lastCheckpointFrame = 0;
        if (view.state === 'playing') promptDismissed = false;
      }
      prevState = view.state;
      prevAttemptId = view.attemptId;
    },
    onStats(frame: number): void {
      if (disposed || checkpointInFlight || frame <= 0 || frame - lastCheckpointFrame < CHECKPOINT_INTERVAL_FRAMES) {
        return;
      }
      const view = controller.getLatestView();
      const isPlayingHost = view !== null && view.state === 'playing' && view.attemptId > 0 && isHost(view);
      if (!opts.soloRequested && !isPlayingHost) return;
      const emulator = opts.getLiveEmulator();
      if (!emulator?.exportCheckpointSnapshot) return;
      checkpointInFlight = true;
      lastCheckpointFrame = frame;
      const attemptAtStart = view?.attemptId ?? 0;
      void emulator
        .exportCheckpointSnapshot()
        .then((res) => {
          if (disposed || !res.snapshotBytes || res.snapshotBytes.byteLength === 0) return;
          const cur = controller.getLatestView();
          if (!opts.soloRequested && (cur?.state !== 'playing' || cur.attemptId !== attemptAtStart)) return;
          const cpFrame = res.frame >= 0 ? res.frame : frame;
          return saveMatchCheckpoint(cpFrame, res.snapshotBytes);
        })
        .catch(() => undefined)
        .finally(() => {
          checkpointInFlight = false;
        });
    },
    saveMatchCheckpoint,
    async onResumeSavedMatch(meta: MatchSaveMeta): Promise<void> {
      if (disposed || (!opts.soloRequested && !isHost()) || meta.roomId !== launch.roomId) return;
      try {
        const loadedRomSha = opts.getLiveEmulator()?.getRomSha256?.() ?? null;
        if (loadedRomSha && loadedRomSha !== meta.romSha256) {
          getViewModel()?.setStatusMessage('Loaded ROM does not match the saved match.');
          return;
        }
        const resolvedBuild = coreBuildId ?? (await coreBuildIdPromise);
        if (!resolvedBuild) {
          getViewModel()?.setStatusMessage('Unable to verify core build for saved match.');
          return;
        }
        if (meta.coreBuildId !== resolvedBuild) {
          getViewModel()?.setStatusMessage('Saved match was created with an incompatible core version.');
          return;
        }
        const record = await store.load({
          roomId: launch.roomId,
          romSha256: loadedRomSha ?? meta.romSha256,
          coreBuildId: resolvedBuild,
        });
        if (!record) {
          getViewModel()?.setStatusMessage('Saved match expired before restore.');
          return;
        }
        promptDismissed = true;
        opts.flushAudio();
        lastSnapshot = { frame: record.meta.frame, bytes: record.snapshotBytes };
        lastCheckpointFrame = record.meta.frame;
        opts.onRestoredSnapshot?.(record);
        const emulator = opts.getLiveEmulator();
        const restored = emulator
          ? await emulator.restoreMatchSnapshot?.(record.meta.frame, record.snapshotBytes, record.meta.romSha256)
          : undefined;
        if (restored === false) {
          getViewModel()?.setStatusMessage('Unable to restore saved match snapshot.');
          return;
        }
        getViewModel()?.setStatusMessage(`Restored saved match snapshot at frame ${record.meta.frame}.`);
      } catch {
        getViewModel()?.setStatusMessage('Unable to load saved match snapshot.');
      }
    },
    onDiscardSavedMatch(meta: MatchSaveMeta): void {
      promptDismissed = true;
      if (lastSnapshot && meta.roomId === launch.roomId) lastSnapshot = null;
      void store.deleteRoom(launch.roomId).catch(() => undefined);
    },
    flushOnPageHide(): void {
      if (!disposed && lastSnapshot && (opts.soloRequested || isHost())) {
        void saveMatchCheckpoint(lastSnapshot.frame, lastSnapshot.bytes).catch(() => undefined);
      }
    },
    clearSavedMatch,
    getLastSnapshotFrame: (): number | null => lastSnapshot?.frame ?? null,
    dispose(): void {
      disposed = true;
    },
  };
}

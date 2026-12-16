import { getHostRomGameName } from './host-rom-info.ts';
import { PLAY_IDS } from './play-ids.ts';
import {
  deleteCachedRom,
  listCachedRoms,
  loadCachedRom,
  saveRomToLibrary,
  touchCachedRom,
  type LoadedRomRecord,
  type StoredRomMeta,
} from './rom-library.ts';
import { bindRomLibraryDom } from './rom-library-binder.ts';
import { extractRomFromZipAsync, isZipArchive, ZipRomError } from './rom-zip.ts';

/** Wall-clock ROM read/hash/cache deadline matching v1's 15 s ROM-hash ceiling (`web/static/play.js`). */
export const DEFAULT_ROM_LOAD_TIMEOUT_MS = 15_000;

export interface RomLoaderOptions {
  readonly doc: Document;
  /** Called with a hashed, locally cached ROM chosen via file input, drag-and-drop or the saved-ROM list. */
  readonly onRom: (record: LoadedRomRecord) => void;
  readonly onStatus: (message: string) => void;
  /** Wall-clock deadline for reading, hashing, and caching a chosen ROM (default 15000 ms). */
  readonly romLoadTimeoutMs?: number;
  readonly onLoadTimeout?: () => void;
  /** Test seams defaulting to IndexedDB-backed helpers in `rom-library.ts`. */
  readonly saveRomToLibrary?: (name: string, bytes: Uint8Array) => Promise<LoadedRomRecord>;
  readonly loadCachedRom?: (sha256: string) => Promise<LoadedRomRecord | null>;
  readonly listCachedRoms?: () => Promise<readonly StoredRomMeta[]>;
  readonly deleteCachedRom?: ((sha256: string) => Promise<boolean>) | undefined;
  readonly touchCachedRom?: ((sha256: string) => Promise<void>) | undefined;
  readonly isHost?: boolean | (() => boolean) | undefined;
  readonly isSpectator?: boolean | (() => boolean) | undefined;
  readonly autoLoadHostMatch?: boolean | undefined;
  readonly onUserGesture?: (() => void) | undefined;
  readonly getHostHash?: (() => string | null) | undefined;
  readonly getHostGameName?: (() => string | null) | undefined;
}

export interface RomLoaderHandle {
  refreshLibrary(): Promise<void>;
  dispose(): void;
}

/**
 * Wires the ROM file input, drop zone and "Saved ROMs" picker to the IndexedDB ROM library.
 * ROM bytes never leave the device; this module only hands a `LoadedRomRecord` to `onRom`.
 */
export function bindRomLoader(opts: RomLoaderOptions): RomLoaderHandle {
  const { doc, onRom, onStatus } = opts;
  const romLoadTimeoutMs = opts.romLoadTimeoutMs ?? DEFAULT_ROM_LOAD_TIMEOUT_MS;
  const saveRom = opts.saveRomToLibrary ?? saveRomToLibrary;
  const loadRom = opts.loadCachedRom ?? loadCachedRom;
  const listRoms = opts.listCachedRoms ?? listCachedRoms;
  const deleteRom = opts.deleteCachedRom ?? deleteCachedRom;
  const touchRom = opts.touchCachedRom ?? touchCachedRom;

  const rawRomInput = doc.getElementById(PLAY_IDS.romFileInput);
  const romInput =
    typeof HTMLInputElement !== 'undefined' && rawRomInput instanceof HTMLInputElement ? rawRomInput : null;
  const dropZone = doc.getElementById(PLAY_IDS.romDrop);
  const rawCachedSelect = doc.getElementById(PLAY_IDS.cachedRomSelect);
  const cachedSelect =
    typeof HTMLSelectElement !== 'undefined' && rawCachedSelect instanceof HTMLSelectElement ? rawCachedSelect : null;
  const rawCachedLoadBtn = doc.getElementById(PLAY_IDS.cachedRomLoadBtn);
  const cachedLoadBtn =
    typeof HTMLButtonElement !== 'undefined' && rawCachedLoadBtn instanceof HTMLButtonElement ? rawCachedLoadBtn : null;

  let disposed = false; // a load that is still hashing/caching when the loader is disposed must not reach `onRom`
  let loadSeq = 0;
  let activeHash: string | null = null;
  let autoLoadedHostHash: string | null = null;
  let autoLoadingHash: string | null = null;
  let persistWarning: string | null = null;
  let activeTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearActiveTimer = (): void => {
    if (activeTimer !== null) {
      globalThis.clearTimeout(activeTimer);
      activeTimer = null;
    }
  };

  const readIsSpectator = (): boolean =>
    typeof opts.isSpectator === 'function' ? opts.isSpectator() : (opts.isSpectator ?? false);
  const notifyUserGesture = (): void => {
    if (!disposed && !readIsSpectator()) opts.onUserGesture?.();
  };

  const loadCachedByHash = (sha: string, touch: boolean, forceRefresh = false): Promise<void> =>
    runBoundedLoad(
      async (isActive) => {
        const rec = await loadRom(sha);
        if (!isActive() || !rec) return rec;
        if (touch) await touchRom(sha);
        return isActive() ? rec : null;
      },
      'Saved ROM not found in local storage.',
      'Could not load saved ROM from local storage.',
      forceRefresh,
    );

  const libraryBinder = bindRomLibraryDom({
    doc,
    onSelectRom: (sha) => {
      if (disposed) return;
      notifyUserGesture();
      void loadCachedByHash(sha, true, true);
    },
    onDeleteRom: (sha) => {
      if (disposed) return;
      void deleteRom(sha)
        .then((deleted) => (deleted ? refreshCachedRomSelect(true) : undefined))
        .catch(() => {});
    },
    onChooseAnother: () => {
      romInput?.click?.();
    },
  });

  let cachedMetas: readonly StoredRomMeta[] | null = null;
  let listEpoch = 0;
  let pendingList: Promise<readonly StoredRomMeta[]> | null = null;

  const readMetas = (forceReload: boolean): Promise<readonly StoredRomMeta[]> => {
    if (!forceReload && cachedMetas) return Promise.resolve(cachedMetas);
    if (!forceReload && pendingList) return pendingList;
    const epoch = (listEpoch += 1);
    const req = listRoms()
      .then((metas) => {
        if (epoch === listEpoch) {
          cachedMetas = metas;
          pendingList = null;
          return metas;
        }
        return !disposed && pendingList ? pendingList : (cachedMetas ?? []);
      })
      .catch((err) => {
        if (epoch === listEpoch) pendingList = null;
        throw err;
      });
    return (pendingList = req);
  };

  const refreshCachedRomSelect = async (forceReload = false): Promise<void> => {
    const metas = await readMetas(forceReload);
    if (disposed) return;
    const hostHash = opts.getHostHash?.() ?? null;
    const isHost = typeof opts.isHost === 'function' ? opts.isHost() : (opts.isHost ?? true);
    const isSpectator = readIsSpectator();
    const shouldAutoLoad =
      Boolean(opts.autoLoadHostMatch) &&
      !isHost &&
      !isSpectator &&
      hostHash !== null &&
      activeHash !== hostHash &&
      autoLoadedHostHash !== hostHash &&
      (!activeHash || activeHash === autoLoadedHostHash) &&
      metas.some((m) => m.sha256 === hostHash);
    if (shouldAutoLoad && hostHash) {
      autoLoadedHostHash = hostHash;
      autoLoadingHash = hostHash;
    }
    const displayActiveHash = autoLoadingHash ?? activeHash;
    libraryBinder.render(metas, {
      isHost,
      isSpectator,
      activeHash: displayActiveHash,
      hostHash,
      persistWarning,
    });
    libraryBinder.setMismatch({
      activeHash: displayActiveHash,
      hostHash,
      hostGameName: opts.getHostGameName?.() ?? getHostRomGameName(doc, hostHash),
    });
    if (shouldAutoLoad && hostHash) {
      void loadCachedByHash(hostHash, false, false).finally(() => {
        if (autoLoadingHash === hostHash) {
          autoLoadingHash = null;
          if (!disposed && activeHash !== hostHash) void refreshCachedRomSelect(false).catch(() => {});
        }
      });
    }
    if (!cachedSelect) return;
    cachedSelect.replaceChildren();
    if (metas.length === 0) {
      const opt = doc.createElement('option');
      opt.value = '';
      opt.textContent = 'No saved ROMs yet — drop a .z64 file';
      cachedSelect.appendChild(opt);
      if (cachedLoadBtn) cachedLoadBtn.disabled = true;
      return;
    }
    for (const meta of metas) {
      const opt = doc.createElement('option');
      opt.value = meta.sha256;
      opt.textContent = `${meta.name} (${(meta.sizeBytes / (1024 * 1024)).toFixed(1)} MiB)`;
      cachedSelect.appendChild(opt);
    }
    if (cachedLoadBtn) cachedLoadBtn.disabled = false;
  };

  const runBoundedLoad = async (
    work: (isActive: () => boolean) => Promise<LoadedRomRecord | null>,
    missingMessage: string,
    errorMessage: string,
    forceRefresh = false,
  ): Promise<void> => {
    if (disposed) return;
    const seq = ++loadSeq;
    clearActiveTimer();
    let timedOut = false;
    const isActive = (): boolean => seq === loadSeq && !disposed && !timedOut;
    activeTimer = globalThis.setTimeout(() => {
      if (seq !== loadSeq || disposed) return;
      timedOut = true;
      activeTimer = null;
      onStatus("Couldn't read the ROM in time — try dropping it again.");
      opts.onLoadTimeout?.();
    }, romLoadTimeoutMs);
    try {
      const record = await work(isActive);
      if (!isActive()) return;
      if (!record) {
        onStatus(missingMessage);
        return;
      }
      clearActiveTimer();
      activeHash = record.sha256;
      if (forceRefresh && record.cached !== undefined)
        persistWarning = record.cached ? null : (record.cacheWarning ?? null);
      if (record.cacheWarning) onStatus(record.cacheWarning);
      onRom(record);
      await refreshCachedRomSelect(forceRefresh).catch(() => {});
    } catch (err) {
      if (!isActive()) return;
      onStatus(err instanceof ZipRomError ? err.message : errorMessage);
    } finally {
      if (seq === loadSeq) clearActiveTimer();
    }
  };

  const onFileSelected = async (file: File | undefined): Promise<void> => {
    if (!file || disposed) return;
    await runBoundedLoad(
      async (isActive) => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!isActive()) return null;
        let romName = file.name;
        let romBytes: Uint8Array = bytes;
        if (isZipArchive(file.name, bytes)) {
          onStatus(`Extracting ROM from ${file.name}…`);
          const extracted = await extractRomFromZipAsync(bytes);
          if (!isActive()) return null;
          romName = extracted.name;
          romBytes = extracted.bytes;
        }
        onStatus(`Hashing & caching ${romName} locally…`);
        return await saveRom(romName, romBytes);
      },
      'Could not read ROM file — try dropping it again.',
      'Could not read ROM file — try dropping it again.',
      true,
    );
  };

  const onInputChange = (): void => {
    notifyUserGesture();
    void onFileSelected(romInput?.files?.[0]);
  };
  const onDragOver = (ev: Event): void => {
    ev.preventDefault();
    dropZone?.classList.add('v2-drop-active');
  };
  const onDragLeave = (): void => {
    dropZone?.classList.remove('v2-drop-active');
  };
  const onDrop = (ev: DragEvent): void => {
    ev.preventDefault();
    dropZone?.classList.remove('v2-drop-active');
    notifyUserGesture();
    const file = ev.dataTransfer?.files?.[0];
    void onFileSelected(file);
  };
  const onCachedLoad = (): void => {
    const sha = cachedSelect?.value ?? '';
    if (!sha || disposed) return;
    notifyUserGesture();
    void runBoundedLoad(
      () => loadRom(sha),
      'Saved ROM not found in local storage.',
      'Could not load saved ROM from local storage.',
    );
  };

  romInput?.addEventListener('change', onInputChange);
  dropZone?.addEventListener('dragover', onDragOver);
  dropZone?.addEventListener('dragleave', onDragLeave);
  dropZone?.addEventListener('drop', onDrop);
  cachedLoadBtn?.addEventListener('click', onCachedLoad);
  void refreshCachedRomSelect();

  return {
    refreshLibrary: () => refreshCachedRomSelect(false),
    dispose(): void {
      disposed = true;
      loadSeq += 1;
      listEpoch += 1;
      autoLoadingHash = null;
      pendingList = null;
      clearActiveTimer();
      libraryBinder.dispose();
      romInput?.removeEventListener('change', onInputChange);
      dropZone?.removeEventListener('dragover', onDragOver);
      dropZone?.removeEventListener('dragleave', onDragLeave);
      dropZone?.removeEventListener('drop', onDrop);
      cachedLoadBtn?.removeEventListener('click', onCachedLoad);
    },
  };
}

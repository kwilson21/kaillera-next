import { PLAY_IDS } from './play-ids.ts';
import {
  listCachedRoms,
  loadCachedRom,
  saveRomToLibrary,
  type LoadedRomRecord,
  type StoredRomMeta,
} from './rom-library.ts';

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
}

export interface RomLoaderHandle {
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

  const rawRomInput = doc.getElementById(PLAY_IDS.romFileInput);
  const romInput = rawRomInput instanceof HTMLInputElement ? rawRomInput : null;
  const dropZone = doc.getElementById(PLAY_IDS.romDrop);
  const rawCachedSelect = doc.getElementById(PLAY_IDS.cachedRomSelect);
  const cachedSelect = rawCachedSelect instanceof HTMLSelectElement ? rawCachedSelect : null;
  const rawCachedLoadBtn = doc.getElementById(PLAY_IDS.cachedRomLoadBtn);
  const cachedLoadBtn = rawCachedLoadBtn instanceof HTMLButtonElement ? rawCachedLoadBtn : null;

  let disposed = false; // a load that is still hashing/caching when the loader is disposed must not reach `onRom`
  let loadSeq = 0;
  let activeTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearActiveTimer = (): void => {
    if (activeTimer !== null) {
      globalThis.clearTimeout(activeTimer);
      activeTimer = null;
    }
  };

  const refreshCachedRomSelect = async (): Promise<void> => {
    if (!cachedSelect) return;
    const metas = await listRoms();
    if (disposed) return;
    cachedSelect.innerHTML = '';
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
      onRom(record);
    } catch {
      if (!isActive()) return;
      onStatus(errorMessage);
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
        onStatus(`Hashing & caching ${file.name} locally…`);
        const record = await saveRom(file.name, bytes);
        if (!isActive()) return null;
        await refreshCachedRomSelect();
        return record;
      },
      'Could not read ROM file — try dropping it again.',
      'Could not read ROM file — try dropping it again.',
    );
  };

  const onInputChange = (): void => {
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
    const file = ev.dataTransfer?.files?.[0];
    void onFileSelected(file);
  };
  const onCachedLoad = (): void => {
    const sha = cachedSelect?.value ?? '';
    if (!sha || disposed) return;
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
    dispose(): void {
      disposed = true;
      loadSeq += 1;
      clearActiveTimer();
      romInput?.removeEventListener('change', onInputChange);
      dropZone?.removeEventListener('dragover', onDragOver);
      dropZone?.removeEventListener('dragleave', onDragLeave);
      dropZone?.removeEventListener('drop', onDrop);
      cachedLoadBtn?.removeEventListener('click', onCachedLoad);
    },
  };
}

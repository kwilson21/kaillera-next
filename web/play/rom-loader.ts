import { PLAY_IDS } from './play-ids.ts';
import { listCachedRoms, loadCachedRom, saveRomToLibrary, type LoadedRomRecord } from './rom-library.ts';

export interface RomLoaderOptions {
  readonly doc: Document;
  /** Called with a hashed, locally cached ROM chosen via file input, drag-and-drop or the saved-ROM list. */
  readonly onRom: (record: LoadedRomRecord) => void;
  readonly onStatus: (message: string) => void;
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
  const rawRomInput = doc.getElementById(PLAY_IDS.romFileInput);
  const romInput = rawRomInput instanceof HTMLInputElement ? rawRomInput : null;
  const dropZone = doc.getElementById(PLAY_IDS.romDropzone);
  const rawCachedSelect = doc.getElementById(PLAY_IDS.cachedRomSelect);
  const cachedSelect = rawCachedSelect instanceof HTMLSelectElement ? rawCachedSelect : null;
  const rawCachedLoadBtn = doc.getElementById(PLAY_IDS.cachedRomLoadBtn);
  const cachedLoadBtn = rawCachedLoadBtn instanceof HTMLButtonElement ? rawCachedLoadBtn : null;

  let disposed = false; // a load that is still hashing/caching when the loader is disposed must not reach `onRom`

  const refreshCachedRomSelect = async (): Promise<void> => {
    if (!cachedSelect) return;
    const metas = await listCachedRoms();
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

  const onFileSelected = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    onStatus(`Hashing & caching ${file.name} locally…`);
    const record = await saveRomToLibrary(file.name, bytes);
    await refreshCachedRomSelect();
    if (!disposed) onRom(record);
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
    if (!sha) return;
    void loadCachedRom(sha).then((rec) => {
      if (disposed) return;
      if (!rec) {
        onStatus('Saved ROM not found in local storage.');
        return;
      }
      onRom(rec);
    });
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
      romInput?.removeEventListener('change', onInputChange);
      dropZone?.removeEventListener('dragover', onDragOver);
      dropZone?.removeEventListener('dragleave', onDragLeave);
      dropZone?.removeEventListener('drop', onDrop);
      cachedLoadBtn?.removeEventListener('click', onCachedLoad);
    },
  };
}

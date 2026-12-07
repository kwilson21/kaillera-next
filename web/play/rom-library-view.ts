export type RomOrigin = 'local' | 'p2p';

export interface RomLibraryEntryInput {
  readonly sha256: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly savedAtMs: number;
  readonly source?: RomOrigin | undefined;
  readonly verified?: boolean | undefined;
  readonly gameName?: string | null | undefined;
}

export interface RomLibraryViewOptions {
  readonly isHost: boolean;
  readonly isSpectator?: boolean | undefined;
  readonly activeHash: string | null;
  readonly hostHash: string | null;
  readonly persistWarning?: string | null | undefined;
}

export interface RomLibraryItemView {
  readonly sha256: string;
  readonly name: string;
  readonly sizeText: string;
  readonly active: boolean;
  readonly matchesHost: boolean;
  readonly verified: boolean;
  readonly badgeText: string;
  readonly showUseButton: boolean;
  readonly fromHost: boolean;
}

export interface RomLibraryViewModel {
  readonly visible: boolean;
  readonly headerLabel: string;
  readonly countText: string;
  readonly persistWarning: string | null;
  readonly items: readonly RomLibraryItemView[];
}

export interface RomMismatchViewOptions {
  readonly activeHash: string | null;
  readonly hostHash: string | null;
  readonly hostGameName?: string | null | undefined;
}

export interface RomMismatchView {
  readonly mismatch: boolean;
  readonly message: string;
}

const SUPPORTED_ROM_EXT_RE = /\.(z64|n64|v64|zip)$/i;

/** Formats a byte count into `MB` / `KB` / `B` matching prod `librarySize`. */
export function formatRomSize(bytes: number): string {
  const safe = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (safe >= 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(0)} MB`;
  if (safe >= 1024) return `${(safe / 1024).toFixed(0)} KB`;
  return `${Math.trunc(safe)} B`;
}

/** Sorts ROM entries most-recently-used first without mutating the input array. */
export function sortRomsByRecency<T extends { readonly savedAtMs: number }>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => b.savedAtMs - a.savedAtMs);
}

/** Checks supported N64 ROM file extensions (`.z64`, `.n64`, `.v64`, `.zip`), case-insensitive. */
export function isSupportedRomFileName(name: string): boolean {
  return SUPPORTED_ROM_EXT_RE.test(name.trim());
}

/** Pure view-model for `#rom-library`; hidden for spectators and empty lists. */
export function buildRomLibraryView(
  entries: readonly RomLibraryEntryInput[],
  opts: RomLibraryViewOptions,
): RomLibraryViewModel {
  const sorted = sortRomsByRecency(entries);
  const persistWarning = opts.persistWarning ? opts.persistWarning : null;
  const visible = !opts.isSpectator && (sorted.length > 0 || persistWarning !== null);
  const headerLabel = opts.isHost ? 'ROM Library' : 'Your ROMs on this device';
  const countText = `${sorted.length} ROM${sorted.length === 1 ? '' : 's'}`;
  const items: RomLibraryItemView[] = sorted.map((entry) => {
    const active = opts.activeHash !== null && opts.activeHash !== '' && entry.sha256 === opts.activeHash;
    const matchesHost =
      !opts.isHost && opts.hostHash !== null && opts.hostHash !== '' && entry.sha256 === opts.hostHash;
    const verified = matchesHost || Boolean(entry.verified);
    let badgeText = 'Unverified';
    if (matchesHost) {
      badgeText = "Matches host's game";
    } else if (entry.verified) {
      badgeText = `Verified — ${entry.gameName ?? ''}`;
    }
    return {
      sha256: entry.sha256,
      name: entry.name,
      sizeText: formatRomSize(entry.sizeBytes),
      active,
      matchesHost,
      verified,
      badgeText,
      showUseButton: !active,
      fromHost: entry.source === 'p2p',
    };
  });
  return { visible, headerLabel, countText, persistWarning, items };
}

/** Pure ROM mismatch banner view-model comparing local active hash to host hash. */
export function buildRomMismatchView(opts: RomMismatchViewOptions): RomMismatchView {
  const hasHost = opts.hostHash !== null && opts.hostHash !== '';
  const hasActive = opts.activeHash !== null && opts.activeHash !== '';
  if (!hasHost || !hasActive || opts.activeHash === opts.hostHash) {
    return { mismatch: false, message: '' };
  }
  const message = opts.hostGameName
    ? `ROM mismatch — host is running ${opts.hostGameName}. Choose a matching ROM or watch instead.`
    : "ROM mismatch — this doesn't match the host's ROM. Choose another or watch instead.";
  return { mismatch: true, message };
}

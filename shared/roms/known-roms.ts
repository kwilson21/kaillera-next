export interface KnownRomEntry {
  readonly sha256: string;
  readonly game: string;
  readonly gameId: 'ssb64' | 'smash-remix';
  readonly region: 'US';
  readonly format: 'z64';
  readonly sceneCurrAddr: number;
  readonly stocksBaseAddr: number;
  readonly playerStride: number;
  readonly battleSceneId: number;
}

/**
 * Verified ROM SHA-256 registry (D6, D14).
 * Unknown ROMs run normally with RAM telemetry marked unavailable.
 */
export const KNOWN_ROMS: readonly KnownRomEntry[] = [
  {
    sha256: '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d',
    game: 'Super Smash Bros.',
    gameId: 'ssb64',
    region: 'US',
    format: 'z64',
    sceneCurrAddr: 0x0a4ad0,
    stocksBaseAddr: 0x0a4d33,
    playerStride: 0x74,
    battleSceneId: 0x16,
  },
  {
    sha256: '73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130',
    game: 'Smash Remix 2.0.0',
    gameId: 'smash-remix',
    region: 'US',
    format: 'z64',
    sceneCurrAddr: 0x0a4ad0,
    stocksBaseAddr: 0x0a4d33,
    playerStride: 0x74,
    battleSceneId: 0x16,
  },
  {
    sha256: '7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403',
    game: 'Smash Remix 2.0.1',
    gameId: 'smash-remix',
    region: 'US',
    format: 'z64',
    sceneCurrAddr: 0x0a4ad0,
    stocksBaseAddr: 0x0a4d33,
    playerStride: 0x74,
    battleSceneId: 0x16,
  },
];

export function findKnownRom(sha256: string): KnownRomEntry | null {
  const clean = sha256.toLowerCase().replace(/^s/, '');
  for (const entry of KNOWN_ROMS) {
    if (entry.sha256 === clean) return entry;
  }
  return null;
}

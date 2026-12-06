import type { SfuProviderKind } from '../transport/sfu-adapter.ts';

export interface PlayLaunchParams {
  readonly roomId: string;
  readonly pid: string;
  readonly name: string;
  readonly role: 'player' | 'spectator';
  readonly sfuProvider: SfuProviderKind;
  readonly sfuOnlyPreferred: boolean;
  readonly romSha256: string | null;
  readonly coreBuildId: string | null;
  readonly debugUi: boolean;
}

export function parsePlayLaunchParams(search: string): PlayLaunchParams {
  const params = new URLSearchParams(search);
  const rawRoom = params.get('room') ?? 'DEMO01';
  const rawPid = params.get('pid') ?? `p-${Math.random().toString(36).slice(2, 10)}`;
  const rawName = params.get('name') ?? 'Player';
  const rawRole = params.get('role');
  const rawSfu = params.get('sfu');
  const rawRom = params.get('romSha256');
  const rawCore = params.get('coreBuildId');

  return {
    roomId: rawRoom.slice(0, 16),
    pid: rawPid.slice(0, 64),
    name: rawName.slice(0, 24),
    role: rawRole === 'spectator' ? 'spectator' : 'player',
    sfuProvider: rawSfu === 'livekit' ? 'livekit' : 'cloudflare-realtime',
    sfuOnlyPreferred: params.get('sfuOnly') === '1' || params.get('sfuOnly') === 'true',
    romSha256: rawRom && /^[a-f0-9]{64}$/.test(rawRom) ? rawRom : null,
    coreBuildId: rawCore && /^[a-f0-9]{64}$/.test(rawCore) ? rawCore : null,
    debugUi: params.get('debug') === '1',
  };
}

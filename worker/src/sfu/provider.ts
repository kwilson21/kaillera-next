/**
 * D7 & D8 Server-Side SFU Session Adapter (Cloudflare Realtime SFU + OpenOrange LiveKit).
 * Selected via `SFU_PROVIDER` (`cloudflare-realtime` | `livekit`).
 */
export type SfuProviderKind = 'cloudflare-realtime' | 'livekit';

export interface SfuSessionGrant {
  readonly provider: SfuProviderKind;
  readonly roomId: string;
  readonly attemptId: number;
  readonly slot: number;
  readonly canPublishMedia: boolean;
  readonly canSendInputs: boolean;
  readonly endpointUrl: string;
  readonly token: string;
}

export interface SfuRoleRequest {
  readonly roomId: string;
  readonly attemptId: number;
  readonly slot: number;
  readonly role: 'host' | 'player' | 'streaming-guest' | 'spectator';
}

export interface SfuPermissions {
  readonly canPublishMedia: boolean;
  readonly canSendInputs: boolean;
}

/** D8: Watcher vs. streaming-player input permissions are strictly separate. */
export function resolveSfuPermissions(role: SfuRoleRequest['role']): SfuPermissions {
  if (role === 'host') return { canPublishMedia: true, canSendInputs: true };
  if (role === 'player' || role === 'streaming-guest') return { canPublishMedia: false, canSendInputs: true };
  return { canPublishMedia: false, canSendInputs: false };
}

export function buildSfuGrant(
  provider: SfuProviderKind,
  endpointUrl: string,
  token: string,
  req: SfuRoleRequest,
): SfuSessionGrant {
  const perms = resolveSfuPermissions(req.role);
  return {
    provider,
    roomId: req.roomId,
    attemptId: req.attemptId,
    slot: req.slot,
    canPublishMedia: perms.canPublishMedia,
    canSendInputs: perms.canSendInputs,
    endpointUrl,
    token,
  };
}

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

export interface SfuProviderIssuerResult {
  readonly endpointUrl: string;
  readonly token: string;
}

export type SfuProviderIssuer = (
  req: SfuRoleRequest,
  perms: SfuPermissions,
  expSec: number,
) => Promise<SfuProviderIssuerResult>;

export interface SfuBrokerConfig {
  readonly primaryProvider?: SfuProviderKind;
  readonly cfRealtimeEndpoint: string;
  readonly livekitEndpoint?: string;
  readonly signingSecret: string;
  readonly ttlSeconds?: number;
  readonly nowSec?: () => number;
  readonly cfRealtimeIssuer?: SfuProviderIssuer;
  readonly livekitIssuer?: SfuProviderIssuer;
}

export interface IssueSfuGrantOptions {
  readonly preferredProvider?: SfuProviderKind;
  readonly nowSec?: number;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

async function signScopedSfuToken(
  provider: SfuProviderKind,
  req: SfuRoleRequest,
  perms: SfuPermissions,
  expSec: number,
  secret: string,
): Promise<string> {
  const payload = JSON.stringify({
    provider,
    roomId: req.roomId,
    attemptId: req.attemptId,
    slot: req.slot,
    role: req.role,
    canPublishMedia: perms.canPublishMedia,
    canSendInputs: perms.canSendInputs,
    exp: expSec,
  });
  const payloadB64 = toBase64Url(new TextEncoder().encode(payload));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64)));
  return `${payloadB64}.${toBase64Url(sig)}`;
}

/**
 * Scoped SFU credential broker (ADR v3.1 D7, D8):
 * - Primary: Cloudflare Realtime SFU
 * - Secondary / escape hatch: LiveKit (used when selected or on primary outage when configured)
 * - Strictly separates host / player / streaming-guest / spectator permissions
 */
export class SfuCredentialBroker {
  private readonly primaryProvider: SfuProviderKind;
  private readonly cfRealtimeEndpoint: string;
  private readonly livekitEndpoint: string | null;
  private readonly signingSecret: string;
  private readonly ttlSeconds: number;
  private readonly nowSecFn: () => number;
  private readonly cfRealtimeIssuer: SfuProviderIssuer | null;
  private readonly livekitIssuer: SfuProviderIssuer | null;

  constructor(cfg: SfuBrokerConfig) {
    this.primaryProvider = cfg.primaryProvider ?? 'cloudflare-realtime';
    this.cfRealtimeEndpoint = cfg.cfRealtimeEndpoint;
    this.livekitEndpoint = cfg.livekitEndpoint ?? null;
    this.signingSecret = cfg.signingSecret;
    this.ttlSeconds = cfg.ttlSeconds ?? 3600;
    this.nowSecFn = cfg.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.cfRealtimeIssuer = cfg.cfRealtimeIssuer ?? null;
    this.livekitIssuer = cfg.livekitIssuer ?? null;
  }

  async issueGrant(req: SfuRoleRequest, opts: IssueSfuGrantOptions = {}): Promise<SfuSessionGrant> {
    const nowSec = opts.nowSec ?? this.nowSecFn();
    const expSec = nowSec + this.ttlSeconds;
    const perms = resolveSfuPermissions(req.role);
    const chosen = opts.preferredProvider ?? this.primaryProvider;

    if (chosen === 'livekit') {
      if (!this.livekitEndpoint && !this.livekitIssuer) {
        throw new Error('LiveKit secondary SFU is not configured');
      }
      return this.issueLiveKit(req, perms, expSec);
    }

    try {
      return await this.issueCloudflareRealtime(req, perms, expSec);
    } catch (primaryErr) {
      if (this.livekitEndpoint || this.livekitIssuer) {
        return this.issueLiveKit(req, perms, expSec);
      }
      throw primaryErr;
    }
  }

  private async issueCloudflareRealtime(
    req: SfuRoleRequest,
    perms: SfuPermissions,
    expSec: number,
  ): Promise<SfuSessionGrant> {
    if (this.cfRealtimeIssuer) {
      const issued = await this.cfRealtimeIssuer(req, perms, expSec);
      return buildSfuGrant('cloudflare-realtime', issued.endpointUrl, issued.token, req);
    }
    const token = await signScopedSfuToken('cloudflare-realtime', req, perms, expSec, this.signingSecret);
    return buildSfuGrant('cloudflare-realtime', this.cfRealtimeEndpoint, token, req);
  }

  private async issueLiveKit(req: SfuRoleRequest, perms: SfuPermissions, expSec: number): Promise<SfuSessionGrant> {
    if (this.livekitIssuer) {
      const issued = await this.livekitIssuer(req, perms, expSec);
      return buildSfuGrant('livekit', issued.endpointUrl, issued.token, req);
    }
    const endpoint = this.livekitEndpoint;
    if (!endpoint) {
      throw new Error('LiveKit secondary SFU endpoint is missing');
    }
    const token = await signScopedSfuToken('livekit', req, perms, expSec, this.signingSecret);
    return buildSfuGrant('livekit', endpoint, token, req);
  }
}

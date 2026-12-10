import { z } from '../../../shared/zod-jitless.ts';
import { TurnCredentialBroker, type IceServerConfig, type IceServersWithTtlResult } from './turn.ts';

export type { IceServerConfig, IceServersWithTtlResult };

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
  readonly iceServers?: readonly IceServerConfig[];
  readonly iceServersTtlSec?: number;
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
  readonly iceServers?: readonly IceServerConfig[];
}

export type SfuProviderIssuer = (
  req: SfuRoleRequest,
  perms: SfuPermissions,
  expSec: number,
) => Promise<SfuProviderIssuerResult>;

export type CfRealtimeSessionCloser = (sessionId: string, trackMids: readonly string[]) => Promise<void> | void;

export interface SfuBrokerConfig {
  readonly primaryProvider?: SfuProviderKind;
  readonly cfRealtimeEndpoint: string;
  readonly cfRealtimeAppId?: string;
  readonly cfRealtimeApiToken?: string;
  readonly cfRealtimeSessionCloser?: CfRealtimeSessionCloser | undefined;
  readonly livekitEndpoint?: string;
  readonly livekitApiKey?: string;
  readonly livekitApiSecret?: string;
  readonly signingSecret?: string;
  readonly ttlSeconds?: number;
  readonly nowSec?: () => number;
  readonly fetchFn?: typeof fetch;
  readonly cfRealtimeIssuer?: SfuProviderIssuer;
  readonly livekitIssuer?: SfuProviderIssuer;
  readonly cfTurnEndpoint?: string;
  readonly cfTurnKeyId?: string;
  readonly cfTurnApiToken?: string;
  readonly stunUrls?: readonly string[];
  readonly turnBroker?: TurnCredentialBroker;
}

export interface IssueSfuGrantOptions {
  readonly preferredProvider?: SfuProviderKind;
  readonly nowSec?: number;
  readonly allowTurnMint?: boolean;
  readonly clientIpKey?: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export interface LiveKitJwtInput {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly req: SfuRoleRequest;
  readonly perms: SfuPermissions;
  readonly nowSec: number;
  readonly expSec: number;
}

/**
 * Standard LiveKit HS256 JWT (RFC 7519) with strict `video` room grants.
 */
export async function signLiveKitJwt(input: LiveKitJwtInput): Promise<string> {
  const enc = new TextEncoder();
  const headerB64 = toBase64Url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const identity = `${input.req.roomId}:${input.req.attemptId}:${input.req.slot}:${input.req.role}`;
  const payload = {
    iss: input.apiKey,
    sub: identity,
    jti: identity,
    iat: input.nowSec,
    nbf: input.nowSec,
    exp: input.expSec,
    video: {
      room: `${input.req.roomId}:${input.req.attemptId}`,
      roomJoin: true,
      canPublish: input.perms.canPublishMedia,
      canPublishData: input.perms.canSendInputs,
      canSubscribe: true,
    },
  };
  const payloadB64 = toBase64Url(enc.encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(input.apiSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(signingInput)));
  return `${signingInput}.${toBase64Url(sig)}`;
}

export function buildCfRealtimeSessionUrl(endpoint: string, appId: string): string {
  const trimmed = endpoint.replace(/\/+$/, '');
  if (trimmed.endsWith(`/apps/${appId}`) || /\/apps\/[^/]+$/.test(trimmed)) {
    return `${trimmed}/sessions/new`;
  }
  return `${trimmed}/apps/${appId}/sessions/new`;
}

const CfRealtimeSessionResponseSchema = z.object({
  token: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
});

const MAX_TRACKED_SFU_SESSIONS = 512;
const MAX_TRACKED_MIDS_PER_SESSION = 32;
const MAX_CLOSE_BATCH = 32;
const CLOSE_TIMEOUT_MS = 5_000;

export function extractCfTrackMids(bodyText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || !('tracks' in parsed) || !Array.isArray(parsed.tracks)) {
    return [];
  }
  const mids: string[] = [];
  for (const item of parsed.tracks) {
    if (typeof item !== 'object' || item === null || !('mid' in item)) continue;
    const mid = item.mid;
    if (typeof mid === 'string') {
      const trimmed = mid.trim();
      if (trimmed.length > 0 && trimmed.length <= 64) mids.push(trimmed);
    }
    if (mids.length >= MAX_TRACKED_MIDS_PER_SESSION) break;
  }
  return mids;
}

/**
 * Scoped SFU credential broker (ADR v3.1 D7, D8):
 * - Primary: Cloudflare Realtime SFU (calls real API using CF_REALTIME_APP_ID + CF_REALTIME_API_TOKEN)
 * - Secondary / escape hatch: LiveKit (standard HS256 JWT with LIVEKIT_API_KEY + LIVEKIT_API_SECRET)
 * - Fails closed when provider credentials are missing; automatically fails over to LiveKit on primary failure.
 */
export class SfuCredentialBroker {
  private readonly primaryProvider: SfuProviderKind;
  private readonly cfRealtimeEndpoint: string;
  private readonly cfRealtimeAppId: string | null;
  private readonly cfRealtimeApiToken: string | null;
  private readonly livekitEndpoint: string | null;
  private readonly livekitApiKey: string | null;
  private readonly livekitApiSecret: string | null;
  private readonly ttlSeconds: number;
  private readonly customNowSec: boolean;
  private readonly nowSecFn: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly cfRealtimeIssuer: SfuProviderIssuer | null;
  private readonly cfRealtimeSessionCloser: CfRealtimeSessionCloser | null;
  private readonly livekitIssuer: SfuProviderIssuer | null;
  private readonly turnBroker: TurnCredentialBroker | null;
  private readonly trackedSessionMids = new Map<string, Set<string>>();
  private readonly closedSessions = new Set<string>();

  constructor(cfg: SfuBrokerConfig) {
    this.primaryProvider = cfg.primaryProvider ?? 'cloudflare-realtime';
    this.cfRealtimeEndpoint = cfg.cfRealtimeEndpoint;
    this.cfRealtimeAppId = cfg.cfRealtimeAppId && cfg.cfRealtimeAppId.length > 0 ? cfg.cfRealtimeAppId : null;
    this.cfRealtimeApiToken =
      cfg.cfRealtimeApiToken && cfg.cfRealtimeApiToken.length > 0 ? cfg.cfRealtimeApiToken : null;
    this.livekitEndpoint = cfg.livekitEndpoint && cfg.livekitEndpoint.length > 0 ? cfg.livekitEndpoint : null;
    this.livekitApiKey = cfg.livekitApiKey && cfg.livekitApiKey.length > 0 ? cfg.livekitApiKey : null;
    this.livekitApiSecret = cfg.livekitApiSecret && cfg.livekitApiSecret.length > 0 ? cfg.livekitApiSecret : null;
    this.ttlSeconds = cfg.ttlSeconds ?? 3600;
    this.customNowSec = cfg.nowSec !== undefined;
    this.nowSecFn = cfg.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.fetchFn = cfg.fetchFn ?? ((input, init) => fetch(input, init));
    this.cfRealtimeIssuer = cfg.cfRealtimeIssuer ?? null;
    this.cfRealtimeSessionCloser = cfg.cfRealtimeSessionCloser ?? null;
    this.livekitIssuer = cfg.livekitIssuer ?? null;
    const hasIceConfig = Boolean((cfg.cfTurnKeyId && cfg.cfTurnApiToken) || (cfg.stunUrls && cfg.stunUrls.length > 0));
    this.turnBroker =
      cfg.turnBroker ??
      (hasIceConfig
        ? new TurnCredentialBroker({
            cfTurnEndpoint: cfg.cfTurnEndpoint,
            cfTurnKeyId: cfg.cfTurnKeyId,
            cfTurnApiToken: cfg.cfTurnApiToken,
            stunUrls: cfg.stunUrls,
            ttlSec: this.ttlSeconds,
            nowMs: () => this.nowSecFn() * 1000,
            fetchFn: this.fetchFn,
          })
        : null);
  }

  private hasLiveKitConfigured(): boolean {
    return Boolean(this.livekitIssuer || (this.livekitEndpoint && this.livekitApiKey && this.livekitApiSecret));
  }

  async issueIceServersWithTtl(req: SfuRoleRequest, opts: IssueSfuGrantOptions = {}): Promise<IceServersWithTtlResult> {
    if (req.role === 'spectator' || !this.turnBroker?.hasIceConfig()) return { iceServers: [] };
    if (opts.allowTurnMint !== true) return { iceServers: this.turnBroker.getStunFallback() };
    try {
      const turnNowMs =
        opts.nowSec !== undefined ? opts.nowSec * 1000 : this.customNowSec ? this.nowSecFn() * 1000 : undefined;
      return await this.turnBroker.getIceServersWithTtl(`${req.roomId}:${req.slot}`, turnNowMs, opts.clientIpKey);
    } catch {
      return this.turnBroker.isTurnConfigured()
        ? { iceServers: this.turnBroker.getStunFallback(), turnDegraded: true }
        : { iceServers: this.turnBroker.getStunFallback() };
    }
  }

  async issueIceServers(req: SfuRoleRequest, opts: IssueSfuGrantOptions = {}): Promise<readonly IceServerConfig[]> {
    return (await this.issueIceServersWithTtl(req, opts)).iceServers;
  }

  async issueGrant(req: SfuRoleRequest, opts: IssueSfuGrantOptions = {}): Promise<SfuSessionGrant> {
    const nowSec = opts.nowSec ?? this.nowSecFn();
    const expSec = nowSec + this.ttlSeconds;
    const perms = resolveSfuPermissions(req.role);
    const chosen = opts.preferredProvider ?? this.primaryProvider;

    let grant: SfuSessionGrant;
    if (chosen === 'livekit') {
      grant = await this.issueLiveKit(req, perms, nowSec, expSec);
    } else {
      try {
        grant = await this.issueCloudflareRealtime(req, perms, expSec);
      } catch (primaryErr) {
        if (this.hasLiveKitConfigured()) {
          grant = await this.issueLiveKit(req, perms, nowSec, expSec);
        } else {
          throw primaryErr;
        }
      }
    }

    const ice = await this.issueIceServersWithTtl(req, opts);
    if (ice.iceServers.length === 0) return grant;
    return ice.ttlSec !== undefined
      ? { ...grant, iceServers: ice.iceServers, iceServersTtlSec: ice.ttlSec }
      : { ...grant, iceServers: ice.iceServers };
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
    if (!this.cfRealtimeAppId || !this.cfRealtimeApiToken) {
      throw new Error('Cloudflare Realtime credentials (CF_REALTIME_APP_ID, CF_REALTIME_API_TOKEN) are not configured');
    }
    const sessionUrl = buildCfRealtimeSessionUrl(this.cfRealtimeEndpoint, this.cfRealtimeAppId);
    // Cloudflare Realtime SFU `/sessions/new` (DataChannel-only) requires an empty POST with no JSON body.
    const resp = await this.fetchFn(sessionUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.cfRealtimeApiToken}`,
      },
    });
    if (!resp.ok) {
      throw new Error(`Cloudflare Realtime API error: HTTP ${resp.status}`);
    }
    const parsed = CfRealtimeSessionResponseSchema.safeParse(await resp.json());
    const token = parsed.success ? (parsed.data.token ?? parsed.data.sessionId ?? null) : null;
    if (!token) {
      throw new Error('Cloudflare Realtime API response missing token or sessionId');
    }
    return buildSfuGrant('cloudflare-realtime', sessionUrl, token, req);
  }

  /**
   * Proxies scoped Cloudflare Realtime SFU signaling calls from authenticated room members
   * without exposing `CF_REALTIME_API_TOKEN` to browsers.
   */
  async proxyCloudflareRealtime(subpath: string, bodyText: string): Promise<Response> {
    if (!this.cfRealtimeAppId || !this.cfRealtimeApiToken) {
      return Response.json({ error: 'Cloudflare Realtime SFU not configured' }, { status: 503 });
    }
    const clean = subpath.replace(/^\/+/, '');
    const allowed =
      clean === 'sessions/new' ||
      /^sessions\/[A-Za-z0-9_-]{4,128}\/(datachannels\/(new|establish)|tracks\/new|renegotiate)$/.test(clean);
    if (!allowed) {
      return Response.json({ error: 'Forbidden Cloudflare Realtime proxy path' }, { status: 403 });
    }
    const appBase = this.getCfRealtimeAppBase();
    const trimmedBody = bodyText.trim();
    const isNoBodySessionNew = clean === 'sessions/new' && (trimmedBody.length === 0 || trimmedBody === '{}');
    const method = clean.endsWith('/renegotiate') ? 'PUT' : 'POST';
    const init: RequestInit = isNoBodySessionNew
      ? { method, headers: { Authorization: `Bearer ${this.cfRealtimeApiToken}` } }
      : {
          method,
          headers: {
            Authorization: `Bearer ${this.cfRealtimeApiToken}`,
            'Content-Type': 'application/json',
          },
          body: trimmedBody,
        };
    const upstream = await this.fetchFn(`${appBase}/${clean}`, init);
    const text = await upstream.text();
    const tracksMatch = upstream.ok ? /^sessions\/([A-Za-z0-9_-]{4,128})\/tracks\/new$/.exec(clean) : null;
    if (tracksMatch?.[1]) this.recordTrackedMids(tracksMatch[1], extractCfTrackMids(text));
    return new Response(text, {
      status: upstream.status,
      headers: { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' },
    });
  }

  getTrackedTrackMids(sessionId: string): readonly string[] {
    return [...(this.trackedSessionMids.get(sessionId) ?? [])];
  }

  /** Best-effort bounded upstream teardown for an evicted/rejected Cloudflare Realtime SFU session. */
  async closeCloudflareRealtimeSession(sessionId: string, explicitMids: readonly string[] = []): Promise<void> {
    if (!sessionId || this.closedSessions.has(sessionId)) return;
    if (this.closedSessions.size >= MAX_TRACKED_SFU_SESSIONS) {
      const oldest = this.closedSessions.keys().next().value;
      if (oldest !== undefined) this.closedSessions.delete(oldest);
    }
    this.closedSessions.add(sessionId);

    const merged = new Set<string>(this.trackedSessionMids.get(sessionId) ?? []);
    this.trackedSessionMids.delete(sessionId);
    for (const mid of explicitMids) {
      if (merged.size >= MAX_TRACKED_MIDS_PER_SESSION) break;
      if (mid.trim()) merged.add(mid.trim());
    }
    const mids = [...merged];
    if (this.cfRealtimeSessionCloser) {
      try {
        await this.cfRealtimeSessionCloser(sessionId, mids);
      } catch {
        // Best-effort closer must never fail caller flow.
      }
      return;
    }
    if (!this.cfRealtimeAppId || !this.cfRealtimeApiToken || mids.length === 0) return;

    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), CLOSE_TIMEOUT_MS);
    try {
      await this.fetchFn(`${this.getCfRealtimeAppBase()}/sessions/${encodeURIComponent(sessionId)}/tracks/close`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${this.cfRealtimeApiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tracks: mids.map((mid) => ({ mid })), force: true }),
        signal: controller.signal,
      });
    } catch {
      // Best-effort upstream cleanup.
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  async closeCloudflareRealtimeSessions(
    sessions: ReadonlyArray<string | { readonly sessionId: string; readonly mids: readonly string[] }>,
  ): Promise<void> {
    if (sessions.length === 0) return;
    await Promise.allSettled(
      sessions
        .slice(0, MAX_CLOSE_BATCH)
        .map((e) =>
          typeof e === 'string'
            ? this.closeCloudflareRealtimeSession(e)
            : this.closeCloudflareRealtimeSession(e.sessionId, e.mids),
        ),
    );
  }

  private getCfRealtimeAppBase(): string {
    const trimmed = this.cfRealtimeEndpoint.replace(/\/+$/, '');
    if (!this.cfRealtimeAppId) return trimmed;
    return trimmed.endsWith(`/apps/${this.cfRealtimeAppId}`) || /\/apps\/[^/]+$/.test(trimmed)
      ? trimmed
      : `${trimmed}/apps/${this.cfRealtimeAppId}`;
  }

  private recordTrackedMids(sessionId: string, mids: readonly string[]): void {
    if (mids.length === 0) return;
    const existing = this.trackedSessionMids.get(sessionId);
    if (existing) this.trackedSessionMids.delete(sessionId);
    else if (this.trackedSessionMids.size >= MAX_TRACKED_SFU_SESSIONS) {
      const oldest = this.trackedSessionMids.keys().next().value;
      if (oldest !== undefined) this.trackedSessionMids.delete(oldest);
    }
    const set = existing ?? new Set<string>();
    for (const mid of mids) {
      if (set.size >= MAX_TRACKED_MIDS_PER_SESSION) break;
      set.add(mid);
    }
    this.trackedSessionMids.set(sessionId, set);
  }

  private async issueLiveKit(
    req: SfuRoleRequest,
    perms: SfuPermissions,
    nowSec: number,
    expSec: number,
  ): Promise<SfuSessionGrant> {
    if (this.livekitIssuer) {
      const issued = await this.livekitIssuer(req, perms, expSec);
      return buildSfuGrant('livekit', issued.endpointUrl, issued.token, req);
    }
    if (!this.livekitEndpoint || !this.livekitApiKey || !this.livekitApiSecret) {
      throw new Error('LiveKit credentials (LIVEKIT_ENDPOINT, LIVEKIT_API_KEY, LIVEKIT_API_SECRET) are not configured');
    }
    const token = await signLiveKitJwt({
      apiKey: this.livekitApiKey,
      apiSecret: this.livekitApiSecret,
      req,
      perms,
      nowSec,
      expSec,
    });
    return buildSfuGrant('livekit', this.livekitEndpoint, token, req);
  }
}

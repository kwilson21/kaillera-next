import type { Hono } from 'hono';
import { extractClientIp } from '../auth/client-ip.ts';
import { verifyReconnectToken, verifySpectatorSfuToken } from '../auth/tokens.ts';
import {
  extractCfSessionId,
  extractRemoteCfSessionIds,
  extractRemoteTrackChecks,
  parseCfSessionIdFromResponse,
} from '../do/room-sfu-sessions.ts';
import { validatePlayerRenegotiateSdp, validateSpectatorRenegotiateSdp } from '../do/sfu-payload-checks.ts';
import { extractCfTrackMids, type SfuCredentialBroker } from '../sfu/provider.ts';
import type { SfuCredentialLimiter } from '../sfu/turn.ts';
import type { RoomDirectoryAdapter } from './api-schemas.ts';
import { readLimitedBytes, type BytesReadResult } from './observability-schemas.ts';
import { extractBearerToken } from './upload-routes.ts';

export const CF_SFU_PROXY_MAX_BODY_BYTES = 128 * 1024;
export const CF_SFU_PROXY_READ_DEADLINE_MS = 10_000;

export interface CfSfuProxyContext {
  readonly tokenSigningSecret: string;
  readonly rooms: RoomDirectoryAdapter;
  readonly sfuBroker: SfuCredentialBroker;
  readonly sfuCredentialLimiter: SfuCredentialLimiter;
  readonly nowMs: () => number;
  readonly isProd?: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly readDeadlineMs?: number | undefined;
}

export function registerCfSfuProxyRoutes(app: Hono, ctx: CfSfuProxyContext): void {
  const { rooms, sfuBroker, sfuCredentialLimiter, nowMs, tokenSigningSecret } = ctx;
  const isProd = Boolean(ctx.isProd);
  const readDeadlineMs = ctx.readDeadlineMs ?? CF_SFU_PROXY_READ_DEADLINE_MS;

  const handleCfSfuProxy = async (
    method: 'POST' | 'PUT',
    subpath: string,
    authHeader: string | undefined,
    ip: string,
    readBody: () => Promise<BytesReadResult>,
  ): Promise<Response> => {
    if (!sfuCredentialLimiter.allowSfuProxy(ip, nowMs())) {
      return Response.json({ error: 'SFU proxy rate-limited' }, { status: 429 });
    }
    const raw = extractBearerToken(authHeader);
    const nowSec = Math.floor(nowMs() / 1000);
    const claims = raw
      ? ((await verifyReconnectToken(raw, tokenSigningSecret, nowSec)) ??
        (await verifySpectatorSfuToken(raw, tokenSigningSecret, nowSec)))
      : null;
    if (!claims) return Response.json({ error: 'Valid reconnectToken required' }, { status: 401 });
    const cleanSubpath = subpath.replace(/^\/+/, '');
    if (method === 'PUT' && !/^sessions\/[A-Za-z0-9_-]{4,128}\/renegotiate$/.test(cleanSubpath)) {
      return Response.json({ error: 'Forbidden Cloudflare Realtime proxy path' }, { status: 403 });
    }
    const isNewSession = cleanSubpath === 'sessions/new';
    const isSpectator = claims.kind === 'spectator-sfu';
    const member = await rooms.verifyMember(
      claims.roomId,
      isSpectator
        ? isNewSession
          ? { spectatorPid: claims.pid, tokenAttemptId: claims.attemptId, forNewSfuSession: true }
          : { spectatorPid: claims.pid, tokenAttemptId: claims.attemptId, forSfuProxy: true }
        : isNewSession
          ? {
              pid: claims.pid,
              seatGeneration: claims.seatGeneration,
              tokenAttemptId: claims.attemptId,
              forNewSfuSession: true,
            }
          : {
              pid: claims.pid,
              seatGeneration: claims.seatGeneration,
              tokenAttemptId: claims.attemptId,
              forSfuProxy: true,
            },
    );
    if (!member.ok || member.slot === undefined) {
      return Response.json(
        { error: member.reason ?? 'Forbidden SFU membership' },
        { status: member.rateLimited ? 429 : 403 },
      );
    }
    if (
      isSpectator &&
      cleanSubpath !== 'sessions/new' &&
      !/^sessions\/[A-Za-z0-9_-]{4,128}\/(?:tracks\/new|renegotiate)$/.test(cleanSubpath)
    ) {
      const reason =
        cleanSubpath.endsWith('/datachannels/new') || cleanSubpath.endsWith('/datachannels/establish')
          ? 'Spectators cannot open SFU data channels'
          : 'Forbidden Cloudflare Realtime proxy path';
      return Response.json({ error: reason }, { status: 403 });
    }
    const isHost = !isSpectator && member.role === 'host';
    const sessionId = extractCfSessionId(subpath);
    const read = await readBody();
    if (read.kind === 'timeout') {
      return Response.json({ error: 'SFU proxy body read timed out' }, { status: 408 });
    }
    if (read.kind === 'too-large') {
      return Response.json({ error: 'SFU proxy payload exceeds 128 KiB limit' }, { status: 413 });
    }
    const bodyText = new TextDecoder().decode(read.bytes);
    const trimmedBody = bodyText.trim();
    if (isSpectator && isNewSession && trimmedBody.length > 0 && trimmedBody !== '{}') {
      return Response.json({ error: 'Spectators cannot submit an SDP offer on session creation' }, { status: 403 });
    }
    if (!isHost && !isSpectator && isNewSession && trimmedBody.length > 0 && trimmedBody !== '{}') {
      const sdpCheck = validatePlayerRenegotiateSdp(bodyText);
      if (!sdpCheck.ok) {
        return Response.json({ error: sdpCheck.reason ?? 'Forbidden player session SDP' }, { status: 403 });
      }
    }
    let remoteSessionIds: readonly string[] | undefined;
    if (cleanSubpath.endsWith('/datachannels/new')) {
      const remoteCheck = extractRemoteCfSessionIds(bodyText);
      if (!remoteCheck.ok) {
        return Response.json({ error: remoteCheck.reason ?? 'Forbidden SFU remote session' }, { status: 403 });
      }
      if (remoteCheck.remoteSessionIds.length > 0) remoteSessionIds = remoteCheck.remoteSessionIds;
    } else if (cleanSubpath.endsWith('/tracks/new')) {
      const trackCheck = extractRemoteTrackChecks(bodyText);
      if (!trackCheck.ok) {
        return Response.json({ error: trackCheck.reason ?? 'Forbidden SFU remote session' }, { status: 403 });
      }
      if (
        !isHost &&
        (trackCheck.hasSessionDescription || trackCheck.hasPublishTrack || trackCheck.remoteSessionIds.length === 0)
      ) {
        const msg = isSpectator ? 'Spectators cannot publish SFU tracks' : 'Only the host can publish SFU tracks';
        return Response.json({ error: msg }, { status: 403 });
      }
      if (trackCheck.remoteSessionIds.length > 0) remoteSessionIds = trackCheck.remoteSessionIds;
    } else if (!isHost && cleanSubpath.endsWith('/renegotiate')) {
      const sdpCheck = isSpectator ? validateSpectatorRenegotiateSdp(bodyText) : validatePlayerRenegotiateSdp(bodyText);
      if (!sdpCheck.ok) {
        const fallback = isSpectator ? 'Forbidden spectator renegotiate SDP' : 'Forbidden player renegotiate SDP';
        return Response.json({ error: sdpCheck.reason ?? fallback }, { status: 403 });
      }
    }
    const ownerSlot = isSpectator ? -1 : member.slot;
    const ownerGen = claims.kind === 'reconnect' ? claims.seatGeneration : 0;
    if (sessionId !== null) {
      const verifyInput =
        remoteSessionIds !== undefined
          ? { sessionId, pid: claims.pid, slot: ownerSlot, seatGeneration: ownerGen, remoteSessionIds }
          : { sessionId, pid: claims.pid, slot: ownerSlot, seatGeneration: ownerGen };
      const owner = await rooms.verifySfuSessionOwner(claims.roomId, verifyInput);
      if (!owner.ok) return Response.json({ error: owner.reason ?? 'Forbidden SFU session' }, { status: 403 });
    }
    const upstreamResp = await sfuBroker.proxyCloudflareRealtime(subpath, bodyText);
    if (cleanSubpath === 'sessions/new' && upstreamResp.ok) {
      const respText = await upstreamResp.text();
      const createdSessionId = parseCfSessionIdFromResponse(respText);
      if (createdSessionId !== null) {
        const regRes = await rooms.registerSfuSession(claims.roomId, {
          sessionId: createdSessionId,
          slot: ownerSlot,
          pid: claims.pid,
          seatGeneration: ownerGen,
          attemptId: member.attemptId ?? claims.attemptId,
        });
        if (!regRes.ok) {
          await sfuBroker.closeCloudflareRealtimeSession(createdSessionId);
          const fallbackMsg = regRes.rateLimited
            ? 'SFU session allocation rate-limited'
            : 'SFU session registration rejected';
          return Response.json({ error: regRes.reason ?? fallbackMsg }, { status: regRes.rateLimited ? 429 : 409 });
        }
        if (regRes.evictedSessions && regRes.evictedSessions.length > 0) {
          await sfuBroker.closeCloudflareRealtimeSessions(regRes.evictedSessions);
        }
      }
      return new Response(respText, { status: upstreamResp.status, headers: upstreamResp.headers });
    }
    if (cleanSubpath.endsWith('/tracks/new') && upstreamResp.ok && sessionId !== null) {
      const respText = await upstreamResp.text();
      const mids = extractCfTrackMids(respText);
      if (mids.length > 0) {
        await rooms.recordSfuSessionMids(claims.roomId, {
          sessionId,
          pid: claims.pid,
          slot: ownerSlot,
          seatGeneration: ownerGen,
          mids,
        });
      }
      return new Response(respText, { status: upstreamResp.status, headers: upstreamResp.headers });
    }
    return upstreamResp;
  };

  app.post('/api/v2/sfu/cf/:subpath{.+}', (c) =>
    handleCfSfuProxy(
      'POST',
      c.req.param('subpath'),
      c.req.header('authorization'),
      extractClientIp(c.req.raw.headers, isProd, ctx.trustedClientIpHeader),
      () => readLimitedBytes(c.req.raw, CF_SFU_PROXY_MAX_BODY_BYTES, readDeadlineMs),
    ),
  );
  app.put('/api/v2/sfu/cf/:subpath{.+}', (c) =>
    handleCfSfuProxy(
      'PUT',
      c.req.param('subpath'),
      c.req.header('authorization'),
      extractClientIp(c.req.raw.headers, isProd, ctx.trustedClientIpHeader),
      () => readLimitedBytes(c.req.raw, CF_SFU_PROXY_MAX_BODY_BYTES, readDeadlineMs),
    ),
  );
}

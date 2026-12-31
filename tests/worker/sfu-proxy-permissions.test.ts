import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { z } from 'zod';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { issueSpectatorSfuToken } from '../../worker/src/auth/tokens.ts';
import { CF_SFU_PROXY_MAX_BODY_BYTES, registerCfSfuProxyRoutes } from '../../worker/src/http/cf-sfu-proxy.ts';
import { createLocalWorkerHarness } from '../../worker/src/http/worker-bindings.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';
import { SfuCredentialLimiter } from '../../worker/src/sfu/turn.ts';

const SECRET = 'sfu-proxy-perms-signing-secret-32b!!';
const Sess = z.object({ sessionId: z.string() });
const SDP_APP = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\n';
const SDP_A_SEND = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendrecv\r\n';
const SDP_V_SEND = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n';
const SDP_APP_RECV = `${SDP_APP}a=sendrecv\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=inactive\r\n`;
const sdpJson = (sdp: string) => JSON.stringify({ sessionDescription: { type: 'offer', sdp } });

function makeEnv(readDeadlineMs?: number) {
  const clock = { ms: 1_700_000_000_000 };
  const calls: string[] = [];
  let seq = 0;
  const harness = createLocalWorkerHarness(SECRET, { nowMs: () => clock.ms });
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    cfRealtimeAppId: 'cf-app-perms',
    cfRealtimeApiToken: 'cf-token-perms',
    nowSec: () => Math.floor(clock.ms / 1000),
    fetchFn: async (input) => {
      const url = String(input);
      calls.push(url);
      return Response.json(url.endsWith('/sessions/new') ? { sessionId: `cf-sess-${++seq}` } : { ok: true });
    },
  });
  const app = new Hono();
  registerCfSfuProxyRoutes(app, {
    tokenSigningSecret: SECRET,
    rooms: harness.roomAdapter,
    sfuBroker,
    sfuCredentialLimiter: new SfuCredentialLimiter(),
    nowMs: () => clock.ms,
    isProd: true,
    readDeadlineMs,
  });
  const req = (m: 'POST' | 'PUT', p: string, tok: string, body: string | ReadableStream<Uint8Array>) => {
    const init: RequestInit & { duplex?: 'half' } = {
      method: m,
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${tok}` },
      body,
    };
    if (typeof body !== 'string') init.duplex = 'half';
    return app.request(`https://worker.test/api/v2/sfu/cf/${p}`, init);
  };
  const status = async (m: 'POST' | 'PUT', p: string, tok: string, body: string | ReadableStream<Uint8Array>) =>
    (await req(m, p, tok, body)).status;
  const sess = async (tok: string) => Sess.parse(await (await req('POST', 'sessions/new', tok, '{}')).json()).sessionId;
  const join = async (roomId: string, pid: string, role: 'player' | 'spectator' = 'player') => {
    const t = clock.ms;
    if (!harness.rooms.has(roomId)) {
      const base = { roomId, roomName: roomId, mode: 'streaming' as const, listed: false, hasPassword: false };
      await harness.roomAdapter.allocateRoom({ ...base, captureAllowed: false, nowMs: t });
    }
    const out = await harness.rooms
      .get(roomId)!
      .handleWsMessage(
        `c-${pid}`,
        { type: 'join', wireVersion: WIRE_VERSION, pid, name: pid, role, sfuOnlyPreferred: false, capabilities: [] },
        t,
      );
    assert.equal(out.ok, true);
    if (role !== 'spectator') return String(out.reply.reconnectToken);
    const exp = Math.floor(t / 1000) + 300;
    return issueSpectatorSfuToken({ kind: 'spectator-sfu', roomId, pid, attemptId: 0, exp }, SECRET);
  };
  return { calls, status, sess, join };
}

describe('CF SFU proxy ADR D8 publish block & bounded body reads', () => {
  it('blocks non-host publish/sessionDescription on tracks/new and allows remote subscribe + host publish', async () => {
    const e = makeEnv();
    const [hTok, gTok] = [await e.join('PERMS1', 'host'), await e.join('PERMS1', 'guest')];
    const [hSid, gSid] = [await e.sess(hTok), await e.sess(gTok)];
    const [gPath, remote, offer] = [
      `sessions/${gSid}/tracks/new`,
      { location: 'remote', sessionId: hSid, trackName: 'video' },
      { type: 'offer', sdp: SDP_A_SEND },
    ];
    e.calls.length = 0;

    for (const p of [
      { tracks: [{ location: 'local', trackName: 'video' }] },
      { tracks: [{ trackName: 'audio' }] },
      { sessionDescription: offer },
      { tracks: [remote], sessionDescription: offer },
      { tracks: [] },
    ]) {
      assert.equal(await e.status('POST', gPath, gTok, JSON.stringify(p)), 403);
    }
    assert.equal(e.calls.length, 0);
    assert.equal(await e.status('POST', gPath, gTok, JSON.stringify({ tracks: [remote] })), 200);
    const pub = { tracks: [{ location: 'local', trackName: 'video', mid: '0' }], sessionDescription: offer };
    assert.equal(await e.status('POST', `sessions/${hSid}/tracks/new`, hTok, JSON.stringify(pub)), 200);
    assert.equal(e.calls.length, 2);
  });

  it('restricts non-host player renegotiate media to recvonly/inactive while allowing m=application and host sendrecv', async () => {
    const e = makeEnv();
    const [hTok, gTok] = [await e.join('PERMS2', 'host'), await e.join('PERMS2', 'guest')];
    const sTok = await e.join('PERMS2', 'spec', 'spectator');
    const [hSid, gSid, sSid] = [await e.sess(hTok), await e.sess(gTok), await e.sess(sTok)];
    e.calls.length = 0;

    for (const sdp of [
      SDP_A_SEND,
      SDP_V_SEND,
      'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n',
      `${SDP_APP}m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n`,
      'a=sendonly\r\na=recvonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
    ]) {
      for (const m of ['PUT', 'POST'] as const)
        assert.equal(await e.status(m, `sessions/${gSid}/renegotiate`, gTok, sdpJson(sdp)), 403);
    }
    assert.equal(await e.status('PUT', `sessions/${sSid}/renegotiate`, sTok, sdpJson(SDP_APP)), 403);
    assert.equal(e.calls.length, 0);
    for (const sdp of [SDP_APP, SDP_APP_RECV])
      assert.equal(await e.status('PUT', `sessions/${gSid}/renegotiate`, gTok, sdpJson(sdp)), 200);
    assert.equal(await e.status('PUT', `sessions/${hSid}/renegotiate`, hTok, sdpJson(SDP_A_SEND)), 200);
    assert.equal(e.calls.length, 3);
  });

  it('enforces 128 KiB body cap (413) and read deadline (408)', async () => {
    const e = makeEnv();
    const tok = await e.join('PERMS3', 'host');
    const sid = await e.sess(tok);
    e.calls.length = 0;

    const over = JSON.stringify({ pad: 'x'.repeat(CF_SFU_PROXY_MAX_BODY_BYTES) });
    assert.equal(await e.status('POST', `sessions/${sid}/tracks/new`, tok, over), 413);
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        c.enqueue(new Uint8Array(CF_SFU_PROXY_MAX_BODY_BYTES + 1));
        c.close();
      },
    });
    assert.equal(await e.status('PUT', `sessions/${sid}/renegotiate`, tok, stream), 413);
    assert.equal(e.calls.length, 0);
    const exact = `{"pad":"${'a'.repeat(CF_SFU_PROXY_MAX_BODY_BYTES - 10)}"}`;
    assert.equal(exact.length, CF_SFU_PROXY_MAX_BODY_BYTES);
    assert.equal(await e.status('POST', `sessions/${sid}/tracks/new`, tok, exact), 200);

    const slow = makeEnv(25);
    const slowTok = await slow.join('PERMS4', 'host');
    const slowSid = await slow.sess(slowTok);
    const stalled = new ReadableStream<Uint8Array>({ start() {} });
    slow.calls.length = 0;
    assert.equal(await slow.status('PUT', `sessions/${slowSid}/renegotiate`, slowTok, stalled), 408);
    assert.equal(slow.calls.length, 0);
  });

  it('blocks non-host player send-capable SDP or tracks on sessions/new while allowing m=application SDP', async () => {
    const e = makeEnv();
    const [, gTok] = [await e.join('PERMS5', 'host'), await e.join('PERMS5', 'guest')];
    e.calls.length = 0;

    assert.equal(await e.status('POST', 'sessions/new', gTok, sdpJson(SDP_A_SEND)), 403);
    assert.equal(
      await e.status(
        'POST',
        'sessions/new',
        gTok,
        JSON.stringify({
          sessionDescription: { type: 'offer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' },
          tracks: [{ location: 'local', trackName: 'mic' }],
        }),
      ),
      403,
    );
    assert.equal(e.calls.length, 0);
    assert.equal(await e.status('POST', 'sessions/new', gTok, sdpJson(SDP_APP)), 200);
    assert.equal(e.calls.length, 1);
  });
});

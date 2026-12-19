import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { extractClientIp, sanitizeTrustedIpHeaderName } from '../../worker/src/auth/client-ip.ts';
import { createCloudflareDeps } from '../../worker/src/http/worker-bindings.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';
import { mintCoturnHmacCredential, validateFallbackTurnUrls } from '../../worker/src/sfu/turn-fallback.ts';
import { SfuCredentialLimiter, TurnCredentialBroker } from '../../worker/src/sfu/turn.ts';

const TEST_SECRET = 'portability-signing-secret-32-bytes-minimum';
const TEST_SALT = 'portability-ip-hash-salt-32-bytes-minimum';
const TEST_ADMIN = 'portability-admin-key-32-bytes-minimum';

describe('v2 trusted client IP header hardening', () => {
  it('validates single-hop header names and rejects x-forwarded-for or invalid syntax', () => {
    assert.equal(sanitizeTrustedIpHeaderName('X-KN-Client-IP'), 'x-kn-client-ip');
    assert.equal(sanitizeTrustedIpHeaderName('x-real-ip'), 'x-real-ip');
    assert.equal(sanitizeTrustedIpHeaderName('x-forwarded-for'), null);
    assert.equal(sanitizeTrustedIpHeaderName('bad header!'), null);
    assert.equal(sanitizeTrustedIpHeaderName(''), null);
  });

  it('trusts only the configured header in prod and blocks cf-connecting-ip / x-forwarded-for spoofing', () => {
    const spoofed = new Headers({
      'cf-connecting-ip': '203.0.113.99',
      'x-forwarded-for': '198.51.100.77',
    });
    assert.equal(extractClientIp(spoofed, true, 'x-kn-client-ip'), 'unknown');
    assert.equal(extractClientIp(spoofed, true), '203.0.113.99');

    const real = new Headers({
      'x-kn-client-ip': '::ffff:192.0.2.42',
      'cf-connecting-ip': '203.0.113.99',
      'x-forwarded-for': '198.51.100.77',
    });
    assert.equal(extractClientIp(real, true, 'x-kn-client-ip'), '192.0.2.42');
    assert.equal(extractClientIp(real, false, 'x-kn-client-ip'), '192.0.2.42');
    assert.equal(extractClientIp(spoofed, false, 'x-kn-client-ip'), '198.51.100.77');
  });
});

describe('v2 cross-origin CORS and non-CF prod rate limiting', () => {
  it('enforces explicit allowedCorsOrigins across /api/*, /list, /health, and /room/* in prod', async () => {
    const harness = createLocalWorkerHarness(TEST_SECRET);
    const app = createWorkerApp({
      tokenSigningSecret: TEST_SECRET,
      ipHashSalt: TEST_SALT,
      adminKey: TEST_ADMIN,
      isProd: true,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.test/v1' }),
      allowedCorsOrigins: ['https://backup.kaillera-next.thesuperhuman.us'],
      allowedWsOrigins: ['https://backup.kaillera-next.thesuperhuman.us'],
      trustedClientIpHeader: 'x-kn-client-ip',
    });

    for (const path of ['/health', '/list', '/api/v2/rooms', '/room/ABCDE', '/admin/api/stats']) {
      const okPre = await app.request(`https://api.kaillera-next.thesuperhuman.us${path}`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://backup.kaillera-next.thesuperhuman.us' },
      });
      assert.equal(okPre.status, 204);
      assert.equal(okPre.headers.get('Access-Control-Allow-Origin'), 'https://backup.kaillera-next.thesuperhuman.us');

      const badPre = await app.request(`https://api.kaillera-next.thesuperhuman.us${path}`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(badPre.status, 403);
    }

    const healthRes = await app.request('https://api.kaillera-next.thesuperhuman.us/health', {
      headers: {
        Origin: 'https://backup.kaillera-next.thesuperhuman.us',
        'x-kn-client-ip': '192.0.2.10',
      },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('Access-Control-Allow-Origin'), 'https://backup.kaillera-next.thesuperhuman.us');
  });

  it('throws in createCloudflareDeps when TRUSTED_CLIENT_IP_HEADER is non-empty but invalid', () => {
    assert.throws(() =>
      createCloudflareDeps({
        ENVIRONMENT: 'production',
        TRUSTED_CLIENT_IP_HEADER: 'x-forwarded-for',
        TOKEN_SIGNING_SECRET: TEST_SECRET,
        IP_HASH_SALT: TEST_SALT,
        ADMIN_KEY: TEST_ADMIN,
      }),
    );
  });
});

describe('v2 secondary fallback TURN credentials', () => {
  it('mints RFC-compatible coturn HMAC-SHA1 credentials and filters invalid or port-53 URLs', async () => {
    assert.deepEqual(
      validateFallbackTurnUrls([
        'turn:turn.example:3478?transport=udp',
        'turns:turn.example:5349',
        'turn:turn.example:53',
        'stun:stun.example:3478',
      ]),
      ['turn:turn.example:3478?transport=udp', 'turns:turn.example:5349'],
    );
    const creds = await mintCoturnHmacCredential('shared-turn-secret', 'ROOM1:0', 1_700_000_000, 600);
    assert.equal(creds.username, '1700000600:ROOM1:0');
    const expected = createHmac('sha1', 'shared-turn-secret').update(creds.username).digest('base64');
    assert.equal(creds.credential, expected);
  });

  it('serves fallback TURN directly when Cloudflare TURN is unconfigured (home-box mode)', async () => {
    const nowMs = 1_700_000_000_000;
    const broker = new TurnCredentialBroker({
      fallbackTurnUrls: ['turn:home.example:3478?transport=udp', 'turns:home.example:5349'],
      fallbackTurnSecret: 'home-secret',
      stunUrls: ['stun:stun.l.google.com:19302'],
      ttlSec: 600,
      nowMs: () => nowMs,
    });
    assert.equal(broker.isTurnConfigured(), true);
    assert.equal(broker.isCloudflareTurnConfigured(), false);
    assert.equal(broker.isFallbackTurnConfigured(), true);

    const res = await broker.getIceServersWithTtl('ROOMA:1', nowMs, '192.0.2.2');
    assert.equal(res.turnDegraded, undefined);
    assert.equal(res.ttlSec, 600);
    assert.equal(res.iceServers.length, 2);
    assert.equal(res.iceServers[0]?.urls, 'stun:stun.l.google.com:19302');
    assert.deepEqual(res.iceServers[1]?.urls, ['turn:home.example:3478?transport=udp', 'turns:home.example:5349']);
    assert.equal(res.iceServers[1]?.username, '1700000600:ROOMA:1');
  });

  it('fails over from Cloudflare TURN HTTP 500 to fallback TURN and serves fallback during backoff', async () => {
    let nowMs = 1_700_000_000_000;
    let cfCalls = 0;
    const broker = new TurnCredentialBroker({
      cfTurnKeyId: 'cf-key',
      cfTurnApiToken: 'cf-token',
      fallbackTurnUrls: ['turn:backup.example:3478'],
      fallbackTurnUsername: 'static-user',
      fallbackTurnCredential: 'static-pass',
      errorBackoffMs: 60_000,
      nowMs: () => nowMs,
      ipLimiter: new SfuCredentialLimiter(),
      fetchFn: async () => {
        cfCalls += 1;
        return new Response('boom', { status: 500 });
      },
    });

    const first = await broker.getIceServersWithTtl('ROOMB:0', nowMs, '192.0.2.3');
    assert.equal(cfCalls, 1);
    assert.equal(first.turnDegraded, undefined);
    assert.equal(first.iceServers[0]?.username, 'static-user');
    assert.equal(first.iceServers[0]?.credential, 'static-pass');

    // Second identifier during CF backoff uses fallback directly without calling CF again.
    nowMs += 5_000;
    const second = await broker.getIceServersWithTtl('ROOMC:0', nowMs, '192.0.2.4');
    assert.equal(cfCalls, 1);
    assert.equal(second.turnDegraded, undefined);
    assert.equal(second.iceServers[0]?.username, 'static-user');
  });
});

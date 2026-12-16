import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AdminAuthGuard,
  PortableRateLimiter,
  isAllowedWsOrigin,
  sanitizeUserText,
} from '../../worker/src/auth/admin.ts';
import {
  assertValidSecrets,
  hashClientIp,
  issueReconnectToken,
  issueUploadToken,
  verifyReconnectToken,
  verifyUploadToken,
} from '../../worker/src/auth/tokens.ts';
import { buildResponseHeaders, needsCrossOriginIsolation } from '../../worker/src/http/headers.ts';
import {
  deleteMatchArtifactsSafely,
  evaluateKrecUpload,
  sessionSaveObjectKey,
} from '../../worker/src/r2/lifecycles.ts';
import { buildSfuGrant } from '../../worker/src/sfu/provider.ts';

const SIGN_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6-signing';
const IP_SALT = 'z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4-ipsalt';
const SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';

test('D17 secret separation fails closed in prod when short or reused', async () => {
  assert.throws(() => assertValidSecrets({ tokenSigningSecret: 'short', ipHashSalt: IP_SALT, isProd: true }));
  assert.throws(() => assertValidSecrets({ tokenSigningSecret: SIGN_SECRET, ipHashSalt: SIGN_SECRET, isProd: true }));
  assert.doesNotThrow(() => assertValidSecrets({ tokenSigningSecret: SIGN_SECRET, ipHashSalt: IP_SALT, isProd: true }));

  const ipHash = await hashClientIp('203.0.113.5', IP_SALT);
  assert.equal(ipHash.length, 64);

  const reconTok = await issueReconnectToken(
    { kind: 'reconnect', roomId: 'ABCD', pid: 'p1', seatGeneration: 2, attemptId: 3, exp: 2000 },
    SIGN_SECRET,
  );
  const ok = await verifyReconnectToken(reconTok, SIGN_SECRET, 1500);
  assert.equal(ok?.seatGeneration, 2);
  assert.equal(await verifyReconnectToken(reconTok, SIGN_SECRET, 2001), null);
  assert.equal(await verifyReconnectToken(reconTok, IP_SALT, 1500), null);

  const upTok = await issueUploadToken(
    {
      kind: 'upload',
      roomId: 'ABCD',
      matchId: 'm-1',
      attemptId: 3,
      slot: 0,
      artifactKind: 'diagnostics',
      lifecycle: 'diagnostics',
      idempotencyKey: 'idem-12345678',
      maxBytes: 1024 * 1024,
      exp: 2000,
    },
    SIGN_SECRET,
  );
  const verifiedUp = await verifyUploadToken(upTok, SIGN_SECRET, 1500);
  assert.equal(verifiedUp?.idempotencyKey, 'idem-12345678');
});

test('D17 admin auth lockout, NFKC+bidi sanitize, WS Origin, and rate limiter', async () => {
  const guard = new AdminAuthGuard('super-secret-admin-key', { maxFailures: 2, lockoutMs: 60_000 });
  assert.equal(await guard.authorize('Bearer wrong', 'ip1', 1000), 'unauthorized');
  assert.equal(await guard.authorize('Bearer wrong', 'ip1', 2000), 'unauthorized');
  assert.equal(await guard.authorize('Bearer super-secret-admin-key', 'ip1', 3000), 'locked');
  assert.equal(await guard.authorize('Bearer super-secret-admin-key', 'ip1', 65_000), 'ok');

  assert.equal(sanitizeUserText('  Ｆｏｘ\u061c\u202e\u0007  ', 16), 'Fox');
  assert.equal(
    isAllowedWsOrigin('https://kaillera-next.thesuperhuman.us', ['https://kaillera-next.thesuperhuman.us']),
    true,
  );
  assert.equal(isAllowedWsOrigin('https://evil.example', ['https://kaillera-next.thesuperhuman.us']), false);

  const rl = new PortableRateLimiter(2, 1);
  assert.equal(rl.consume('k', 0), true);
  assert.equal(rl.consume('k', 0), true);
  assert.equal(rl.consume('k', 0), false);
  assert.equal(rl.consume('k', 1500), true);
});

test('D3 & D17 run_worker_first COOP/COEP/strict CSP isolates play/demo while leaving landing/join/privacy COEP-free', () => {
  assert.equal(needsCrossOriginIsolation('/play.html'), true);
  assert.equal(needsCrossOriginIsolation('/demo.html'), true);
  assert.equal(needsCrossOriginIsolation('/workers/core-worker.js'), true);
  assert.equal(needsCrossOriginIsolation('/'), false);
  assert.equal(needsCrossOriginIsolation('/join'), false);
  assert.equal(needsCrossOriginIsolation('/privacy'), false);

  const playHeaders = buildResponseHeaders('/play.html', true);
  assert.equal(playHeaders['Cross-Origin-Opener-Policy'], 'same-origin');
  assert.equal(playHeaders['Cross-Origin-Embedder-Policy'], 'require-corp');
  assert.ok(playHeaders['Content-Security-Policy']?.includes("'wasm-unsafe-eval'"));
  assert.equal(playHeaders['Content-Security-Policy']?.includes("'unsafe-eval'"), false);
  assert.equal(playHeaders['Content-Security-Policy']?.includes("'unsafe-inline'"), false);

  const landingHeaders = buildResponseHeaders('/', true);
  assert.equal(landingHeaders['Cross-Origin-Embedder-Policy'], undefined);
});

test('D15 & D16 R2 3-lifecycle gates and strict delete-R2-before-D1 ordering', async () => {
  const baseHeader = {
    schemaVersion: 2 as const,
    matchId: 'match-9',
    attemptId: 1,
    coreBuildId: SHA,
    romSha256: SHA,
    sessionSaveHash: SHA,
    delay: 2,
    playerCount: 2,
    coldBoot: true,
    allPlayersConsented: true,
    createdAtIso: '2026-12-02T23:00:00Z',
  };

  assert.equal(
    evaluateKrecUpload(
      { ...baseHeader, lifecycle: 'diagnostics' },
      { hasMismatch: false, anyContributorWithdrawn: false },
    ).allowed,
    false,
  );
  const ordinaryDiag = evaluateKrecUpload(
    { ...baseHeader, lifecycle: 'diagnostics' },
    { hasMismatch: true, anyContributorWithdrawn: false },
  );
  assert.equal(ordinaryDiag.allowed, true);
  assert.equal(ordinaryDiag.retentionDays, 7);

  const unresolvedDiag = evaluateKrecUpload(
    { ...baseHeader, lifecycle: 'diagnostics' },
    { hasMismatch: true, anyContributorWithdrawn: false, unresolvedFlagged: true },
  );
  assert.equal(unresolvedDiag.retentionDays, 180);

  const trainOk = evaluateKrecUpload(
    { ...baseHeader, lifecycle: 'training' },
    { hasMismatch: false, anyContributorWithdrawn: false, receiverSlot: 1, segment: 'seg-001' },
  );
  assert.equal(trainOk.allowed, true);
  assert.equal(trainOk.objectKey, 'training/match-9/1/slot-1/seg-001.knrec.gz');

  assert.equal(
    evaluateKrecUpload({ ...baseHeader, lifecycle: 'training' }, { hasMismatch: false, anyContributorWithdrawn: false })
      .allowed,
    false,
  );
  assert.equal(
    evaluateKrecUpload(
      { ...baseHeader, lifecycle: 'training' },
      { hasMismatch: false, anyContributorWithdrawn: true, receiverSlot: 0, segment: 'seg-001' },
    ).allowed,
    false,
  );
  assert.equal(
    evaluateKrecUpload(
      { ...baseHeader, lifecycle: 'shared', coldBoot: false },
      { hasMismatch: false, anyContributorWithdrawn: false },
    ).allowed,
    false,
  );
  assert.equal(
    evaluateKrecUpload(
      { ...baseHeader, lifecycle: 'shared', coldBoot: true },
      { hasMismatch: false, anyContributorWithdrawn: false },
    ).retentionDays,
    30,
  );
  assert.equal(sessionSaveObjectKey('diagnostics', SHA), `diagnostics/session-saves/${SHA}.bin.gz`);

  // Delete ordering: when R2 fails on 1 key, D1 rows MUST NOT be deleted and failure is queued!
  const log: string[] = [];
  const partial = await deleteMatchArtifactsSafely('m-fail', ['k1', 'k2'], {
    async deleteR2Object(key) {
      log.push(`r2:${key}`);
      if (key === 'k2') throw new Error('R2 transient 503');
    },
    async enqueueRetryDelete(key) {
      log.push(`retry:${key}`);
    },
    async deleteD1MatchRows(mid) {
      log.push(`d1:${mid}`);
    },
  });
  assert.equal(partial.d1Deleted, false);
  assert.equal(partial.r2Failed, 1);
  assert.deepEqual(log, ['r2:k1', 'r2:k2', 'retry:k2']);

  // When all R2 deletes succeed, D1 is deleted strictly AFTER R2!
  const okLog: string[] = [];
  const full = await deleteMatchArtifactsSafely('m-ok', ['k1', 'k2'], {
    async deleteR2Object(key) {
      okLog.push(`r2:${key}`);
    },
    async enqueueRetryDelete() {},
    async deleteD1MatchRows(mid) {
      okLog.push(`d1:${mid}`);
    },
  });
  assert.equal(full.d1Deleted, true);
  assert.deepEqual(okLog, ['r2:k1', 'r2:k2', 'd1:m-ok']);

  // D8 SFU permissions strictly separate watcher vs streaming-player
  const watcher = buildSfuGrant('cloudflare-realtime', 'https://sfu.example', 'tok', {
    roomId: 'R1',
    attemptId: 1,
    slot: 0,
    role: 'spectator',
  });
  assert.equal(watcher.canPublishMedia, false);
  assert.equal(watcher.canSendInputs, false);
});

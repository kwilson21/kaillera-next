import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function prepareCoreReceipt(base, expectedArchive) {
  const address = new URL(base);
  assert.ok(['https:', 'http:'].includes(address.protocol));
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname));
  assert.match(expectedArchive, /^[0-9a-f]{64}$/);
  const manifestUrl = new URL('/api/core-info', address);
  const answer = await fetch(manifestUrl, { redirect: 'error' });
  assert.equal(answer.status, 200);
  const manifest = await answer.json();
  assert.equal(manifest.available, true);
  assert.equal(manifest.hash, expectedArchive.slice(0, 16));
  assert.equal(manifest.url, '/api/core-archive/' + manifest.hash);
  const members = ['mupen64plus_next_libretro.js', 'mupen64plus_next_libretro.wasm'];
  assert.deepEqual(Object.keys(manifest.workerFiles).sort(), members);
  assert.match(manifest.workerHash, /^[a-f0-9]{16}$/);
  const workerIdentity = createHash('sha256');
  const routes = new Map();
  const receipt = { archive: expectedArchive, workerHash: manifest.workerHash, requests: {} };
  const bytesAt = async (path, digest) => {
    const response = await fetch(new URL(path, address), { redirect: 'error' });
    assert.equal(response.status, 200);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(sha256(body).slice(0, digest.length), digest);
    workerIdentity.update(body);
    routes.set(path, { body, contentType: response.headers.get('content-type') || 'application/octet-stream' });
  };
  await bytesAt(manifest.url, expectedArchive);
  for (const member of members) {
    const digest = manifest.workerFiles[member];
    assert.match(digest, /^[a-f0-9]{16}$/);
    await bytesAt('/api/core-worker/' + manifest.workerHash + '/' + member, digest);
  }
  assert.equal(workerIdentity.digest('hex').slice(0, 16), manifest.workerHash);
  routes.set('/api/core-info', { body: Buffer.from(JSON.stringify(manifest)), contentType: 'application/json' });
  return {
    async install(context) {
      await context.route(/\/api\/core-(?:info(?:\?|$)|archive\/|worker\/)/, async (route) => {
        const path = new URL(route.request().url()).pathname;
        const file = routes.get(path);
        assert.ok(file, 'unexpected core route ' + path);
        receipt.requests[path] = (receipt.requests[path] || 0) + 1;
        await route.fulfill(file);
      });
    },
    async verify(page) {
      assert.ok(receipt.requests[manifest.url] > 0, 'verified archive must reach this page');
      const observed = await page.evaluate(() => ({
        pinned: window._knCoreHash,
        workerHash: window._knCoreWorkerHash,
        native: typeof window.EJS_emulator?.gameManager?.Module?._kn_pre_tick === 'function',
      }));
      assert.equal(observed.pinned, manifest.hash);
      assert.equal(observed.workerHash, manifest.workerHash);
      assert.ok(observed.native);
      return { ...receipt, observed };
    },
  };
}

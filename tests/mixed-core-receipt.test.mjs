import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { prepareCoreReceipt } from './mixed-core-receipt.mjs';

const sha = (v) => createHash('sha256').update(v).digest('hex');

test('mixed-core verification requires the requested bytes to be served and actually pinned', async (t) => {
  const archive = Buffer.from('test core'),
    wasm = Buffer.from('worker'),
    js = Buffer.from('glue');
  const hash = sha(archive).slice(0, 16),
    workerHash = sha(Buffer.concat([archive, js, wasm])).slice(0, 16);
  const url = '/api/core-archive/' + hash;
  const files = new Map([
    [
      '/api/core-info',
      JSON.stringify({
        available: true,
        hash,
        workerHash,
        url,
        workerFiles: {
          'mupen64plus_next_libretro.wasm': sha(wasm).slice(0, 16),
          'mupen64plus_next_libretro.js': sha(js).slice(0, 16),
        },
      }),
    ],
    [url, archive],
    ['/api/core-worker/' + workerHash + '/mupen64plus_next_libretro.wasm', wasm],
    ['/api/core-worker/' + workerHash + '/mupen64plus_next_libretro.js', js],
  ]);
  const server = createServer((req, res) => {
    const bytes = files.get(req.url);
    res.writeHead(bytes ? 200 : 404);
    res.end(bytes);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const receipt = await prepareCoreReceipt(base, sha(archive));
  const page = { evaluate: async () => ({ pinned: hash, workerHash, native: true }) };
  await assert.rejects(receipt.verify(page), /verified archive/);
  let route;
  await receipt.install({
    route: (pattern, handler) => {
      assert.ok(pattern.test(base + url));
      route = handler;
    },
  });
  await route({
    request: () => ({ url: () => base + url }),
    fulfill: async ({ body }) => assert.equal(sha(body), sha(archive)),
  });
  assert.equal((await receipt.verify(page)).requests[url], 1);
  await assert.rejects(
    receipt.verify({ evaluate: async () => ({ pinned: hash, workerHash: 'different', native: true }) }),
  );
  const manifest = JSON.parse(files.get('/api/core-info'));
  files.set('/api/core-info', JSON.stringify({ ...manifest, workerFiles: {} }));
  await assert.rejects(prepareCoreReceipt(base, sha(archive)));
  files.set('/api/core-info', JSON.stringify(manifest));
  files.set(url, Buffer.from('different core'));
  await assert.rejects(prepareCoreReceipt(base, sha(archive)));
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { runDstMatch, type DstScenario } from './dst-harness.ts';

const CorpusSchema = z.object({
  seeds: z.array(
    z.object({
      seed: z.number().int(),
      scenario: z.enum([
        'packet_loss',
        'jitter',
        'disconnect_reconnect',
        'late_join',
        'dual_path_switch',
        'solo_to_2p',
        'departed_slot_seal',
      ]),
    }),
  ),
});

const HERE = fileURLToPath(new URL('./', import.meta.url));
const WORKER_FILE = resolve(HERE, 'dst-worker.ts');
const SCENARIOS: readonly DstScenario[] = [
  'packet_loss',
  'jitter',
  'disconnect_reconnect',
  'late_join',
  'dual_path_switch',
  'solo_to_2p',
  'departed_slot_seal',
];

interface WorkerReply {
  readonly passed: number;
  readonly failure: { readonly seed: number; readonly scenario: DstScenario; readonly reason: string | null } | null;
}

function runWorkerSlice(startIdx: number, endIdx: number, baseSeed: number, frames: number): Promise<WorkerReply> {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(WORKER_FILE, {
      workerData: { startIdx, endIdx, baseSeed, frames, scenarios: SCENARIOS },
    });
    worker.once('message', (msg: WorkerReply) => resolvePromise(msg));
    worker.once('error', rejectPromise);
    worker.once('exit', (code) => {
      if (code !== 0) rejectPromise(new Error(`DST worker exited with code ${code}`));
    });
  });
}

test('ADR D20 DST contract: >=10,000 deterministic matches (>=300 frames each) in <5s', async () => {
  const corpus = CorpusSchema.parse(JSON.parse(readFileSync(resolve(HERE, 'historical-corpus.json'), 'utf8')));

  const t0 = performance.now();
  let passed = 0;

  // 1. Always run fixed historical counterexample seed corpus first.
  for (const entry of corpus.seeds) {
    const res = runDstMatch(entry.seed, entry.scenario, { frames: 300 });
    assert.equal(res.ok, true, `Corpus seed ${entry.seed} (${entry.scenario}) failed: ${res.reason}`);
    passed += 1;
  }

  // 2. Shard remaining matches deterministically across background workers + warmed main thread.
  const targetMatches = 10_000;
  const remaining = targetMatches - passed;
  const workers = Math.max(1, Math.min(8, availableParallelism()));
  const chunkSize = Math.ceil(remaining / workers);
  const promises: Array<Promise<WorkerReply>> = [];
  let mainStart = targetMatches;
  let mainEnd = targetMatches;

  for (let w = 0; w < workers; w += 1) {
    const start = passed + w * chunkSize;
    const end = Math.min(targetMatches, start + chunkSize);
    if (start >= end) continue;
    if (w === workers - 1) {
      mainStart = start;
      mainEnd = end;
    } else {
      promises.push(runWorkerSlice(start, end, 20_000, 300));
    }
  }

  // Execute the final slice immediately on the already-parsed, JIT-warmed main thread.
  for (let idx = mainStart; idx < mainEnd; idx += 1) {
    const scenario = SCENARIOS[idx % SCENARIOS.length]!;
    const seed = 20_000 + idx;
    const res = runDstMatch(seed, scenario, { frames: 300 });
    assert.equal(res.ok, true, `DST seed ${seed} (${scenario}) failed: ${res.reason}`);
    passed += 1;
  }

  const replies = await Promise.all(promises);
  for (const reply of replies) {
    assert.equal(
      reply.failure,
      null,
      `DST seed ${reply.failure?.seed} (${reply.failure?.scenario}) failed: ${reply.failure?.reason}`,
    );
    passed += reply.passed;
  }

  const elapsedMs = performance.now() - t0;
  assert.equal(passed, targetMatches);
  assert.ok(elapsedMs < 5000, `DST suite took ${elapsedMs.toFixed(1)}ms, exceeding 5000ms D20 budget`);
  console.log(
    `DST passed ${passed}/${targetMatches} matches (>=300 frames each) in ${elapsedMs.toFixed(0)}ms using ${workers} workers.`,
  );
});

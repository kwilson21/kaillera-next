import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { SeededRng } from '../../web/netcode/local-fake-transport.ts';
import { runDstMatch, type DstScenario } from './dst-harness.ts';
import { MapElitesArchive, mutateGenome, seedInitialGenomes } from './map-elites-archive.ts';
import { formatCorpusEntry, minimizeFailingTrace } from './trace-minimizer.ts';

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

const BATCH_SIZE = 64;

interface WorkerFailure {
  readonly seed: number;
  readonly scenario: DstScenario;
  readonly reason: string | null;
  readonly playerCount?: 2 | 3 | 4 | undefined;
  readonly delay?: number | undefined;
  readonly lossRate?: number | undefined;
  readonly jitterFrames?: number | undefined;
  readonly baseLatencyFrames?: number | undefined;
  readonly directedProfile?: 'uniform' | 'micro_nudge' | 'burst_jitter' | undefined;
}

interface WorkerReply {
  readonly passed: number;
  readonly archiveCells: number;
  readonly failure: WorkerFailure | null;
}

interface MutableDstMatchOptions {
  playerCount?: 2 | 3 | 4;
  delay?: number;
  lossRate?: number;
  jitterFrames?: number;
  baseLatencyFrames?: number;
  directedProfile?: 'uniform' | 'micro_nudge' | 'burst_jitter';
  frames?: number;
}

function formatMinimizedFailure(f: WorkerFailure): string {
  const opts: MutableDstMatchOptions = {};
  if (f.playerCount !== undefined) opts.playerCount = f.playerCount;
  if (f.delay !== undefined) opts.delay = f.delay;
  if (f.lossRate !== undefined) opts.lossRate = f.lossRate;
  if (f.jitterFrames !== undefined) opts.jitterFrames = f.jitterFrames;
  if (f.baseLatencyFrames !== undefined) opts.baseLatencyFrames = f.baseLatencyFrames;
  if (f.directedProfile !== undefined) opts.directedProfile = f.directedProfile;
  const horizons = [60, 120, 180, 240, 300];
  let minimizedLen = 300;
  if (!runDstMatch(f.seed, f.scenario, { ...opts, frames: 300 }).ok) {
    const min = minimizeFailingTrace(
      horizons,
      (cand) => {
        const target = cand.length > 0 ? Math.max(...cand) : 30;
        return !runDstMatch(f.seed, f.scenario, { ...opts, frames: target }).ok;
      },
      (h) => String(h),
    );
    minimizedLen = min.minimized.length;
  }
  const entry = formatCorpusEntry(f.seed, f.scenario, f.reason ?? 'unknown', minimizedLen);
  return `DST seed ${f.seed} (${f.scenario}, ${f.playerCount ?? 2}p, delay=${f.delay ?? 2}, profile=${f.directedProfile ?? 'uniform'}) failed: ${f.reason} | corpus=${JSON.stringify(entry)}`;
}

function runWorkerPool(
  sab: SharedArrayBuffer,
  endIdx: number,
  baseSeed: number,
  frames: number,
  mapElitesStartIdx: number,
): Promise<WorkerReply> {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(WORKER_FILE, {
      workerData: { sab, endIdx, baseSeed, frames, batchSize: BATCH_SIZE, scenarios: SCENARIOS, mapElitesStartIdx },
    });
    worker.once('message', (msg: WorkerReply) => resolvePromise(msg));
    worker.once('error', rejectPromise);
    worker.once('exit', (code) => {
      if (code !== 0) rejectPromise(new Error(`DST worker exited with code ${code}`));
    });
  });
}

test('ADR D20 DST contract: >=10,000 deterministic matches (80% uniform + 20% MAP-Elites 2P-4P) in <5s', async () => {
  const corpus = CorpusSchema.parse(JSON.parse(readFileSync(resolve(HERE, 'historical-corpus.json'), 'utf8')));

  const t0 = performance.now();
  let passed = 0;

  // 1. Always run fixed historical counterexample seed corpus first.
  for (const entry of corpus.seeds) {
    const res = runDstMatch(entry.seed, entry.scenario, { frames: 300 });
    assert.equal(res.ok, true, `Corpus seed ${entry.seed} (${entry.scenario}) failed: ${res.reason}`);
    passed += 1;
  }

  // 2. Dynamic atomic work-stealing: 8,000 uniform + 2,000 MAP-Elites guided genomes.
  const targetMatches = 10_000;
  const mapElitesStartIdx = 8_000;
  const workers = Math.max(1, Math.min(8, availableParallelism()));
  const sab = new SharedArrayBuffer(8);
  const shared = new Int32Array(sab);
  Atomics.store(shared, 0, passed);
  Atomics.store(shared, 1, 0);

  const promises: Array<Promise<WorkerReply>> = [];
  for (let w = 0; w < workers - 1; w += 1) {
    promises.push(runWorkerPool(sab, targetMatches, 20_000, 300, mapElitesStartIdx));
  }

  const archive = new MapElitesArchive();
  const initialGenomes = seedInitialGenomes(70_000);
  const rng = new SeededRng(0x1f2e3d4c);

  // Execute stolen batches on the warmed main thread immediately while workers boot.
  while (Atomics.load(shared, 1) === 0) {
    const start = Atomics.add(shared, 0, BATCH_SIZE);
    if (start >= targetMatches) break;
    const end = Math.min(targetMatches, start + BATCH_SIZE);
    for (let idx = start; idx < end; idx += 1) {
      if (Atomics.load(shared, 1) !== 0) break;
      if (idx < mapElitesStartIdx) {
        const scenario = SCENARIOS[idx % SCENARIOS.length]!;
        const seed = 20_000 + idx;
        const res = runDstMatch(seed, scenario, { frames: 300 });
        if (!res.ok) {
          Atomics.store(shared, 1, 1);
          assert.fail(formatMinimizedFailure({ seed, scenario, reason: res.reason }));
        }
        passed += 1;
      } else {
        const parent = archive.pickParent(rng) ?? initialGenomes[idx % initialGenomes.length]!;
        const genome = mutateGenome(parent, rng, 20_000 + idx);
        const res = runDstMatch(genome.seed, genome.scenario, {
          frames: 300,
          playerCount: genome.playerCount,
          delay: genome.delay,
          lossRate: genome.lossRate,
          jitterFrames: genome.jitterFrames,
          baseLatencyFrames: genome.baseLatencyFrames,
          directedProfile: genome.directedProfile,
        });
        if (!res.ok) {
          Atomics.store(shared, 1, 1);
          assert.fail(
            formatMinimizedFailure({
              seed: genome.seed,
              scenario: genome.scenario,
              reason: res.reason,
              playerCount: genome.playerCount,
              delay: genome.delay,
              lossRate: genome.lossRate,
              jitterFrames: genome.jitterFrames,
              baseLatencyFrames: genome.baseLatencyFrames,
              directedProfile: genome.directedProfile,
            }),
          );
        }
        archive.record(genome, { maxRollbackDepth: res.maxRollbackDepth ?? 0, rollbacks: res.rollbacks });
        passed += 1;
      }
    }
  }

  const replies = await Promise.all(promises);
  let totalArchiveCells = archive.size();
  for (const reply of replies) {
    assert.equal(reply.failure, null, reply.failure ? formatMinimizedFailure(reply.failure) : '');
    passed += reply.passed;
    totalArchiveCells += reply.archiveCells;
  }

  const elapsedMs = performance.now() - t0;
  assert.equal(passed, targetMatches);
  assert.ok(elapsedMs < 5000, `DST suite took ${elapsedMs.toFixed(1)}ms, exceeding 5000ms D20 budget`);
  console.log(
    `DST passed ${passed}/${targetMatches} matches (80% uniform + 20% MAP-Elites, cells=${totalArchiveCells}) in ${elapsedMs.toFixed(0)}ms using ${workers} workers.`,
  );
});

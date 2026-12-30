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
import { MapElitesArchive, mutateGenome, seedInitialGenomes, type DstFaultGenome } from './map-elites-archive.ts';
import { formatCorpusEntry } from './trace-minimizer.ts';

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
      frames: z.number().int().positive().optional(),
      playerCount: z.union([z.literal(2), z.literal(3), z.literal(4)]).optional(),
      delay: z.number().int().min(0).optional(),
      lossRate: z.number().min(0).max(1).optional(),
      jitterFrames: z.number().int().min(0).optional(),
      baseLatencyFrames: z.number().int().min(0).optional(),
      directedProfile: z.enum(['uniform', 'micro_nudge', 'burst_jitter']).optional(),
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
const ISLAND_COUNT = 8;
const MATCHES_PER_ISLAND = 75;
const WORKER_TIMEOUT_MS = 15_000;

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
  readonly cellKeys: string[];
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
  const horizons = [30, 60, 120, 180, 240, 300];
  let minimizedFrames = 300;
  for (const h of horizons) {
    if (!runDstMatch(f.seed, f.scenario, { ...opts, frames: h }).ok) {
      minimizedFrames = h;
      break;
    }
  }
  const entry = formatCorpusEntry(f.seed, f.scenario, f.reason ?? 'unknown', minimizedFrames, {
    playerCount: f.playerCount,
    delay: f.delay,
    lossRate: f.lossRate,
    jitterFrames: f.jitterFrames,
    baseLatencyFrames: f.baseLatencyFrames,
    directedProfile: f.directedProfile,
  });
  return `DST seed ${f.seed} (${f.scenario}, ${f.playerCount ?? 2}p, delay=${f.delay ?? 2}, loss=${f.lossRate?.toFixed(4) ?? 'default'}, jitter=${f.jitterFrames ?? 'default'}, lat=${f.baseLatencyFrames ?? 'default'}, profile=${f.directedProfile ?? 'uniform'}) failed: ${f.reason} | corpus=${JSON.stringify(entry)}`;
}

interface WorkerHandle {
  readonly worker: Worker;
  readonly promise: Promise<WorkerReply>;
  cancel(): Promise<number>;
}

function spawnWorker(
  sab: SharedArrayBuffer,
  uniformEndIdx: number,
  totalIslands: number,
  matchesPerIsland: number,
  baseSeed: number,
  frames: number,
): WorkerHandle {
  const worker = new Worker(WORKER_FILE, {
    workerData: {
      sab,
      uniformEndIdx,
      totalIslands,
      matchesPerIsland,
      baseSeed,
      frames,
      batchSize: BATCH_SIZE,
      scenarios: SCENARIOS,
    },
  });
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<WorkerReply>((resolvePromise, rejectPromise) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      rejectPromise(new Error(`DST worker timed out after ${WORKER_TIMEOUT_MS}ms`));
    }, WORKER_TIMEOUT_MS);
    timer.unref?.();
    worker.once('message', (msg: WorkerReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(msg);
    });
    worker.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    worker.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new Error(`DST worker exited with code ${code} without posting a result`));
    });
  });
  return {
    worker,
    promise,
    cancel: () => {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      promise.catch(() => {});
      return worker.terminate();
    },
  };
}

test('ADR D20 DST contract: >=10,000 deterministic matches (94% uniform + 6% MAP-Elites 2P-4P) in <5s', async () => {
  const corpus = CorpusSchema.parse(JSON.parse(readFileSync(resolve(HERE, 'historical-corpus.json'), 'utf8')));

  const t0 = performance.now();
  let passed = 0;

  // Spawn workers BEFORE running the serial corpus so worker TypeScript bootstrap overlaps with corpus checks.
  const baseSeed = 20_000;
  const uniformEndIdx = 9_400;
  const targetMatches = uniformEndIdx + ISLAND_COUNT * MATCHES_PER_ISLAND;
  const workers = Math.max(1, Math.min(8, availableParallelism()));
  const sab = new SharedArrayBuffer(12);
  const shared = new Int32Array(sab);
  Atomics.store(shared, 0, corpus.seeds.length);
  Atomics.store(shared, 1, 0);
  Atomics.store(shared, 2, 0);

  const handles: WorkerHandle[] = [];
  const allCellKeys = new Set<string>();
  let mainFailure: WorkerFailure | null = null;

  try {
    for (let w = 0; w < workers - 1; w += 1) {
      handles.push(spawnWorker(sab, uniformEndIdx, ISLAND_COUNT, MATCHES_PER_ISLAND, baseSeed, 300));
    }

    // 1. Always verify fixed historical counterexample seed corpus first on main thread.
    for (const entry of corpus.seeds) {
      const cOpts: MutableDstMatchOptions = { frames: entry.frames ?? 300 };
      if (entry.playerCount !== undefined) cOpts.playerCount = entry.playerCount;
      if (entry.delay !== undefined) cOpts.delay = entry.delay;
      if (entry.lossRate !== undefined) cOpts.lossRate = entry.lossRate;
      if (entry.jitterFrames !== undefined) cOpts.jitterFrames = entry.jitterFrames;
      if (entry.baseLatencyFrames !== undefined) cOpts.baseLatencyFrames = entry.baseLatencyFrames;
      if (entry.directedProfile !== undefined) cOpts.directedProfile = entry.directedProfile;
      const res = runDstMatch(entry.seed, entry.scenario, cOpts);
      if (!res.ok) {
        Atomics.store(shared, 1, 1);
        assert.equal(res.ok, true, `Corpus seed ${entry.seed} (${entry.scenario}) failed: ${res.reason}`);
      }
      passed += 1;
    }
    // Phase 1 (LPT) on main thread: fixed deterministic MAP-Elites islands first so uniform batches backfill.
    while (!mainFailure && Atomics.load(shared, 1) === 0) {
      const islandId = Atomics.add(shared, 2, 1);
      if (islandId >= ISLAND_COUNT) break;
      const islandSeedBase = baseSeed + uniformEndIdx + islandId * MATCHES_PER_ISLAND;
      const rng = new SeededRng((baseSeed ^ Math.imul(islandId + 1, 0x9e3779b1)) >>> 0);
      const archive = new MapElitesArchive();
      const initialGenomes = seedInitialGenomes(islandSeedBase + 50_000);

      for (let k = 0; k < MATCHES_PER_ISLAND; k += 1) {
        if (Atomics.load(shared, 1) !== 0) break;
        const genome: DstFaultGenome =
          k < initialGenomes.length
            ? initialGenomes[k]!
            : mutateGenome(
                archive.pickParent(rng) ?? initialGenomes[k % initialGenomes.length]!,
                rng,
                islandSeedBase + k,
              );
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
          mainFailure = {
            seed: genome.seed,
            scenario: genome.scenario,
            reason: res.reason,
            playerCount: genome.playerCount,
            delay: genome.delay,
            lossRate: genome.lossRate,
            jitterFrames: genome.jitterFrames,
            baseLatencyFrames: genome.baseLatencyFrames,
            directedProfile: genome.directedProfile,
          };
          break;
        }
        archive.record(genome, { maxRollbackDepth: res.maxRollbackDepth ?? 0, rollbacks: res.rollbacks });
        passed += 1;
      }
      for (const key of archive.cellKeyList()) allCellKeys.add(key);
    }

    // Phase 2 (LPT backfill) on main thread: uniform sweep batches.
    while (!mainFailure && Atomics.load(shared, 1) === 0) {
      const start = Atomics.add(shared, 0, BATCH_SIZE);
      if (start >= uniformEndIdx) break;
      const end = Math.min(uniformEndIdx, start + BATCH_SIZE);
      for (let idx = start; idx < end; idx += 1) {
        if (Atomics.load(shared, 1) !== 0) break;
        const scenario = SCENARIOS[idx % SCENARIOS.length]!;
        const seed = baseSeed + idx;
        const res = runDstMatch(seed, scenario, { frames: 300 });
        if (!res.ok) {
          Atomics.store(shared, 1, 1);
          mainFailure = { seed, scenario, reason: res.reason };
          break;
        }
        passed += 1;
      }
    }

    if (mainFailure) {
      assert.fail(formatMinimizedFailure(mainFailure));
    }

    const replies = await Promise.all(handles.map((h) => h.promise));
    for (const reply of replies) {
      assert.equal(reply.failure, null, reply.failure ? formatMinimizedFailure(reply.failure) : '');
      passed += reply.passed;
      for (const key of reply.cellKeys) allCellKeys.add(key);
    }
  } finally {
    await Promise.allSettled(handles.map((h) => h.cancel()));
  }

  const elapsedMs = performance.now() - t0;
  assert.equal(passed, targetMatches);
  assert.ok(elapsedMs < 5000, `DST suite took ${elapsedMs.toFixed(1)}ms, exceeding 5000ms D20 budget`);
  console.log(
    `DST passed ${passed}/${targetMatches} matches (94% uniform + 6% MAP-Elites, uniqueCells=${allCellKeys.size}) in ${elapsedMs.toFixed(0)}ms using ${workers} workers.`,
  );
});

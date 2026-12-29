import { parentPort, workerData } from 'node:worker_threads';
import { SeededRng } from '../../web/netcode/local-fake-transport.ts';
import { runDstMatch, type DstScenario } from './dst-harness.ts';
import { MapElitesArchive, mutateGenome, seedInitialGenomes } from './map-elites-archive.ts';

const VALID_SCENARIOS = new Set<string>([
  'packet_loss',
  'jitter',
  'disconnect_reconnect',
  'late_join',
  'dual_path_switch',
  'solo_to_2p',
  'departed_slot_seal',
]);

interface DstWorkerJob {
  readonly sab: SharedArrayBuffer;
  readonly endIdx: number;
  readonly baseSeed: number;
  readonly frames: number;
  readonly batchSize: number;
  readonly scenarios: readonly DstScenario[];
  readonly mapElitesStartIdx: number;
}

function isDstScenario(value: string): value is DstScenario {
  return VALID_SCENARIOS.has(value);
}

function readWorkerJob(): DstWorkerJob {
  const raw = workerData;
  if (typeof raw !== 'object' || raw === null) throw new TypeError('Invalid DST worker job');
  if (!('sab' in raw) || !(raw.sab instanceof SharedArrayBuffer) || raw.sab.byteLength < 8) {
    throw new TypeError('Invalid DST SharedArrayBuffer');
  }
  if (!('endIdx' in raw) || typeof raw.endIdx !== 'number' || !Number.isInteger(raw.endIdx) || raw.endIdx < 0) {
    throw new TypeError('Invalid endIdx');
  }
  if (!('baseSeed' in raw) || typeof raw.baseSeed !== 'number' || !Number.isInteger(raw.baseSeed)) {
    throw new TypeError('Invalid baseSeed');
  }
  if (!('frames' in raw) || typeof raw.frames !== 'number' || !Number.isInteger(raw.frames) || raw.frames < 1) {
    throw new TypeError('Invalid frames');
  }
  if (
    !('batchSize' in raw) ||
    typeof raw.batchSize !== 'number' ||
    !Number.isInteger(raw.batchSize) ||
    raw.batchSize < 1
  ) {
    throw new TypeError('Invalid batchSize');
  }
  if (!('scenarios' in raw) || !Array.isArray(raw.scenarios) || raw.scenarios.length === 0) {
    throw new TypeError('Invalid scenarios');
  }
  const mapElitesStartIdx =
    'mapElitesStartIdx' in raw && typeof raw.mapElitesStartIdx === 'number' && Number.isInteger(raw.mapElitesStartIdx)
      ? raw.mapElitesStartIdx
      : raw.endIdx;
  const scenarios: DstScenario[] = [];
  for (const item of raw.scenarios) {
    if (typeof item !== 'string' || !isDstScenario(item)) throw new TypeError('Invalid scenario entry');
    scenarios.push(item);
  }
  return {
    sab: raw.sab,
    endIdx: raw.endIdx,
    baseSeed: raw.baseSeed,
    frames: raw.frames,
    batchSize: raw.batchSize,
    scenarios,
    mapElitesStartIdx,
  };
}

const job = readWorkerJob();
const shared = new Int32Array(job.sab);
const archive = new MapElitesArchive();
const initialGenomes = seedInitialGenomes(job.baseSeed + 50_000);
const rng = new SeededRng(job.baseSeed ^ 0x2f6e2b1);
let passed = 0;
let failure: {
  readonly seed: number;
  readonly scenario: DstScenario;
  readonly reason: string | null;
  readonly playerCount?: 2 | 3 | 4 | undefined;
  readonly delay?: number | undefined;
  readonly lossRate?: number | undefined;
  readonly jitterFrames?: number | undefined;
  readonly baseLatencyFrames?: number | undefined;
  readonly directedProfile?: 'uniform' | 'micro_nudge' | 'burst_jitter' | undefined;
} | null = null;

while (Atomics.load(shared, 1) === 0) {
  const start = Atomics.add(shared, 0, job.batchSize);
  if (start >= job.endIdx) break;
  const end = Math.min(job.endIdx, start + job.batchSize);
  for (let i = start; i < end; i += 1) {
    if (Atomics.load(shared, 1) !== 0) break;
    const isGuided = i >= job.mapElitesStartIdx;
    if (!isGuided) {
      const scenario = job.scenarios[i % job.scenarios.length]!;
      const seed = job.baseSeed + i;
      const res = runDstMatch(seed, scenario, { frames: job.frames });
      if (!res.ok) {
        Atomics.store(shared, 1, 1);
        failure = { seed, scenario, reason: res.reason };
        break;
      }
      passed += 1;
    } else {
      const parent = archive.pickParent(rng) ?? initialGenomes[i % initialGenomes.length]!;
      const genome = mutateGenome(parent, rng, job.baseSeed + i);
      const res = runDstMatch(genome.seed, genome.scenario, {
        frames: job.frames,
        playerCount: genome.playerCount,
        delay: genome.delay,
        lossRate: genome.lossRate,
        jitterFrames: genome.jitterFrames,
        baseLatencyFrames: genome.baseLatencyFrames,
        directedProfile: genome.directedProfile,
      });
      if (!res.ok) {
        Atomics.store(shared, 1, 1);
        failure = {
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
  }
  if (failure) break;
}

parentPort?.postMessage({ passed, failure, archiveCells: archive.size() });

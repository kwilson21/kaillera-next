import { parentPort, workerData } from 'node:worker_threads';
import { SeededRng } from '../../web/netcode/local-fake-transport.ts';
import { runDstMatch, type DstScenario } from './dst-harness.ts';
import { MapElitesArchive, mutateGenome, seedInitialGenomes, type DstFaultGenome } from './map-elites-archive.ts';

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
  readonly uniformEndIdx: number;
  readonly totalIslands: number;
  readonly matchesPerIsland: number;
  readonly baseSeed: number;
  readonly frames: number;
  readonly batchSize: number;
  readonly scenarios: readonly DstScenario[];
}

export interface DstWorkerFailure {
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

function isDstScenario(value: string): value is DstScenario {
  return VALID_SCENARIOS.has(value);
}

function readWorkerJob(): DstWorkerJob {
  const raw = workerData;
  if (typeof raw !== 'object' || raw === null) throw new TypeError('Invalid DST worker job');
  if (!('sab' in raw) || !(raw.sab instanceof SharedArrayBuffer) || raw.sab.byteLength < 12) {
    throw new TypeError('Invalid DST SharedArrayBuffer');
  }
  if (
    !('uniformEndIdx' in raw) ||
    typeof raw.uniformEndIdx !== 'number' ||
    !Number.isInteger(raw.uniformEndIdx) ||
    raw.uniformEndIdx < 0
  ) {
    throw new TypeError('Invalid uniformEndIdx');
  }
  if (
    !('totalIslands' in raw) ||
    typeof raw.totalIslands !== 'number' ||
    !Number.isInteger(raw.totalIslands) ||
    raw.totalIslands < 0
  ) {
    throw new TypeError('Invalid totalIslands');
  }
  if (
    !('matchesPerIsland' in raw) ||
    typeof raw.matchesPerIsland !== 'number' ||
    !Number.isInteger(raw.matchesPerIsland) ||
    raw.matchesPerIsland < 0
  ) {
    throw new TypeError('Invalid matchesPerIsland');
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
  const scenarios: DstScenario[] = [];
  for (const item of raw.scenarios) {
    if (typeof item !== 'string' || !isDstScenario(item)) throw new TypeError('Invalid scenario entry');
    scenarios.push(item);
  }
  return {
    sab: raw.sab,
    uniformEndIdx: raw.uniformEndIdx,
    totalIslands: raw.totalIslands,
    matchesPerIsland: raw.matchesPerIsland,
    baseSeed: raw.baseSeed,
    frames: raw.frames,
    batchSize: raw.batchSize,
    scenarios,
  };
}

function runGenome(genome: DstFaultGenome, frames: number) {
  return runDstMatch(genome.seed, genome.scenario, {
    frames,
    playerCount: genome.playerCount,
    delay: genome.delay,
    lossRate: genome.lossRate,
    jitterFrames: genome.jitterFrames,
    baseLatencyFrames: genome.baseLatencyFrames,
    directedProfile: genome.directedProfile,
  });
}

const job = readWorkerJob();
const shared = new Int32Array(job.sab);
const allCellKeys = new Set<string>();
let passed = 0;
let failure: DstWorkerFailure | null = null;

// Phase 1 (LPT): Fixed deterministic MAP-Elites islands first (schedule- and core-count-independent).
while (Atomics.load(shared, 1) === 0) {
  const islandId = Atomics.add(shared, 2, 1);
  if (islandId >= job.totalIslands) break;
  const islandSeedBase = job.baseSeed + job.uniformEndIdx + islandId * job.matchesPerIsland;
  const rng = new SeededRng((job.baseSeed ^ Math.imul(islandId + 1, 0x9e3779b1)) >>> 0);
  const archive = new MapElitesArchive();
  const initialGenomes = seedInitialGenomes(islandSeedBase + 50_000);

  for (let k = 0; k < job.matchesPerIsland; k += 1) {
    if (Atomics.load(shared, 1) !== 0) break;
    const genome: DstFaultGenome =
      k < initialGenomes.length
        ? initialGenomes[k]!
        : mutateGenome(archive.pickParent(rng) ?? initialGenomes[k % initialGenomes.length]!, rng, islandSeedBase + k);
    const res = runGenome(genome, job.frames);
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
  for (const key of archive.cellKeyList()) allCellKeys.add(key);
}

// Phase 2 (LPT backfill): Uniform sweep (pure function of index — core-count independent).
while (!failure && Atomics.load(shared, 1) === 0) {
  const start = Atomics.add(shared, 0, job.batchSize);
  if (start >= job.uniformEndIdx) break;
  const end = Math.min(job.uniformEndIdx, start + job.batchSize);
  for (let i = start; i < end; i += 1) {
    if (Atomics.load(shared, 1) !== 0) break;
    const scenario = job.scenarios[i % job.scenarios.length]!;
    const seed = job.baseSeed + i;
    const res = runDstMatch(seed, scenario, { frames: job.frames });
    if (!res.ok) {
      Atomics.store(shared, 1, 1);
      failure = { seed, scenario, reason: res.reason };
      break;
    }
    passed += 1;
  }
  if (failure) break;
}

parentPort?.postMessage({ passed, failure, cellKeys: [...allCellKeys] });

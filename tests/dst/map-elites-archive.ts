import { SeededRng } from '../../web/netcode/local-fake-transport.ts';
import type { DstScenario } from './dst-harness.ts';

export type DirectedProfile = 'uniform' | 'micro_nudge' | 'burst_jitter';

export interface DstFaultGenome {
  readonly seed: number;
  readonly scenario: DstScenario;
  readonly playerCount: 2 | 3 | 4;
  readonly delay: number;
  readonly lossRate: number;
  readonly jitterFrames: number;
  readonly baseLatencyFrames: number;
  readonly directedProfile: DirectedProfile;
}

export interface DstCellMetrics {
  readonly maxRollbackDepth: number;
  readonly rollbacks: number;
}

export interface ArchiveEntry {
  readonly cellKey: string;
  readonly genome: DstFaultGenome;
  readonly fitness: number;
  readonly maxRollbackDepth: number;
  readonly rollbacks: number;
}

const SCENARIOS: readonly DstScenario[] = [
  'packet_loss',
  'jitter',
  'disconnect_reconnect',
  'late_join',
  'dual_path_switch',
  'solo_to_2p',
  'departed_slot_seal',
];

const PROFILES: readonly DirectedProfile[] = ['uniform', 'micro_nudge', 'burst_jitter'];

function cellKeyFor(genome: DstFaultGenome, metrics: DstCellMetrics): string {
  const depthBucket = metrics.maxRollbackDepth >= 6 ? 'deep' : metrics.maxRollbackDepth >= 3 ? 'mid' : 'shallow';
  const rbBucket = metrics.rollbacks >= 40 ? 'high' : metrics.rollbacks >= 10 ? 'med' : 'low';
  return `${genome.playerCount}p:${genome.scenario}:${depthBucket}:${rbBucket}`;
}

function fitnessOf(genome: DstFaultGenome, metrics: DstCellMetrics): number {
  return (
    metrics.maxRollbackDepth * 100 + metrics.rollbacks + genome.playerCount * 10 + Math.round(genome.lossRate * 100)
  );
}

/**
 * Deterministic MAP-Elites behavioral archive partitioning DST fault genomes across
 * (playerCount, scenario, maxRollbackDepthBucket, rollbackCountBucket) to steer fuzzing
 * into rare multi-peer and deep-rollback corner cases inside the <5s D20 budget.
 */
export class MapElitesArchive {
  private readonly cells = new Map<string, ArchiveEntry>();
  private readonly cellKeys: string[] = [];

  size(): number {
    return this.cells.size;
  }

  entries(): ArchiveEntry[] {
    return [...this.cells.values()];
  }

  cellKeyList(): string[] {
    return [...this.cellKeys];
  }

  record(genome: DstFaultGenome, metrics: DstCellMetrics): boolean {
    const key = cellKeyFor(genome, metrics);
    const fitness = fitnessOf(genome, metrics);
    const existing = this.cells.get(key);
    if (existing && existing.fitness >= fitness) return false;
    if (!existing) this.cellKeys.push(key);
    this.cells.set(key, {
      cellKey: key,
      genome,
      fitness,
      maxRollbackDepth: metrics.maxRollbackDepth,
      rollbacks: metrics.rollbacks,
    });
    return true;
  }

  pickParent(rng: SeededRng): DstFaultGenome | null {
    if (this.cellKeys.length === 0) return null;
    const key = this.cellKeys[rng.nextInt(this.cellKeys.length)]!;
    return this.cells.get(key)?.genome ?? null;
  }
}

export function seedInitialGenomes(baseSeed: number): DstFaultGenome[] {
  const seeds: DstFaultGenome[] = [];
  for (let i = 0; i < SCENARIOS.length; i += 1) {
    const scenario = SCENARIOS[i]!;
    const playerCount: 2 | 3 | 4 =
      scenario === 'departed_slot_seal' ? 3 : scenario === 'packet_loss' || scenario === 'jitter' ? 4 : 2;
    seeds.push({
      seed: baseSeed + i * 31,
      scenario,
      playerCount,
      delay: scenario === 'solo_to_2p' ? 0 : 1 + (i % 4),
      lossRate: scenario === 'packet_loss' ? 0.06 : 0.02,
      jitterFrames: scenario === 'jitter' ? 3 : 1,
      baseLatencyFrames: 1 + (i % 2),
      directedProfile: PROFILES[i % PROFILES.length]!,
    });
  }
  return seeds;
}

export function mutateGenome(parent: DstFaultGenome, rng: SeededRng, nextSeed: number): DstFaultGenome {
  const scenario = (rng.nextUint32() & 3) === 0 ? SCENARIOS[rng.nextInt(SCENARIOS.length)]! : parent.scenario;
  let playerCount: 2 | 3 | 4 = parent.playerCount;
  if ((rng.nextUint32() & 3) === 0) {
    const pick = rng.nextInt(3);
    playerCount = pick === 0 ? 2 : pick === 1 ? 3 : 4;
  }
  if (scenario === 'departed_slot_seal' && playerCount < 3) playerCount = 3;
  if ((scenario === 'dual_path_switch' || scenario === 'solo_to_2p') && playerCount !== 2) playerCount = 2;
  if (scenario === 'late_join' && playerCount >= 4) playerCount = 3;

  const delay = scenario === 'solo_to_2p' ? 0 : Math.max(1, Math.min(6, parent.delay + rng.nextInt(3) - 1));
  const lossRate = Math.max(0, Math.min(0.08, parent.lossRate + (rng.nextFloat() - 0.5) * 0.04));
  const jitterFrames = Math.max(0, Math.min(5, parent.jitterFrames + rng.nextInt(3) - 1));
  const baseLatencyFrames = Math.max(1, Math.min(3, parent.baseLatencyFrames + rng.nextInt(3) - 1));
  const directedProfile =
    (rng.nextUint32() & 3) === 0 ? PROFILES[rng.nextInt(PROFILES.length)]! : parent.directedProfile;

  return { seed: nextSeed, scenario, playerCount, delay, lossRate, jitterFrames, baseLatencyFrames, directedProfile };
}

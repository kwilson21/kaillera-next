import { parentPort, workerData } from 'node:worker_threads';
import { z } from 'zod';
import { runDstMatch, type DstScenario } from './dst-harness.ts';

const ScenarioSchema = z.enum([
  'packet_loss',
  'jitter',
  'disconnect_reconnect',
  'late_join',
  'dual_path_switch',
  'solo_to_2p',
  'departed_slot_seal',
]);

const WorkerJobSchema = z.object({
  startIdx: z.number().int().min(0),
  endIdx: z.number().int().min(0),
  baseSeed: z.number().int(),
  frames: z.number().int().min(1),
  scenarios: z.array(ScenarioSchema).min(1),
});

const job = WorkerJobSchema.parse(workerData);
let passed = 0;
let failure: { readonly seed: number; readonly scenario: DstScenario; readonly reason: string | null } | null = null;

for (let i = job.startIdx; i < job.endIdx; i += 1) {
  const scenario = job.scenarios[i % job.scenarios.length]!;
  const seed = job.baseSeed + i;
  const res = runDstMatch(seed, scenario, { frames: job.frames });
  if (!res.ok) {
    failure = { seed, scenario, reason: res.reason };
    break;
  }
  passed += 1;
}

parentPort?.postMessage({ passed, failure });

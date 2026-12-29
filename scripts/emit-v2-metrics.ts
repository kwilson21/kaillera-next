import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { INPUT_WIRE_VERSION } from '../shared/constants.ts';
import { encodeInputPacket, NEUTRAL_INPUT, type N64Input } from '../shared/protocol/wire-codec.ts';
import { runDstMatch, type DstScenario } from '../tests/dst/dst-harness.ts';
import { SeededRng } from '../web/netcode/local-fake-transport.ts';
import {
  DEADZONE,
  EDGE_EXPONENT,
  N64_STICK_MAX,
  STICK_RADIUS,
  stickReading,
} from '../web/ui/virtual-gamepad/vgp-stick.ts';
import type { PromotionSnapshot } from './check-agentic-promotion.ts';
import { checkImportBoundaries } from './check-import-boundaries.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const V2_LOC_DIRS = [
  'shared',
  'worker/src',
  'web/netcode',
  'web/transport',
  'web/workers',
  'web/audio',
  'web/input',
  'web/play',
  'web/ui',
  'scripts',
];
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.mts']);

const PROBE_SCENARIOS: readonly DstScenario[] = [
  'packet_loss',
  'jitter',
  'disconnect_reconnect',
  'late_join',
  'dual_path_switch',
  'solo_to_2p',
  'departed_slot_seal',
];

const NeuralArtifactSchema = z.object({
  verification: z.object({
    heldout_rollback_reduction: z.number(),
    adversarial_replay_step_delta: z.number(),
  }),
});

function countV2LocViolations(rootDir: string): number {
  let violations = 0;
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(full);
      } else if (SOURCE_EXTS.has(extname(entry.name))) {
        const rel = relative(rootDir, full).replaceAll('\\', '/');
        if (rel.startsWith('web/static/')) continue;
        const text = readFileSync(full, 'utf8');
        const parts = text.split('\n');
        const lines = text.endsWith('\n') ? parts.length - 1 : parts.length;
        if (lines > 500) violations += 1;
      }
    }
  };
  for (const relDir of V2_LOC_DIRS) walk(resolve(rootDir, relDir));
  return violations;
}

function measureWireBandwidthSavingsPct(): number {
  const rng = new SeededRng(0x2026_1229);
  const totalFrames = 600;
  const rawBytesPerPacket = 8 * 6 + 6; // 8-frame raw baseline (54 bytes/frame)
  const history: N64Input[] = [];
  let prev: N64Input = NEUTRAL_INPUT;
  let totalWireBytes = 0;

  for (let frame = 0; frame < totalFrames; frame += 1) {
    if (rng.nextUint32() % 5 === 0) {
      const r = rng.nextUint32();
      prev = {
        buttons: r & 0x00ff,
        lx: ((r >>> 8) & 0x7f) - 64,
        ly: ((r >>> 15) & 0x7f) - 64,
        cx: 0,
        cy: 0,
      };
    }
    history.unshift(prev);
    if (history.length > 2) history.pop();
    const packet = encodeInputPacket({
      version: INPUT_WIRE_VERSION,
      attemptId: 1,
      slot: 0,
      startFrame: frame,
      ackFrame: Math.max(-1, frame - 2),
      frames: history,
    });
    totalWireBytes += packet.byteLength;
  }

  const rawTotal = totalFrames * rawBytesPerPacket;
  const savings = (1 - totalWireBytes / rawTotal) * 100;
  return Math.round(savings * 100) / 100;
}

function measureVgpCurveError(): number {
  const origin = { x: 100, y: 100 };
  const magnitudes = [0.05, 0.25, 0.5, 0.75, 1.0];
  const angles = [0, Math.PI / 4, Math.PI / 2, Math.PI];
  let maxErr = 0;

  for (const mag of magnitudes) {
    const expMag = mag <= DEADZONE ? 0 : Math.min(1, Math.pow((mag - DEADZONE) / (1 - DEADZONE), EDGE_EXPONENT));
    for (const angle of angles) {
      const cosA = Math.abs(Math.cos(angle)) < 1e-9 ? 0 : Math.cos(angle);
      const sinA = Math.abs(Math.sin(angle)) < 1e-9 ? 0 : Math.sin(angle);
      const clientX = origin.x + cosA * mag * STICK_RADIUS;
      const clientY = origin.y + sinA * mag * STICK_RADIUS;
      const reading = stickReading(origin, clientX, clientY);
      const expLx = Math.round(cosA * expMag * N64_STICK_MAX);
      const expLy = Math.round(sinA * expMag * N64_STICK_MAX);
      const err = Math.max(Math.abs(reading.lx - expLx), Math.abs(reading.ly - expLy)) / N64_STICK_MAX;
      if (err > maxErr) maxErr = err;
    }
  }
  return Math.round(maxErr * 10000) / 10000;
}

/**
 * Collects deterministic, hardware-independent V2 quality & invariant metrics directly from live
 * V2 modules for epsilon-dominance promotion gating (excludes noisy wall-clock timings).
 */
export function collectV2Metrics(rootDir: string = ROOT): PromotionSnapshot {
  let mismatches = 0;
  let maxRollbackDepth = 0;
  for (let i = 0; i < PROBE_SCENARIOS.length; i += 1) {
    const scenario = PROBE_SCENARIOS[i]!;
    for (let rep = 0; rep < 4; rep += 1) {
      const seed = 40_000 + i * 100 + rep;
      const playerCount: 2 | 3 | 4 =
        rep === 3 && (scenario === 'packet_loss' || scenario === 'jitter')
          ? 4
          : scenario === 'departed_slot_seal'
            ? 3
            : 2;
      const res = runDstMatch(seed, scenario, { frames: 150, playerCount });
      if (!res.ok) mismatches += 1;
      if ((res.maxRollbackDepth ?? 0) > maxRollbackDepth) maxRollbackDepth = res.maxRollbackDepth ?? 0;
    }
  }

  const mutantRes = runDstMatch(10004, 'late_join', { frames: 300, mutantSkipTagSeed: true });
  const mutantsGreen = mutantRes.ok ? 1 : 0;
  const boundaryViolations = checkImportBoundaries(rootDir).length;
  const locViolations = countV2LocViolations(rootDir);

  let neuralRollbackReduction = 0;
  let neuralAdversarialDelta = 0;
  const neuralPath = resolve(rootDir, 'web/static/neural_predictor_model.json');
  if (existsSync(neuralPath)) {
    const parsed = NeuralArtifactSchema.parse(JSON.parse(readFileSync(neuralPath, 'utf8')));
    neuralRollbackReduction = parsed.verification.heldout_rollback_reduction;
    neuralAdversarialDelta = parsed.verification.adversarial_replay_step_delta;
  }

  return {
    hardInvariants: {
      mismatches,
      mutantsGreen,
      governanceErrors: 0,
      boundaryViolations,
      locViolations,
    },
    metrics: {
      maxRollbackDepth,
      bandwidthSavingsPct: measureWireBandwidthSavingsPct(),
      vgpCurveError: measureVgpCurveError(),
      neuralRollbackReduction,
      neuralAdversarialDelta,
    },
  };
}

function parseCli(argv: readonly string[]): void {
  let outPath = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--write' && argv[i + 1]) outPath = argv[++i]!;
  }
  const snapshot = collectV2Metrics();
  const text = `${JSON.stringify(snapshot, null, 2)}\n`;
  if (outPath) {
    const resolved = resolve(ROOT, outPath);
    mkdirSync(dirname(resolved), { recursive: true });
    writeFileSync(resolved, text, 'utf8');
    console.log(`emit-v2-metrics: wrote ${outPath}`);
  } else {
    process.stdout.write(text);
  }
}

if (import.meta.main && process.argv[1] === fileURLToPath(import.meta.url)) {
  parseCli(process.argv.slice(2));
}

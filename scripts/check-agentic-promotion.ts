import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { buildImpactGraph, type ImpactGraph } from './impact-rules.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const V2_PREFIXES = [
  'core/',
  'shared/',
  'web/netcode/',
  'web/workers/',
  'web/transport/',
  'web/input/',
  'web/audio/',
  'web/play/',
  'web/ui/',
  'worker/',
  'tools/training/',
  'scripts/',
];

const REVERT_SUBJECT_RE = /\b(revert|undo|back out|restore\b.*\b(prev|old|floating|original|exact))\b/i;

export interface HardInvariants {
  readonly mismatches: number;
  readonly mutantsGreen: number;
  readonly governanceErrors: number;
  readonly boundaryViolations: number;
  readonly locViolations: number;
}

export interface MetricTolerance {
  readonly key: string;
  readonly direction: 1 | -1; // +1 higher is better, -1 lower is better
  readonly epsilon: number;
}

export const V2_PROMOTION_TOLERANCES: readonly MetricTolerance[] = [
  { key: 'dstRuntimeMs', direction: -1, epsilon: 250 },
  { key: 'maxRollbackDepth', direction: -1, epsilon: 0 },
  { key: 'bandwidthSavingsPct', direction: 1, epsilon: 0.5 },
  { key: 'vgpCurveError', direction: -1, epsilon: 0.01 },
  { key: 'vgpLatencyMs', direction: -1, epsilon: 0.5 },
  { key: 'neuralRollbackReduction', direction: 1, epsilon: 0.002 },
  { key: 'neuralAdversarialDelta', direction: -1, epsilon: 0.002 },
];

export interface PromotionMetrics {
  readonly dstRuntimeMs?: number | undefined;
  readonly maxRollbackDepth?: number | undefined;
  readonly bandwidthSavingsPct?: number | undefined;
  readonly vgpCurveError?: number | undefined;
  readonly vgpLatencyMs?: number | undefined;
  readonly neuralRollbackReduction?: number | undefined;
  readonly neuralAdversarialDelta?: number | undefined;
}

export interface PromotionSnapshot {
  readonly hardInvariants: HardInvariants;
  readonly metrics: PromotionMetrics;
}

export interface PromotionOptions {
  readonly tolerances?: readonly MetricTolerance[] | undefined;
  readonly mutantIgnoreSoftRegression?: boolean | undefined;
}

export interface PromotionResult {
  readonly approved: boolean;
  readonly hardFailures: string[];
  readonly regressions: string[];
  readonly improvements: string[];
}

export interface RecentCommitRecord {
  readonly sha: string;
  readonly timestampSec: number;
  readonly subject: string;
  readonly files: readonly string[];
}

export interface TabuViolation {
  readonly file: string;
  readonly reason: string;
}

export interface OrphanViolation {
  readonly file: string;
  readonly reason: string;
}

export interface TabuOptions {
  readonly windowHours?: number | undefined;
  readonly burstThreshold?: number | undefined;
  readonly overrideReason?: string | undefined;
  readonly graph?: ImpactGraph | undefined;
  readonly mutantDisableTabuGuard?: boolean | undefined;
}

export interface OrphanOptions {
  readonly overrideReason?: string | undefined;
  readonly mutantDisableOrphanCheck?: boolean | undefined;
}

const V2_TS_MODULE_RE =
  /^(?:shared|worker\/src|scripts|web\/(?:netcode|transport|workers|audio|input|demo|play|lobby|join|landing|site|admin|streaming|ui))\/.+\.ts$/;

interface DiffStatusResult {
  readonly allFiles: string[];
  readonly addedFiles: string[];
}

function getMetricValue(metrics: PromotionMetrics, key: string): number | undefined {
  switch (key) {
    case 'dstRuntimeMs':
      return metrics.dstRuntimeMs;
    case 'maxRollbackDepth':
      return metrics.maxRollbackDepth;
    case 'bandwidthSavingsPct':
      return metrics.bandwidthSavingsPct;
    case 'vgpCurveError':
      return metrics.vgpCurveError;
    case 'vgpLatencyMs':
      return metrics.vgpLatencyMs;
    case 'neuralRollbackReduction':
      return metrics.neuralRollbackReduction;
    case 'neuralAdversarialDelta':
      return metrics.neuralAdversarialDelta;
    default:
      return undefined;
  }
}

/**
 * Feasible-first lexicographic + epsilon-dominance promotion gate.
 * Rejects any hard invariant breach immediately, then blocks secondary metric regressions > epsilon.
 */
export function evaluateMonotonePromotion(
  baseline: PromotionSnapshot,
  candidate: PromotionSnapshot,
  options: PromotionOptions = {},
): PromotionResult {
  const hardFailures: string[] = [];
  const inv = candidate.hardInvariants;
  if (inv.mismatches > 0) hardFailures.push(`determinism mismatches=${inv.mismatches}`);
  if (inv.mutantsGreen > 0) hardFailures.push(`K4 mutants stayed green=${inv.mutantsGreen}`);
  if (inv.governanceErrors > 0) hardFailures.push(`governance errors=${inv.governanceErrors}`);
  if (inv.boundaryViolations > 0) hardFailures.push(`boundary violations=${inv.boundaryViolations}`);
  if (inv.locViolations > 0) hardFailures.push(`500-LOC violations=${inv.locViolations}`);

  const regressions: string[] = [];
  const improvements: string[] = [];
  const tolerances = options.tolerances ?? V2_PROMOTION_TOLERANCES;

  for (const spec of tolerances) {
    const baseVal = getMetricValue(baseline.metrics, spec.key);
    const candVal = getMetricValue(candidate.metrics, spec.key);
    if (baseVal === undefined || candVal === undefined) continue;
    const gain = spec.direction * (candVal - baseVal);
    if (gain < -spec.epsilon && !options.mutantIgnoreSoftRegression) {
      regressions.push(
        `${spec.key}: ${baseVal} -> ${candVal} (regressed by ${(-gain).toFixed(4)} > eps=${spec.epsilon})`,
      );
    } else if (gain > spec.epsilon) {
      improvements.push(`${spec.key}: ${baseVal} -> ${candVal} (+${gain.toFixed(4)})`);
    }
  }

  return {
    approved: hardFailures.length === 0 && regressions.length === 0,
    hardFailures,
    regressions,
    improvements,
  };
}

function isV2SourcePath(relPath: string): boolean {
  return V2_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function hasTestReachability(file: string, graph: ImpactGraph, allowedTests?: ReadonlySet<string>): boolean {
  const seen = new Set<string>([file]);
  const queue: string[] = [file];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i]!;
    const deps = graph.reverseEdges.get(cur);
    if (!deps) continue;
    for (const next of deps) {
      if (next.startsWith('tests/') && (!allowedTests || allowedTests.has(next))) return true;
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function hasPairedRegressionTest(targetFile: string, diffFiles: readonly string[], graph?: ImpactGraph): boolean {
  if (graph) {
    const diffTests = new Set(diffFiles.filter((f) => f.startsWith('tests/')));
    if (diffTests.size > 0 && hasTestReachability(targetFile, graph, diffTests)) return true;
  }
  const baseName =
    targetFile
      .split('/')
      .pop()
      ?.replace(/\.(ts|tsx|js|mjs|c|h|py)$/, '') ?? '';
  for (const f of diffFiles) {
    if (!f.startsWith('tests/')) continue;
    if (baseName.length >= 4 && f.includes(baseName)) return true;
    if (targetFile.startsWith('web/ui/virtual-gamepad/') && f.includes('vgp')) return true;
    if (targetFile.startsWith('web/netcode/') && (f.includes('netcode') || f.includes('ggpo') || f.includes('dst'))) {
      return true;
    }
    if (targetFile.startsWith('web/transport/') && f.includes('transport')) return true;
    if (targetFile.startsWith('web/workers/') && (f.includes('driver') || f.includes('worker'))) return true;
    if (targetFile.startsWith('tools/training/') && f.startsWith('tests/training/')) return true;
  }
  return false;
}

/**
 * Tabu / oscillation detector for V2 source paths:
 * Flags files touched >= burstThreshold times within windowHours OR reverted within history,
 * unless the diff adds/updates a matching regression test or supplies an explicit override reason.
 */
export function analyzeTabuOscillations(
  diffFiles: readonly string[],
  recentCommits: readonly RecentCommitRecord[],
  options: TabuOptions = {},
): TabuViolation[] {
  if (options.mutantDisableTabuGuard) return [];
  if (options.overrideReason && options.overrideReason.trim().length > 0) return [];

  const windowSec = (options.windowHours ?? 48) * 3600;
  const burstThreshold = options.burstThreshold ?? 3;
  const violations: TabuViolation[] = [];

  for (const file of diffFiles) {
    if (!isV2SourcePath(file)) continue;
    const touching: RecentCommitRecord[] = [];
    for (const c of recentCommits) {
      if (c.files.includes(file)) touching.push(c);
    }
    if (touching.length === 0) continue;

    const reverted = touching.find((c) => REVERT_SUBJECT_RE.test(c.subject));
    let maxBurst = 0;
    const times = touching.map((c) => c.timestampSec).sort((a, b) => a - b);
    let left = 0;
    for (let right = 0; right < times.length; right += 1) {
      while (times[right]! - times[left]! > windowSec) left += 1;
      const count = right - left + 1;
      if (count > maxBurst) maxBurst = count;
    }

    if (!reverted && maxBurst < burstThreshold) continue;
    if (hasPairedRegressionTest(file, diffFiles, options.graph)) continue;

    if (reverted) {
      violations.push({
        file,
        reason: `Recently reverted/restored in ${reverted.sha} ("${reverted.subject}"); pair edit with a regression test or --allow-tabu-override`,
      });
    } else {
      violations.push({
        file,
        reason: `Churn burst (${maxBurst} commits within ${options.windowHours ?? 48}h); pair edit with a regression test or --allow-tabu-override`,
      });
    }
  }

  return violations;
}

function loadRecentCommits(days = 14): RecentCommitRecord[] {
  const raw = execFileSync('git', ['log', `--since=${days} days ago`, '--format=__C__|%h|%ct|%s', '--name-only'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const records: RecentCommitRecord[] = [];
  let sha = '';
  let ts = 0;
  let subject = '';
  let files: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('__C__|')) {
      if (sha) records.push({ sha, timestampSec: ts, subject, files });
      const parts = trimmed.split('|');
      sha = parts[1] ?? '';
      ts = Number(parts[2] ?? 0);
      subject = parts.slice(3).join('|');
      files = [];
    } else if (sha) {
      files.push(trimmed);
    }
  }
  if (sha) records.push({ sha, timestampSec: ts, subject, files });
  return records;
}

/**
 * Zero-orphan completeness gate: every newly added non-type V2 TypeScript module must be
 * reachable by at least one live test under `tests/` via the impact graph.
 */
export function findUntestedNewV2Modules(
  addedFiles: readonly string[],
  graph: ImpactGraph,
  options: OrphanOptions = {},
): OrphanViolation[] {
  if (options.mutantDisableOrphanCheck) return [];
  if (options.overrideReason && options.overrideReason.trim().length > 0) return [];
  const violations: OrphanViolation[] = [];
  for (const file of addedFiles) {
    if (!V2_TS_MODULE_RE.test(file)) continue;
    if (file.endsWith('.d.ts') || file.endsWith('-types.ts')) continue;
    if (!hasTestReachability(file, graph)) {
      violations.push({
        file,
        reason: 'New V2 module is not imported or covered by any test under tests/',
      });
    }
  }
  return violations;
}

function loadDiffStatus(base: string, staged: boolean): DiffStatusResult {
  const args = staged ? ['diff', '--cached', '--name-status'] : ['diff', '--name-status', `${base}...HEAD`];
  const raw = execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  const allFiles: string[] = [];
  const addedFiles: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    const code = parts[0] ?? '';
    const filePath = code.startsWith('R') ? (parts[2] ?? parts[1] ?? '') : (parts[1] ?? '');
    if (!filePath) continue;
    allFiles.push(filePath);
    if (code === 'A') addedFiles.push(filePath);
  }
  return { allFiles, addedFiles };
}

const SnapshotSchema = z.object({
  hardInvariants: z.object({
    mismatches: z.number().int().nonnegative(),
    mutantsGreen: z.number().int().nonnegative(),
    governanceErrors: z.number().int().nonnegative(),
    boundaryViolations: z.number().int().nonnegative(),
    locViolations: z.number().int().nonnegative(),
  }),
  metrics: z.object({
    dstRuntimeMs: z.number().optional(),
    maxRollbackDepth: z.number().optional(),
    bandwidthSavingsPct: z.number().optional(),
    vgpCurveError: z.number().optional(),
    vgpLatencyMs: z.number().optional(),
    neuralRollbackReduction: z.number().optional(),
    neuralAdversarialDelta: z.number().optional(),
  }),
});

function parseCli(argv: readonly string[]): void {
  let base = 'origin/main';
  let staged = false;
  let overrideReason = '';
  let metricsBasePath = '';
  let metricsCandPath = '';
  let jsonMode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--base' && argv[i + 1]) base = argv[++i]!;
    else if (arg === '--staged') staged = true;
    else if (arg === '--allow-tabu-override' && argv[i + 1]) overrideReason = argv[++i]!;
    else if (arg === '--metrics-baseline' && argv[i + 1]) metricsBasePath = argv[++i]!;
    else if (arg === '--metrics-candidate' && argv[i + 1]) metricsCandPath = argv[++i]!;
    else if (arg === '--json') jsonMode = true;
  }

  const { allFiles, addedFiles } = loadDiffStatus(base, staged);
  const recentCommits = loadRecentCommits(14);
  const graph = buildImpactGraph();
  const tabuViolations = analyzeTabuOscillations(allFiles, recentCommits, { overrideReason, graph });
  const orphanViolations = findUntestedNewV2Modules(addedFiles, graph, { overrideReason });
  let promotion: PromotionResult | null = null;
  if (metricsBasePath && metricsCandPath) {
    const baseSnap = SnapshotSchema.parse(JSON.parse(readFileSync(metricsBasePath, 'utf8')));
    const candSnap = SnapshotSchema.parse(JSON.parse(readFileSync(metricsCandPath, 'utf8')));
    promotion = evaluateMonotonePromotion(baseSnap, candSnap);
  }

  const passed =
    tabuViolations.length === 0 && orphanViolations.length === 0 && (promotion === null || promotion.approved);
  if (jsonMode) {
    console.log(JSON.stringify({ passed, tabuViolations, orphanViolations, promotion }, null, 2));
  } else {
    console.log(
      `agentic-promotion: passed=${passed} tabuViolations=${tabuViolations.length} orphanViolations=${orphanViolations.length}`,
    );
    for (const v of tabuViolations) console.error(`  TABU [${v.file}]: ${v.reason}`);
    for (const o of orphanViolations) console.error(`  ORPHAN [${o.file}]: ${o.reason}`);
    if (promotion && !promotion.approved) {
      for (const f of promotion.hardFailures) console.error(`  HARD FAIL: ${f}`);
      for (const r of promotion.regressions) console.error(`  REGRESSION: ${r}`);
    }
  }
  if (!passed) process.exitCode = 1;
}

if (import.meta.main && process.argv[1] === fileURLToPath(import.meta.url)) {
  parseCli(process.argv.slice(2));
}

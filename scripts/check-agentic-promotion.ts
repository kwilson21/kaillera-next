import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { extractImportSpecifiers } from './check-import-boundaries.ts';
import {
  buildImpactGraph,
  isMainModule,
  takeFlagValue,
  toPosix,
  validateGitRef,
  type ImpactGraph,
} from './impact-rules.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const AUTOMATED_TEST_RE = /\.test\.[mc]?[jt]s$|^tests\/training\/test_.*\.py$/;

const V2_PREFIX_RE =
  /^(?:core|shared|worker|tools\/training|scripts|web\/(?:netcode|workers|transport|input|audio|demo|play|lobby|join|landing|site|admin|streaming|ui))\//;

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

function getMetricValue(m: PromotionMetrics, key: string): number | undefined {
  if (key === 'dstRuntimeMs') return m.dstRuntimeMs;
  if (key === 'maxRollbackDepth') return m.maxRollbackDepth;
  if (key === 'bandwidthSavingsPct') return m.bandwidthSavingsPct;
  if (key === 'vgpCurveError') return m.vgpCurveError;
  if (key === 'vgpLatencyMs') return m.vgpLatencyMs;
  if (key === 'neuralRollbackReduction') return m.neuralRollbackReduction;
  if (key === 'neuralAdversarialDelta') return m.neuralAdversarialDelta;
  return undefined;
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
  if (!Number.isFinite(inv.mismatches) || inv.mismatches > 0)
    hardFailures.push(`determinism mismatches=${inv.mismatches}`);
  if (!Number.isFinite(inv.mutantsGreen) || inv.mutantsGreen > 0)
    hardFailures.push(`K4 mutants stayed green=${inv.mutantsGreen}`);
  if (!Number.isFinite(inv.governanceErrors) || inv.governanceErrors > 0)
    hardFailures.push(`governance errors=${inv.governanceErrors}`);
  if (!Number.isFinite(inv.boundaryViolations) || inv.boundaryViolations > 0)
    hardFailures.push(`boundary violations=${inv.boundaryViolations}`);
  if (!Number.isFinite(inv.locViolations) || inv.locViolations > 0)
    hardFailures.push(`500-LOC violations=${inv.locViolations}`);

  const regressions: string[] = [];
  const improvements: string[] = [];
  const tolerances = options.tolerances ?? V2_PROMOTION_TOLERANCES;

  for (const spec of tolerances) {
    const baseVal = getMetricValue(baseline.metrics, spec.key);
    const candVal = getMetricValue(candidate.metrics, spec.key);
    if (baseVal === undefined && candVal === undefined) continue;
    if (baseVal !== undefined && candVal === undefined) {
      if (!options.mutantIgnoreSoftRegression) regressions.push(`${spec.key}: ${baseVal} -> <missing>`);
      continue;
    }
    if (baseVal !== undefined && !Number.isFinite(baseVal)) {
      hardFailures.push(`non-finite baseline metric ${spec.key}=${baseVal}`);
      continue;
    }
    if (candVal !== undefined && !Number.isFinite(candVal)) {
      hardFailures.push(`non-finite candidate metric ${spec.key}=${candVal}`);
      continue;
    }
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
  return V2_PREFIX_RE.test(relPath);
}

function hasTestReachability(file: string, graph: ImpactGraph, allowedTests?: ReadonlySet<string>): boolean {
  const seen = new Set<string>([file]);
  const queue: string[] = [file];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i]!;
    const deps = graph.reverseEdges.get(cur);
    if (!deps) continue;
    for (const next of deps) {
      if (AUTOMATED_TEST_RE.test(next) && (!allowedTests || allowedTests.has(next))) return true;
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function hasPairedRegressionTest(targetFile: string, diffFiles: readonly string[], graph?: ImpactGraph): boolean {
  const diffTests = new Set(diffFiles.filter((f) => AUTOMATED_TEST_RE.test(f)));
  if (diffTests.size === 0) return false;
  if (graph && hasTestReachability(targetFile, graph, diffTests)) return true;
  const baseName =
    targetFile
      .split('/')
      .pop()
      ?.replace(/\.(ts|tsx|js|mjs|c|h|py)$/, '') ?? '';
  for (const f of diffTests) {
    if (baseName.length >= 6 && baseName !== 'index' && f.includes(baseName)) return true;
    if (targetFile.startsWith('web/ui/virtual-gamepad/') && f.includes('vgp')) return true;
    if (targetFile.startsWith('core/') && f.startsWith('tests/core/')) return true;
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

function loadRecentCommits(days = 14, rev = 'HEAD'): RecentCommitRecord[] {
  const safeRev = validateGitRef(rev, 'rev');
  const raw = execFileSync(
    'git',
    ['log', safeRev, `--since=${days} days ago`, '--format=__C__|%h|%ct|%s', '--name-only'],
    {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    },
  );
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

function gitLines(args: readonly string[]): string[] {
  return execFileSync('git', [...args], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function buildStagedImpactGraph(): ImpactGraph {
  const graph = buildImpactGraph();
  const isScanned = (f: string): boolean => /\.[mc]?[jt]s$/.test(f);
  const untracked = gitLines(['ls-files', '--others', '--exclude-standard']).filter(isScanned);
  const unstaged = gitLines(['diff', '--name-only']).filter(isScanned);
  const stagedAll = gitLines(['diff', '--cached', '--name-only']).filter(isScanned);
  const stagedDeleted = new Set(gitLines(['diff', '--cached', '--name-only', '--diff-filter=D']));
  const dirtySet = new Set([...untracked, ...unstaged, ...stagedAll]);
  for (const [, deps] of graph.reverseEdges) {
    for (const f of dirtySet) deps.delete(f);
  }
  const indexOverlay = new Set([...unstaged, ...stagedAll].filter((f) => !stagedDeleted.has(f)));
  for (const rel of indexOverlay) {
    let blob: string;
    try {
      blob = execFileSync('git', ['show', `:${rel}`], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      continue;
    }
    for (const spec of extractImportSpecifiers(blob)) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const base = toPosix(relative(ROOT, resolve(ROOT, dirname(rel), spec)));
      const dep =
        [base, `${base}.ts`, `${base}.mts`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`].find((c) =>
          existsSync(resolve(ROOT, c)),
        ) ?? base;
      let set = graph.reverseEdges.get(dep);
      if (!set) graph.reverseEdges.set(dep, (set = new Set<string>()));
      set.add(rel);
    }
  }
  return graph;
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
  const args = staged
    ? ['diff', '--cached', '--name-status', '--']
    : ['diff', '--name-status', `${validateGitRef(base, '--base')}...HEAD`, '--'];
  const raw = execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  const allFiles: string[] = [];
  const addedFiles: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    const code = parts[0] ?? '';
    if (code === 'D') continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      if (code.startsWith('R') && parts[1]) allFiles.push(parts[1]);
      if (parts[2]) {
        allFiles.push(parts[2]);
        addedFiles.push(parts[2]);
      }
      continue;
    }
    const filePath = parts[1] ?? '';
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
  let orphanOverrideReason = '';
  let metricsBasePath = '';
  let metricsCandPath = '';
  let jsonMode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--base') {
      base = validateGitRef(takeFlagValue(argv, i, arg), arg);
      i += 1;
    } else if (arg === '--staged') staged = true;
    else if (arg === '--allow-tabu-override') {
      overrideReason = takeFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--allow-orphan-override') {
      orphanOverrideReason = takeFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--metrics-baseline') {
      metricsBasePath = takeFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--metrics-candidate') {
      metricsCandPath = takeFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--json') jsonMode = true;
  }

  if (Boolean(metricsBasePath) !== Boolean(metricsCandPath)) {
    throw new Error('Both --metrics-baseline and --metrics-candidate must be provided together');
  }

  const { allFiles, addedFiles } = loadDiffStatus(base, staged);
  const recentCommits = loadRecentCommits(14, staged ? 'HEAD' : base);
  const graph = staged ? buildStagedImpactGraph() : buildImpactGraph();
  const tabuViolations = analyzeTabuOscillations(allFiles, recentCommits, { overrideReason, graph });
  const orphanViolations = findUntestedNewV2Modules(addedFiles, graph, { overrideReason: orphanOverrideReason });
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

if (isMainModule(import.meta)) {
  parseCli(process.argv.slice(2));
}

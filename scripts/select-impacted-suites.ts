import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import {
  buildImpactGraph,
  KNOWN_SAFE_NON_CODE_PATTERNS,
  ROOT,
  toPosix,
  V1_BROWSER_PATTERNS,
  V2_MAC_ROM_PATTERNS,
  WILDCARD_PATTERNS,
  type ImpactGraph,
  type SelectImpactedOptions,
} from './impact-rules.ts';

export { buildImpactGraph, type ImpactGraph, type SelectImpactedOptions } from './impact-rules.ts';

export interface ImpactSelection {
  readonly fullSuite: boolean;
  readonly runV1Browser: boolean;
  readonly runV2MacRom: boolean;
  readonly dstRequired: boolean;
  readonly tsTests: string[];
  readonly workerTests: string[];
  readonly dstTests: string[];
  readonly coreTests: string[];
  readonly pyTrainingTests: string[];
  readonly reasons: Map<string, string[]>;
}

export interface BacktestSummary {
  readonly commitsEvaluated: number;
  readonly testEditingCommits: number;
  readonly recalledCommits: number;
  readonly recallPct: number;
  readonly missed: string[];
  readonly v1BrowserTriggered: number;
  readonly v1OnlyTriggered: number;
  readonly v1FalseTriggerEliminatedPct: number;
  readonly macRomTriggered: number;
}

function recordReason(reasons: Map<string, string[]>, key: string, detail: string): void {
  let list = reasons.get(key);
  if (!list) {
    list = [];
    reasons.set(key, list);
  }
  if (!list.includes(detail)) list.push(detail);
}

function isMappedFile(relPath: string, graph: ImpactGraph): boolean {
  return (
    graph.knownFiles.has(relPath) ||
    V1_BROWSER_PATTERNS.some((re) => re.test(relPath)) ||
    V2_MAC_ROM_PATTERNS.some((re) => re.test(relPath)) ||
    KNOWN_SAFE_NON_CODE_PATTERNS.some((re) => re.test(relPath))
  );
}

export function selectImpactedSuites(
  diffFiles: readonly string[],
  graph: ImpactGraph,
  options: SelectImpactedOptions = {},
): ImpactSelection {
  const reasons = new Map<string, string[]>();
  let fullSuite = false;
  let runV1Browser = false;
  let runV2MacRom = false;
  const reached = new Set<string>();
  const queue: string[] = [];

  for (const raw of diffFiles) {
    const file = toPosix(raw);
    if (file.length === 0) continue;

    if (V1_BROWSER_PATTERNS.some((re) => re.test(file))) {
      runV1Browser = true;
      recordReason(reasons, 'runV1Browser', file);
    }
    if (V2_MAC_ROM_PATTERNS.some((re) => re.test(file))) {
      runV2MacRom = true;
      recordReason(reasons, 'runV2MacRom', file);
    }
    if (!options.mutantDisableFailClosed) {
      if (WILDCARD_PATTERNS.some((re) => re.test(file))) {
        fullSuite = true;
        runV1Browser = true;
        runV2MacRom = true;
        recordReason(reasons, 'fullSuite', `wildcard:${file}`);
      } else if (!isMappedFile(file, graph)) {
        fullSuite = true;
        recordReason(reasons, 'fullSuite', `unmapped:${file}`);
      }
    }
    if (!reached.has(file)) {
      reached.add(file);
      queue.push(file);
    }
  }

  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i]!;
    const deps = graph.reverseEdges.get(cur);
    if (!deps) continue;
    for (const next of deps) {
      if (!reached.has(next)) {
        reached.add(next);
        queue.push(next);
        if (next.startsWith('tests/')) recordReason(reasons, next, cur);
      }
    }
  }

  const pickTests = (all: readonly string[]): string[] => {
    if (fullSuite) return [...all];
    const picked: string[] = [];
    for (const testFile of all) {
      if (reached.has(testFile)) picked.push(testFile);
    }
    return picked;
  };

  const tsTests = orderByValuePerCost(pickTests(graph.allTsTests), diffFiles, options.timingsMs);
  const workerTests = orderByValuePerCost(pickTests(graph.allWorkerTests), diffFiles, options.timingsMs);
  const dstTests = pickTests(graph.allDstTests);
  const coreTests = pickTests(graph.allCoreTests);
  const pyTrainingTests =
    fullSuite || diffFiles.some((f) => /^(tools\/training\/|tests\/training\/|core\/)/.test(toPosix(f)))
      ? ['tests/training/test_neural_predictor.py', 'tests/training/test_schema_contract.py']
      : [];

  return {
    fullSuite,
    runV1Browser,
    runV2MacRom,
    dstRequired: fullSuite || dstTests.length > 0,
    tsTests,
    workerTests,
    dstTests,
    coreTests,
    pyTrainingTests,
    reasons,
  };
}

/** Value-per-cost ordering: directly modified test files first, then fastest estimated runtime. */
export function orderByValuePerCost(
  suites: readonly string[],
  diffFiles: readonly string[],
  timingsMs?: Map<string, number>,
): string[] {
  const touched = new Set<string>(diffFiles.map(toPosix));
  return [...suites].sort((a, b) => {
    const scoreA = (touched.has(a) ? 10 : 1) / Math.max(1, timingsMs?.get(a) ?? 100);
    const scoreB = (touched.has(b) ? 10 : 1) / Math.max(1, timingsMs?.get(b) ?? 100);
    if (scoreA !== scoreB) return scoreB - scoreA;
    return a.localeCompare(b);
  });
}

/** Runtime-weighted Longest Processing Time First (LPT) shard assignment with optional shard-0 overhead. */
export function partitionSuitesLpt(
  suites: readonly string[],
  shardCount: number,
  timingsMs?: Map<string, number>,
  fixedShard0OverheadMs = 0,
): string[][] {
  if (!Number.isInteger(shardCount) || shardCount < 1 || shardCount > 64) {
    throw new RangeError('shardCount must be an integer between 1 and 64');
  }
  const loads = new Float64Array(shardCount);
  loads[0] = fixedShard0OverheadMs;
  const shards: string[][] = Array.from({ length: shardCount }, () => []);
  const sorted = [...suites].sort((a, b) => {
    const wa = timingsMs?.get(a) ?? 100;
    const wb = timingsMs?.get(b) ?? 100;
    if (wa !== wb) return wb - wa;
    return a.localeCompare(b);
  });
  for (const suite of sorted) {
    let best = 0;
    let bestLoad = loads[0]!;
    for (let i = 1; i < shardCount; i += 1) {
      if (loads[i]! < bestLoad) {
        bestLoad = loads[i]!;
        best = i;
      }
    }
    shards[best]!.push(suite);
    loads[best] = bestLoad + (timingsMs?.get(suite) ?? 100);
  }
  for (const shard of shards) shard.sort();
  return shards;
}

export function backtestSince(sinceDate: string, graph: ImpactGraph, rootDir: string = ROOT): BacktestSummary {
  const raw = execFileSync('git', ['log', `--since=${sinceDate}`, '--name-only', '--format=__COMMIT__%H'], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const commits: Array<{ sha: string; files: string[] }> = [];
  let cur: { sha: string; files: string[] } | null = null;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('__COMMIT__')) {
      if (cur && cur.files.length > 0) commits.push(cur);
      cur = { sha: trimmed.slice('__COMMIT__'.length, '__COMMIT__'.length + 8), files: [] };
    } else if (cur) {
      cur.files.push(trimmed);
    }
  }
  if (cur && cur.files.length > 0) commits.push(cur);

  let testEditingCommits = 0;
  let recalledCommits = 0;
  const missed: string[] = [];
  let v1BrowserTriggered = 0;
  let v1OnlyTriggered = 0;
  let macRomTriggered = 0;

  for (const c of commits) {
    const sel = selectImpactedSuites(c.files, graph);
    if (sel.runV1Browser) v1BrowserTriggered += 1;
    if (c.files.some((f) => /^(server\/|build\/|web\/static\/|web\/src\/)/.test(f))) v1OnlyTriggered += 1;
    if (sel.runV2MacRom) macRomTriggered += 1;

    const touchedV2Tests = c.files.filter(
      (f) =>
        (f.startsWith('tests/ts/') || f.startsWith('tests/worker/') || f.startsWith('tests/dst/')) &&
        f.endsWith('.test.ts'),
    );
    const liveTests = touchedV2Tests.filter((f) => graph.knownFiles.has(f));
    if (liveTests.length === 0) continue;
    testEditingCommits += 1;
    const selectedSet = new Set<string>([...sel.tsTests, ...sel.workerTests, ...sel.dstTests]);
    if (liveTests.every((t) => selectedSet.has(t))) recalledCommits += 1;
    else missed.push(c.sha);
  }

  const recallPct = testEditingCommits === 0 ? 100 : (recalledCommits / testEditingCommits) * 100;
  const falseTriggersBaseline = commits.filter((c) => c.files.some((f) => /^(web\/|server\/|tests\/)/.test(f))).length;
  const falseTriggersAvoided = Math.max(0, falseTriggersBaseline - v1BrowserTriggered);
  const v1FalseDenom = Math.max(1, falseTriggersBaseline - v1OnlyTriggered);
  return {
    commitsEvaluated: commits.length,
    testEditingCommits,
    recalledCommits,
    recallPct,
    missed,
    v1BrowserTriggered,
    v1OnlyTriggered,
    v1FalseTriggerEliminatedPct: Math.min(100, (falseTriggersAvoided / v1FalseDenom) * 100),
    macRomTriggered,
  };
}

function getDiffFiles(base: string, commit?: string): string[] {
  const args = commit
    ? ['diff-tree', '--no-commit-id', '--name-only', '-r', commit]
    : ['diff', '--name-only', `${base}...HEAD`];
  const raw = execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

function parseCli(argv: readonly string[]): void {
  let base = 'origin/main';
  let commit: string | undefined;
  let githubOutput = '';
  let jsonMode = false;
  let metafilePath: string | undefined;
  let backtestDate: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--base' && argv[i + 1]) base = argv[++i]!;
    else if (arg === '--commit' && argv[i + 1]) commit = argv[++i]!;
    else if (arg === '--github-output' && argv[i + 1]) githubOutput = argv[++i]!;
    else if (arg === '--metafile' && argv[i + 1]) metafilePath = argv[++i]!;
    else if (arg === '--backtest-since' && argv[i + 1]) backtestDate = argv[++i]!;
    else if (arg === '--json') jsonMode = true;
  }

  const graph = buildImpactGraph({ metafilePath });
  if (backtestDate) {
    const summary = backtestSince(backtestDate, graph);
    if (jsonMode) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log(
        `impact-backtest since=${backtestDate}: commits=${summary.commitsEvaluated}, recall=${summary.recalledCommits}/${summary.testEditingCommits} (${summary.recallPct.toFixed(1)}%), v1_browser=${summary.v1BrowserTriggered}/${summary.commitsEvaluated} (v1_actual=${summary.v1OnlyTriggered}, avoided=${summary.v1FalseTriggerEliminatedPct.toFixed(1)}%), v2_mac_rom=${summary.macRomTriggered}/${summary.commitsEvaluated}`,
      );
    }
    if (summary.missed.length > 0) {
      console.error(`Missed test commits: ${summary.missed.join(', ')}`);
      process.exitCode = 1;
    }
    return;
  }

  const diffFiles = getDiffFiles(base, commit);
  const sel = selectImpactedSuites(diffFiles, graph);
  if (githubOutput) {
    appendFileSync(
      githubOutput,
      `full_suite=${sel.fullSuite}\nrun_v1_browser=${sel.runV1Browser}\nrun_v2_mac_rom=${sel.runV2MacRom}\ndst_required=${sel.dstRequired}\n`,
    );
  }
  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          fullSuite: sel.fullSuite,
          runV1Browser: sel.runV1Browser,
          runV2MacRom: sel.runV2MacRom,
          dstRequired: sel.dstRequired,
          tsTests: sel.tsTests,
          workerTests: sel.workerTests,
          dstTests: sel.dstTests,
          coreTests: sel.coreTests,
          pyTrainingTests: sel.pyTrainingTests,
          reasons: Object.fromEntries(sel.reasons),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `impact-select: fullSuite=${sel.fullSuite} runV1Browser=${sel.runV1Browser} runV2MacRom=${sel.runV2MacRom} ts=${sel.tsTests.length} worker=${sel.workerTests.length} dst=${sel.dstTests.length} core=${sel.coreTests.length}`,
    );
  }
}

if (import.meta.main) {
  parseCli(process.argv.slice(2));
}

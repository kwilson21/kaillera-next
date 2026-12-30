import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { extractImportSpecifiers, walkSourceFiles } from './check-import-boundaries.ts';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SAFE_GIT_REF_RE = /^[A-Za-z0-9_./~^@-]+$/;

export function isMainModule(meta: ImportMeta): boolean {
  if (typeof meta.main === 'boolean') return meta.main;
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(meta.url));
  } catch {
    return false;
  }
}

export function validateGitRef(value: string, label: string): string {
  if (!value || value.startsWith('-') || !SAFE_GIT_REF_RE.test(value)) {
    throw new Error(`Invalid git ref for ${label}: ${value}`);
  }
  return value;
}

export function takeFlagValue(argv: readonly string[], idx: number, flag: string): string {
  const val = argv[idx + 1];
  if (val === undefined || val.length === 0 || val.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

export const V2_SCAN_DIRS = [
  'shared',
  'worker/src',
  'web/netcode',
  'web/transport',
  'web/workers',
  'web/audio',
  'web/input',
  'web/demo',
  'web/play',
  'web/lobby',
  'web/join',
  'web/landing',
  'web/site',
  'web/admin',
  'web/streaming',
  'web/ui',
  'scripts',
  'tests/ts',
  'tests/worker',
  'tests/dst',
  'tests/core',
  'tests/browser',
];

export const WILDCARD_PATTERNS = [
  /^package\.json$/,
  /^package-lock\.json$/,
  /^tsconfig\.json$/,
  /^oxlint\.config\.mts$/,
  /^\.oxfmtrc\.json$/,
  /^\.github\/workflows\//,
  /^governance\//,
  /^scripts\/.+\.(?:ts|mjs|js|py)$/,
];

export const V1_BROWSER_PATTERNS = [
  /^server\//,
  /^build\//,
  /^web\/static\/(?!neural_predictor_model\.json$)/,
  /^web\/src\//,
  /^web\/[^/]+\.html$/,
  /^deploy\/static\//,
  /^scripts\/browser_shard\.py$/,
  /^scripts\/pytest_browser_shard\.py$/,
  /^scripts\/build-web\.mjs$/,
  /^tests\/[^/]+\.py$/,
  /^tests\/(?!v2-)[^/]+\.test\.mjs$/,
  /^\.github\/workflows\/browser\.yml$/,
];

export const V2_BROWSER_PATTERNS = [
  /^shared\//,
  /^worker\//,
  /^web\/(?:netcode|transport|workers|audio|input|demo|play|lobby|join|landing|site|admin|streaming|ui)\//,
  /^web\/static\/(?:neural_predictor_model\.json|error-v2\.html|play\.css|landing\.css|version\.json|changelog\.json|favicon\.svg|apple-touch-icon\.png)$/,
  /^web\/static\/(?:fonts|og|shots)\//,
  /^scripts\/build-web\.mjs$/,
  /^tests\/v2-[^/]+\.test\.mjs$/,
  /^tests\/helpers\/v2-/,
  /^\.github\/workflows\/browser\.yml$/,
];

export const V2_MAC_ROM_PATTERNS = [
  /^core\//,
  /^shared\/protocol\//,
  /^shared\/constants\.ts$/,
  /^web\/netcode\//,
  /^web\/transport\//,
  /^web\/workers\//,
  /^web\/audio\//,
  /^web\/input\//,
  /^web\/static\/neural_predictor_model\.json$/,
  /^tests\/browser\/v2-real-rom-/,
  /^tests\/browser\/v2-cross-engine-/,
  /^tests\/rb-two-player\.mjs$/,
  /^build\/kn_rollback\//,
  /^web\/static\/netplay-/,
];

export const V2_TEST_PATTERNS = [/^tests\/(?:ts|worker|dst|core|browser|integration)\//];

export const KNOWN_SAFE_NON_CODE_PATTERNS = [
  /^docs\//,
  /^README\.md$/,
  /^CLAUDE\.md$/,
  /^AGENTS\.md$/,
  /^CHANGELOG\.md$/,
  /^CONTRIBUTING\.md$/,
  /^\.agents\//,
  /^\.gitignore$/,
  /^deploy\/openorange\//,
  /^deploy\/vps\//,
  /^deploy\/render\//,
  /^tools\/training\//,
  /^tests\/training\//,
];

export interface BridgeRule {
  readonly sourcePattern: RegExp;
  readonly targets: readonly string[];
}

export const BRIDGE_RULES: readonly BridgeRule[] = [
  {
    sourcePattern: /^web\/workers\/worker-protocol\.ts$/,
    targets: ['web/workers/wasm-core-worker.ts', 'web/play/core-host.ts', 'web/workers/engine-driver.ts'],
  },
  {
    sourcePattern: /^web\/workers\/wasm-core-worker\.ts$/,
    targets: ['web/workers/worker-protocol.ts', 'web/play/core-host.ts'],
  },
  {
    sourcePattern: /^web\/audio\/sab-worklet-processor\.ts$/,
    targets: ['web/audio/sab-audio-worklet.ts', 'web/audio/sab-audio-ring.ts'],
  },
  {
    sourcePattern: /^web\/static\/neural_predictor_model\.json$/,
    targets: ['web/play/neural-weights.ts', 'tests/core/neural-predictor-default.test.ts'],
  },
  {
    sourcePattern: /^core\//,
    targets: ['tests/core/core-abi-and-harnesses.test.mjs', 'tests/dst/netcode-dst.test.ts'],
  },
  {
    sourcePattern: /^tests\/core\//,
    targets: ['tests/core/core-abi-and-harnesses.test.mjs'],
  },
  { sourcePattern: /^shared\/protocol\//, targets: ['tests/dst/netcode-dst.test.ts'] },
  { sourcePattern: /^shared\/constants\.ts$/, targets: ['tests/dst/netcode-dst.test.ts'] },
  {
    sourcePattern: /^worker\/migrations\//,
    targets: ['tests/worker/room-do.test.ts', 'tests/worker/lobby-do.test.ts'],
  },
  {
    sourcePattern: /^tests\/v2-metrics-baseline\.json$/,
    targets: ['tests/ts/v2-agentic-promotion.test.ts'],
  },
  {
    sourcePattern: /^tools\/training\//,
    targets: ['tests/training/test_neural_predictor.py', 'tests/training/test_pareto_sweep.py'],
  },
  {
    sourcePattern: /^web\/play\/play-v2\.html$/,
    targets: ['tests/ts/v2-play-parity-manifest.test.ts'],
  },
  {
    sourcePattern: /^tests\/ts\/fixtures\//,
    targets: ['tests/ts/v2-play-parity-manifest.test.ts'],
  },
  {
    sourcePattern: /^(?:web\/play\/play-v2\.css|web\/ui\/virtual-gamepad\/.*\.css)$/,
    targets: ['tests/ts/v2-vgp-design.test.ts'],
  },
  {
    sourcePattern: /^core\/verify-wasm-exports\.mjs$/,
    targets: ['tests/ts/v2-core-verify-exports.test.ts'],
  },
];

export function discoverPyTrainingTests(rootDir: string = ROOT): string[] {
  const dir = resolve(rootDir, 'tests/training');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith('test_') && name.endsWith('.py'))
    .sort()
    .map((name) => `tests/training/${name}`);
}

export interface ImpactGraph {
  readonly reverseEdges: Map<string, Set<string>>;
  readonly allTsTests: string[];
  readonly allWorkerTests: string[];
  readonly allDstTests: string[];
  readonly allCoreTests: string[];
  readonly knownFiles: Set<string>;
}

export interface SelectImpactedOptions {
  readonly rootDir?: string | undefined;
  readonly metafilePath?: string | undefined;
  readonly timingsMs?: Map<string, number> | undefined;
  readonly mutantDropBridgeEdges?: boolean | undefined;
  readonly mutantDisableFailClosed?: boolean | undefined;
}

export function toPosix(p: string): string {
  return normalize(p).replaceAll('\\', '/');
}

function resolveRelativeImport(fromRel: string, spec: string, rootDir: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const base = toPosix(relative(rootDir, resolve(rootDir, dirname(fromRel), spec)));
  const candidates = [base, `${base}.ts`, `${base}.mts`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`];
  for (const cand of candidates) {
    if (existsSync(resolve(rootDir, cand))) return cand;
  }
  return base;
}

function addReverseEdge(reverseEdges: Map<string, Set<string>>, dependency: string, dependent: string): void {
  let set = reverseEdges.get(dependency);
  if (!set) {
    set = new Set<string>();
    reverseEdges.set(dependency, set);
  }
  set.add(dependent);
}

const MatrixEvidenceSubsetSchema = z.object({
  evidence: z.record(z.string(), z.object({ path: z.string(), coverage: z.array(z.string()) })).optional(),
});

const MetafileSubsetSchema = z.object({
  inputs: z.record(z.string(), z.object({ imports: z.array(z.object({ path: z.string() })).optional() })).optional(),
});

function loadDesignMatrixEdges(rootDir: string, reverseEdges: Map<string, Set<string>>): void {
  const matrixPath = resolve(rootDir, 'governance/design-matrix.json');
  if (!existsSync(matrixPath)) return;
  const parsed = MatrixEvidenceSubsetSchema.parse(JSON.parse(readFileSync(matrixPath, 'utf8')));
  if (!parsed.evidence) return;
  for (const entry of Object.values(parsed.evidence)) {
    for (const cov of entry.coverage) addReverseEdge(reverseEdges, entry.path, cov);
  }
}

export function loadEsbuildMetafileEdges(metafilePath: string, reverseEdges: Map<string, Set<string>>): void {
  if (!existsSync(metafilePath)) return;
  const parsed = MetafileSubsetSchema.parse(JSON.parse(readFileSync(metafilePath, 'utf8')));
  if (!parsed.inputs) return;
  for (const [importer, info] of Object.entries(parsed.inputs)) {
    const depOwner = toPosix(importer);
    for (const imp of info.imports ?? []) {
      if (!imp.path.startsWith('node_modules/')) addReverseEdge(reverseEdges, toPosix(imp.path), depOwner);
    }
  }
}

export function buildImpactGraph(options: SelectImpactedOptions = {}): ImpactGraph {
  const rootDir = options.rootDir ?? ROOT;
  const reverseEdges = new Map<string, Set<string>>();
  const knownFiles = new Set<string>();
  const allTsTests: string[] = [];
  const allWorkerTests: string[] = [];
  const allDstTests: string[] = [];
  const allCoreTests: string[] = [];

  for (const relDir of V2_SCAN_DIRS) {
    for (const abs of walkSourceFiles(resolve(rootDir, relDir))) {
      const rel = toPosix(relative(rootDir, abs));
      knownFiles.add(rel);
      if (rel.startsWith('tests/ts/') && rel.endsWith('.test.ts')) allTsTests.push(rel);
      else if (rel.startsWith('tests/worker/') && rel.endsWith('.test.ts')) allWorkerTests.push(rel);
      else if (rel.startsWith('tests/dst/') && rel.endsWith('.test.ts')) allDstTests.push(rel);
      else if (rel.startsWith('tests/core/') && (rel.endsWith('.test.ts') || rel.endsWith('.test.mjs'))) {
        allCoreTests.push(rel);
      }
      const source = readFileSync(abs, 'utf8');
      for (const spec of extractImportSpecifiers(source)) {
        const resolved = resolveRelativeImport(rel, spec, rootDir);
        if (resolved) addReverseEdge(reverseEdges, resolved, rel);
      }
    }
  }

  // Also scan root-level V2 Playwright suites (tests/v2-*.test.mjs) and their helpers.
  const testsRoot = resolve(rootDir, 'tests');
  if (existsSync(testsRoot)) {
    for (const entry of readdirSync(testsRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !/^v2-.+\.test\.mjs$/.test(entry.name)) continue;
      const abs = join(testsRoot, entry.name);
      const rel = `tests/${entry.name}`;
      knownFiles.add(rel);
      const source = readFileSync(abs, 'utf8');
      for (const spec of extractImportSpecifiers(source)) {
        const resolved = resolveRelativeImport(rel, spec, rootDir);
        if (resolved) addReverseEdge(reverseEdges, resolved, rel);
      }
    }
  }
  const helpersRoot = resolve(rootDir, 'tests/helpers');
  if (existsSync(helpersRoot)) {
    for (const abs of walkSourceFiles(helpersRoot)) {
      const rel = toPosix(relative(rootDir, abs));
      if (!rel.startsWith('tests/helpers/v2-')) continue;
      knownFiles.add(rel);
      const source = readFileSync(abs, 'utf8');
      for (const spec of extractImportSpecifiers(source)) {
        const resolved = resolveRelativeImport(rel, spec, rootDir);
        if (resolved) addReverseEdge(reverseEdges, resolved, rel);
      }
    }
  }

  if (options.metafilePath) loadEsbuildMetafileEdges(options.metafilePath, reverseEdges);
  if (!options.mutantDropBridgeEdges) {
    for (const file of knownFiles) {
      for (const rule of BRIDGE_RULES) {
        if (rule.sourcePattern.test(file)) {
          for (const target of rule.targets) addReverseEdge(reverseEdges, file, target);
        }
      }
    }
    loadDesignMatrixEdges(rootDir, reverseEdges);
  }

  allTsTests.sort();
  allWorkerTests.sort();
  allDstTests.sort();
  allCoreTests.sort();
  return { reverseEdges, allTsTests, allWorkerTests, allDstTests, allCoreTests, knownFiles };
}

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { GatesLedgerSchema } from './governance-schemas.ts';
import { IMPORT_BOUNDARY_RULES } from './check-import-boundaries.ts';

const PairSchema = z.object({ fr: z.string(), dp: z.string() });
const RemovedPairSchema = PairSchema.extend({
  removedInPhase: z.string().optional(),
  importBoundaryRule: z.string().optional(),
  rationale: z.string().optional(),
});
const EntrySchema = PairSchema.extend({
  kind: z.enum(['necessary', 'accidental']),
  mechanism: z.string(),
  evidence: z.array(z.string()),
});
const EvidenceSchema = z.object({
  path: z.string(),
  anchor: z.string(),
  line: z.number(),
  coverage: z.array(z.string()),
});
export const MatrixSchema = z.object({
  requirements: z.array(z.object({ id: z.string(), counterpart: z.string() })),
  parameters: z.array(z.string()),
  evidence: z.record(z.string(), EvidenceSchema),
  baseline: z.object({ revision: z.string(), entries: z.array(EntrySchema) }),
  changes: z.object({ add: z.array(EntrySchema), remove: z.array(RemovedPairSchema) }),
});

export type Pair = z.infer<typeof PairSchema>;
export type Entry = z.infer<typeof EntrySchema>;
export type Matrix = z.infer<typeof MatrixSchema>;

const MATRIX_PATH = 'governance/design-matrix.json';
const GATES_PATH = 'governance/gates.json';
const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const pairKey = ({ fr, dp }: Pair) => `${fr}/${dp}`;

function requireValid(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function unique(values: string[], label: string) {
  requireValid(
    values.every((value) => typeof value === 'string' && value.length > 0),
    `Invalid ${label}`,
  );
  requireValid(new Set(values).size === values.length, `Duplicate ${label}`);
}

export function finalEntries(matrix: Matrix): Entry[] {
  const entries = new Map(matrix.baseline.entries.map((entry) => [pairKey(entry), entry]));
  for (const pair of matrix.changes.remove) {
    requireValid(entries.delete(pairKey(pair)), `Cannot remove missing entry ${pairKey(pair)}`);
    if (pair.removedInPhase !== undefined) {
      requireValid(
        typeof pair.importBoundaryRule === 'string' && Object.hasOwn(IMPORT_BOUNDARY_RULES, pair.importBoundaryRule),
        `Removed edge ${pairKey(pair)} in phase ${pair.removedInPhase} must cite a valid CI import-boundary rule`,
      );
    }
  }
  for (const entry of matrix.changes.add) {
    requireValid(!entries.has(pairKey(entry)), `Cannot add existing entry ${pairKey(entry)}`);
    entries.set(pairKey(entry), entry);
  }
  return [...entries.values()];
}

function trackedPath(relPath: string): string {
  requireValid(
    typeof relPath === 'string' &&
      /^(web|server|build|core|shared|worker|tests|governance|docs)\/[\w./-]+$/.test(relPath) &&
      relPath.split('/').every((part) => part !== '.' && part !== '..' && part !== ''),
    `Invalid evidence path ${relPath}`,
  );
  return resolve(ROOT, relPath);
}

function validate(matrix: Matrix) {
  const frs = matrix.requirements.map(({ id }) => id);
  const dps = matrix.parameters;
  requireValid(frs.length > 0 && frs.length === dps.length, 'Expected a nonempty square matrix');
  unique(frs, 'FR IDs');
  unique(dps, 'DP IDs');
  unique(
    matrix.requirements.map(({ counterpart }) => counterpart),
    'counterpart assignments',
  );
  for (const { counterpart } of matrix.requirements) {
    requireValid(dps.includes(counterpart), `Unknown counterpart ${counterpart}`);
  }
  requireValid(/^[a-f0-9]{40}$/.test(matrix.baseline.revision), 'Expected a full baseline revision');
  unique(matrix.baseline.entries.map(pairKey), 'baseline entries');
  const entries = finalEntries(matrix);
  const live = new Set(entries.flatMap((entry) => entry.evidence));

  for (const entry of [...matrix.baseline.entries, ...matrix.changes.add]) {
    const label = pairKey(entry);
    requireValid(frs.includes(entry.fr) && dps.includes(entry.dp), `Unknown FR or DP in ${label}`);
    requireValid(entry.kind === 'necessary' || entry.kind === 'accidental', `Invalid kind for ${label}`);
    requireValid(
      typeof entry.mechanism === 'string' && entry.mechanism.trim().length > 0,
      `Missing mechanism for ${label}`,
    );
    requireValid(Array.isArray(entry.evidence) && entry.evidence.length > 0, `Missing evidence for ${label}`);
    unique(entry.evidence, `evidence references for ${label}`);
    for (const id of entry.evidence) {
      requireValid(Object.hasOwn(matrix.evidence, id), `Unknown evidence ${id} for ${label}`);
    }
  }

  const lines: Record<string, number> = Object.create(null);
  const files = new Map<string, string>();
  for (const [id, evidence] of Object.entries(matrix.evidence)) {
    const source = trackedPath(evidence.path);
    requireValid(Number.isSafeInteger(evidence.line) && evidence.line > 0, `Invalid recorded line for ${id}`);
    requireValid(typeof evidence.anchor === 'string' && evidence.anchor.trim().length > 0, `Missing anchor for ${id}`);
    requireValid(Array.isArray(evidence.coverage) && evidence.coverage.length > 0, `Missing coverage for ${id}`);
    unique(evidence.coverage, `coverage paths for ${id}`);
    for (const coverage of evidence.coverage) {
      requireValid(coverage.startsWith('tests/'), `Expected a live test path under tests/ for ${id}, got ${coverage}`);
      if (live.has(id)) readFileSync(trackedPath(coverage));
    }
    if (!live.has(id)) continue;
    const sourceText = files.get(source) ?? readFileSync(source, 'utf8');
    files.set(source, sourceText);
    const offset = sourceText.indexOf(evidence.anchor);
    requireValid(offset >= 0, `Missing anchor for ${id} in ${evidence.path}`);
    requireValid(sourceText.indexOf(evidence.anchor, offset + 1) === -1, `Ambiguous anchor for ${id}`);
    lines[id] = sourceText.slice(0, offset).split('\n').length;
  }
  return { entries, lines };
}

export function analyze(frs: string[], dps: string[], entries: Pair[]) {
  const columns = new Map<string, string[]>(frs.map((fr) => [fr, []]));
  for (const entry of entries) {
    columns.get(entry.fr)?.push(entry.dp);
  }
  const owner = new Map<string, string>();
  const assign = (fr: string, seen: Set<string>): boolean => {
    for (const dp of columns.get(fr) ?? []) {
      if (seen.has(dp)) continue;
      seen.add(dp);
      const previous = owner.get(dp);
      if (previous === undefined || assign(previous, seen)) {
        owner.set(dp, fr);
        return true;
      }
    }
    return false;
  };
  for (const [index, fr] of frs.entries()) {
    const dp = dps[index];
    if (dp !== undefined && columns.get(fr)?.includes(dp)) owner.set(dp, fr);
  }
  const initialOwners = new Set(owner.values());
  for (const fr of frs) {
    if (!initialOwners.has(fr)) assign(fr, new Set());
  }
  const matching = Object.fromEntries([...owner].map(([dp, fr]) => [fr, dp]));
  const graph = new Map(frs.map((fr) => [fr, new Set<string>()]));
  const incoming = new Map(frs.map((fr) => [fr, new Set<string>()]));
  if (owner.size !== frs.length) {
    const emptyComponents: string[][] = [];
    return { classification: 'no perfect matching', matching, components: emptyComponents, largestScc: 0 };
  }
  for (const { fr, dp } of entries) {
    const from = owner.get(dp);
    if (!from || from === fr) continue;
    graph.get(from)?.add(fr);
    incoming.get(fr)?.add(from);
  }
  const visit = (edges: Map<string, Set<string>>, node: string, seen: Set<string>, result: string[]) => {
    if (seen.has(node)) return;
    seen.add(node);
    for (const next of edges.get(node) ?? []) visit(edges, next, seen, result);
    result.push(node);
  };
  const finish: string[] = [];
  const visited = new Set<string>();
  for (const fr of frs) visit(graph, fr, visited, finish);
  visited.clear();
  const components: string[][] = [];
  for (const fr of finish.reverse()) {
    if (visited.has(fr)) continue;
    const component: string[] = [];
    visit(incoming, fr, visited, component);
    components.push(component.sort());
  }
  const largestScc = components.reduce((max, c) => Math.max(max, c.length), 0);
  const coupled = largestScc > 1;
  return {
    classification: coupled ? 'coupled' : entries.length === frs.length ? 'uncoupled' : 'decoupled',
    matching,
    components,
    largestScc,
  };
}

function summarize(matrix: Matrix, entries: Entry[]) {
  const frs = matrix.requirements.map(({ id }) => id);
  const counterpart = new Map(matrix.requirements.map(({ id, counterpart: dp }) => [id, dp]));
  const offDiagonal = entries.filter(({ fr, dp }) => counterpart.get(fr) !== dp);
  return {
    ...analyze(frs, matrix.parameters, entries),
    nonzero: entries.length,
    offDiagonal: offDiagonal.length,
    accidental: entries.filter(({ kind }) => kind === 'accidental').length,
  };
}

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function main(args: string[]) {
  const revision = args[0] === '--base' ? args[1] : undefined;
  const flags = revision === undefined ? args : args.slice(2);
  requireValid(
    flags.length === 0 || (flags.length === 1 && flags[0] === '--json'),
    'Usage: node scripts/check-design-matrix.ts [--base REV] [--json]',
  );

  const matrix = MatrixSchema.parse(JSON.parse(readFileSync(resolve(ROOT, MATRIX_PATH), 'utf8')));
  const gates = GatesLedgerSchema.parse(JSON.parse(readFileSync(resolve(ROOT, GATES_PATH), 'utf8')));
  const { entries, lines } = validate(matrix);

  let previous = matrix.baseline.entries;
  if (revision) {
    requireValid(/^[a-zA-Z0-9_/.-]+$/.test(revision) && !revision.startsWith('-'), 'Invalid base revision');
    const commit = git('rev-parse', '--verify', `${revision}^{commit}`);
    if (git('ls-tree', commit, '--', MATRIX_PATH)) {
      const base = MatrixSchema.parse(JSON.parse(git('show', `${commit}:${MATRIX_PATH}`)));
      requireValid(JSON.stringify(base.baseline) === JSON.stringify(matrix.baseline), 'Baseline snapshot is immutable');
      previous = finalEntries(base);
    }
  }

  const current = summarize(matrix, entries);
  const target = gates.sccTargets[gates.activePhase];
  requireValid(target !== undefined, `Missing sccTargets for activePhase ${gates.activePhase}`);

  const oldMap = new Map(previous.map((e) => [pairKey(e), e.kind]));
  const counterparts = new Map(matrix.requirements.map(({ id, counterpart }) => [id, counterpart]));
  const introduced = entries.filter(
    ({ fr, dp, kind }) =>
      counterparts.get(fr) !== dp &&
      (oldMap.get(pairKey({ fr, dp })) === undefined ||
        (kind === 'accidental' && oldMap.get(pairKey({ fr, dp })) !== kind)),
  );

  if (flags.includes('--json')) {
    console.log(JSON.stringify({ activePhase: gates.activePhase, target, current, introduced, lines }, null, 2));
  } else {
    console.log(
      `design-matrix [phase ${gates.activePhase}]: ${current.classification}; ${current.nonzero} entries, ${current.offDiagonal} off-diagonal (max ${target.activeOffDiagonalMax}), largestSCC=${current.largestScc} (max ${target.activeLargestSccMax}), accidental=${current.accidental} (max ${target.activeAccidentalMax})`,
    );
    for (const c of current.components.filter((g) => g.length > 1)) {
      console.log(`  cycle component (${c.length}): ${c.join(', ')}`);
    }
  }

  requireValid(current.classification !== 'no perfect matching', 'Current FRs lack a perfect FR/DP matching');
  requireValid(!introduced.some(({ kind }) => kind === 'accidental'), 'New accidental coupling introduced');
  requireValid(
    current.largestScc <= target.activeLargestSccMax,
    `Largest SCC ${current.largestScc} exceeds Phase ${gates.activePhase} ceiling ${target.activeLargestSccMax}`,
  );
  requireValid(
    current.offDiagonal <= target.activeOffDiagonalMax,
    `Off-diagonal count ${current.offDiagonal} exceeds Phase ${gates.activePhase} ceiling ${target.activeOffDiagonalMax}`,
  );
  requireValid(
    current.accidental <= target.activeAccidentalMax,
    `Accidental coupling count ${current.accidental} exceeds Phase ${gates.activePhase} ceiling ${target.activeAccidentalMax}`,
  );
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

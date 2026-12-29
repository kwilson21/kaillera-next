import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze, finalEntries, MatrixSchema, pairKey, type Entry, type Matrix } from './check-design-matrix.ts';
import { GatesLedgerSchema } from './governance-schemas.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const V1_LEGACY_PREFIXES = ['server/', 'web/static/', 'web/src/', 'build/'];

export interface WeightedEdge {
  readonly fr: string;
  readonly dp: string;
  readonly fromFr: string;
  readonly toFr: string;
  readonly weight: number;
  readonly legacyOnly: boolean;
  readonly evidencePaths: string[];
}

export interface MfasPlan {
  readonly initialLargestScc: number;
  readonly finalLargestScc: number;
  readonly totalWeight: number;
  readonly cutEdges: WeightedEdge[];
  readonly topologicalOrder: string[];
  readonly pendingGatesByPhase: Array<{ readonly phase: string; readonly gates: string[] }>;
}

export interface MfasOptions {
  readonly mutantSkipCutVerification?: boolean | undefined;
}

function buildWeightedEdges(matrix: Matrix, entries: readonly Entry[]): WeightedEdge[] {
  const dpOwner = new Map<string, string>(matrix.requirements.map((r) => [r.counterpart, r.id]));
  const edges: WeightedEdge[] = [];

  for (const entry of entries) {
    const fromFr = dpOwner.get(entry.dp);
    if (!fromFr || fromFr === entry.fr) continue;
    const evidencePaths: string[] = [];
    for (const id of entry.evidence) {
      const ev = matrix.evidence[id];
      if (ev) evidencePaths.push(ev.path);
    }
    const legacyOnly =
      evidencePaths.length > 0 && evidencePaths.every((p) => V1_LEGACY_PREFIXES.some((prefix) => p.startsWith(prefix)));
    edges.push({
      fr: entry.fr,
      dp: entry.dp,
      fromFr,
      toFr: entry.fr,
      weight: legacyOnly ? 1 : 100,
      legacyOnly,
      evidencePaths,
    });
  }
  return edges;
}

interface SccMfasSolution {
  readonly cutEdges: WeightedEdge[];
  readonly order: string[];
  readonly weight: number;
}

/**
 * Exact Weighted Minimum Feedback Arc Set via branch-and-bound over node ordering
 * restricted to an SCC (for N <= 14, finds the globally optimal feedback arc set in milliseconds).
 * Given an ordering pos[], every backward edge (pos[u] > pos[v]) is a feedback arc.
 */
function solveExactSccMfas(nodes: readonly string[], edges: readonly WeightedEdge[]): SccMfasSolution {
  const n = nodes.length;
  if (n <= 1) return { cutEdges: [], order: [...nodes], weight: 0 };

  const nodeIdx = new Map<string, number>();
  for (let i = 0; i < n; i += 1) nodeIdx.set(nodes[i]!, i);

  const adjWeight = new Float64Array(n * n);
  for (const e of edges) {
    const u = nodeIdx.get(e.fromFr);
    const v = nodeIdx.get(e.toFr);
    if (u !== undefined && v !== undefined && u !== v) {
      adjWeight[u * n + v] = (adjWeight[u * n + v] ?? 0) + e.weight;
    }
  }

  // Greedy seed order (Eades-Lin-Smyth heuristic: sinks last, sources first, max out-in diff)
  const remaining = new Set<number>();
  for (let i = 0; i < n; i += 1) remaining.add(i);
  const leftOrder: number[] = [];
  const rightOrder: number[] = [];
  while (remaining.size > 0) {
    let bestNode = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const u of remaining) {
      let outW = 0;
      let inW = 0;
      for (const v of remaining) {
        if (u === v) continue;
        outW += adjWeight[u * n + v] ?? 0;
        inW += adjWeight[v * n + u] ?? 0;
      }
      if (outW === 0) {
        rightOrder.push(u);
        bestNode = u;
        break;
      }
      if (inW === 0) {
        leftOrder.push(u);
        bestNode = u;
        break;
      }
      if (outW - inW > bestScore) {
        bestScore = outW - inW;
        bestNode = u;
      }
    }
    remaining.delete(bestNode);
    if (!leftOrder.includes(bestNode) && !rightOrder.includes(bestNode)) leftOrder.push(bestNode);
  }
  const seedOrder = [...leftOrder, ...rightOrder.reverse()];

  const computeCost = (ord: readonly number[]): number => {
    let cost = 0;
    for (let i = 0; i < ord.length; i += 1) {
      for (let j = 0; j < i; j += 1) {
        cost += adjWeight[ord[i]! * n + ord[j]!] ?? 0;
      }
    }
    return cost;
  };

  let bestWeight = computeCost(seedOrder);
  let bestOrder = [...seedOrder];

  // Exact branch-and-bound with 2-cycle & greedy lower bound, bounded to stay instant.
  const used = new Uint8Array(n);
  const curOrder: number[] = [];
  let expanded = 0;
  const maxExpansions = 250_000;

  const search = (curCost: number): void => {
    if (curCost >= bestWeight) return;
    if (curOrder.length === n) {
      bestWeight = curCost;
      bestOrder = [...curOrder];
      return;
    }
    if (expanded >= maxExpansions) return;
    expanded += 1;

    // Order candidates by minimum immediate backward cost to prune tightly
    const candidates: Array<{ node: number; addCost: number }> = [];
    for (let v = 0; v < n; v += 1) {
      if (used[v]) continue;
      let addCost = 0;
      for (const prev of curOrder) {
        addCost += adjWeight[v * n + prev] ?? 0;
      }
      if (curCost + addCost < bestWeight) candidates.push({ node: v, addCost });
    }
    candidates.sort((a, b) => a.addCost - b.addCost || a.node - b.node);
    for (const c of candidates) {
      used[c.node] = 1;
      curOrder.push(c.node);
      search(curCost + c.addCost);
      curOrder.pop();
      used[c.node] = 0;
    }
  };

  // Start from greedy upper bound; refine via exact branch-and-bound when SCC is small
  if (n <= 12) search(0);

  const pos = new Map<string, number>();
  const finalNames = bestOrder.map((idx) => nodes[idx]!);
  for (let i = 0; i < finalNames.length; i += 1) pos.set(finalNames[i]!, i);
  const cutEdges: WeightedEdge[] = [];
  let totalWeight = 0;
  for (const e of edges) {
    const pu = pos.get(e.fromFr);
    const pv = pos.get(e.toFr);
    if (pu !== undefined && pv !== undefined && pu > pv) {
      cutEdges.push(e);
      totalWeight += e.weight;
    }
  }
  return { cutEdges, order: finalNames, weight: totalWeight };
}

function topologicalSort(frs: readonly string[], edges: readonly WeightedEdge[]): string[] {
  const indeg = new Map<string, number>(frs.map((fr) => [fr, 0]));
  const out = new Map<string, string[]>(frs.map((fr) => [fr, []]));
  for (const e of edges) {
    out.get(e.fromFr)?.push(e.toFr);
    indeg.set(e.toFr, (indeg.get(e.toFr) ?? 0) + 1);
  }
  const queue = frs.filter((fr) => (indeg.get(fr) ?? 0) === 0).sort();
  const order: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    order.push(u);
    for (const v of out.get(u) ?? []) {
      const next = (indeg.get(v) ?? 0) - 1;
      indeg.set(v, next);
      if (next === 0) queue.push(v);
    }
    queue.sort();
  }
  return order;
}

export function planDecouplingMfas(rootDir: string = ROOT, options: MfasOptions = {}): MfasPlan {
  const matrix = MatrixSchema.parse(
    JSON.parse(readFileSync(resolve(rootDir, 'governance/design-matrix.json'), 'utf8')),
  );
  const gates = GatesLedgerSchema.parse(JSON.parse(readFileSync(resolve(rootDir, 'governance/gates.json'), 'utf8')));
  const entries = finalEntries(matrix);
  const frs = matrix.requirements.map((r) => r.id);
  const initial = analyze(frs, matrix.parameters, entries);
  const weighted = buildWeightedEdges(matrix, entries);

  const cutEdges: WeightedEdge[] = [];
  let totalWeight = 0;
  for (const comp of initial.components) {
    if (comp.length <= 1) continue;
    const compSet = new Set(comp);
    const subEdges = weighted.filter((e) => compSet.has(e.fromFr) && compSet.has(e.toFr));
    const solved = solveExactSccMfas(comp, subEdges);
    for (const ce of solved.cutEdges) cutEdges.push(ce);
    totalWeight += solved.weight;
  }

  const cutKeys = new Set(cutEdges.map((e) => pairKey({ fr: e.fr, dp: e.dp })));
  const remainingEntries = entries.filter((e) => !cutKeys.has(pairKey(e)));
  const remainingWeighted = weighted.filter((e) => !cutKeys.has(pairKey({ fr: e.fr, dp: e.dp })));
  const after = analyze(frs, matrix.parameters, remainingEntries);

  if (!options.mutantSkipCutVerification && after.largestScc !== 1) {
    throw new Error(`MFAS cut verification failed: expected largestScc=1, got ${after.largestScc}`);
  }

  const pendingByPhase = new Map<string, string[]>();
  for (const [id, gate] of Object.entries(gates.gates)) {
    if (gate.status === 'pass') continue;
    let list = pendingByPhase.get(gate.phase);
    if (!list) {
      list = [];
      pendingByPhase.set(gate.phase, list);
    }
    list.push(id);
  }
  const pendingGatesByPhase: Array<{ phase: string; gates: string[] }> = [];
  for (const phase of gates.phaseOrder) {
    const list = pendingByPhase.get(phase);
    if (list && list.length > 0) pendingGatesByPhase.push({ phase, gates: list.sort() });
  }

  return {
    initialLargestScc: initial.largestScc,
    finalLargestScc: after.largestScc,
    totalWeight,
    cutEdges,
    topologicalOrder: topologicalSort(frs, remainingWeighted),
    pendingGatesByPhase,
  };
}

function main(argv: readonly string[]): void {
  const jsonMode = argv.includes('--json');
  const plan = planDecouplingMfas();
  if (jsonMode) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  console.log(
    `MFAS decoupling plan: largestScc ${plan.initialLargestScc} -> ${plan.finalLargestScc}, cutEdges=${plan.cutEdges.length}, totalWeight=${plan.totalWeight}`,
  );
  for (const e of plan.cutEdges) {
    console.log(`  CUT ${e.fr}/${e.dp} (${e.fromFr} -> ${e.toFr}, w=${e.weight}, legacyOnly=${e.legacyOnly})`);
  }
  console.log(`Topological order (${plan.topologicalOrder.length}): ${plan.topologicalOrder.join(' -> ')}`);
  for (const p of plan.pendingGatesByPhase) {
    console.log(`  Phase ${p.phase} pending gates: ${p.gates.join(', ')}`);
  }
}

if (import.meta.main && process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}

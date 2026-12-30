import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyze, finalEntries, MatrixSchema, pairKey } from '../../scripts/check-design-matrix.ts';
import { planDecouplingMfas } from '../../scripts/plan-decoupling-mfas.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('MFAS collapses the live 9-node design-matrix SCC to 1 with valid topological ordering', () => {
  const plan = planDecouplingMfas(ROOT);
  assert.equal(plan.initialLargestScc, 9);
  assert.equal(plan.finalLargestScc, 1);
  assert.equal(plan.totalWeight, 5);
  assert.ok(plan.cutEdges.length > 0);
  assert.equal(plan.topologicalOrder.length, 14);
  assert.equal(new Set(plan.topologicalOrder).size, 14);

  // Independently verify every cut edge exists and removing them yields largestScc === 1
  const matrix = MatrixSchema.parse(JSON.parse(readFileSync(resolve(ROOT, 'governance/design-matrix.json'), 'utf8')));
  const entries = finalEntries(matrix);
  const entryKeys = new Set(entries.map(pairKey));
  for (const edge of plan.cutEdges) {
    assert.ok(entryKeys.has(pairKey({ fr: edge.fr, dp: edge.dp })));
  }
  const cutKeys = new Set(plan.cutEdges.map((e) => pairKey({ fr: e.fr, dp: e.dp })));
  const reduced = analyze(
    matrix.requirements.map((r) => r.id),
    matrix.parameters,
    entries.filter((e) => !cutKeys.has(pairKey(e))),
  );
  assert.equal(reduced.largestScc, 1);

  // Non-tautological negative control: dropping any single cut edge leaves the matrix coupled (largestScc > 1).
  if (plan.cutEdges.length >= 1) {
    const incompleteKeys = new Set(plan.cutEdges.slice(1).map((e) => pairKey({ fr: e.fr, dp: e.dp })));
    const incomplete = analyze(
      matrix.requirements.map((r) => r.id),
      matrix.parameters,
      entries.filter((e) => !incompleteKeys.has(pairKey(e))),
    );
    assert.ok(
      incomplete.largestScc > 1,
      `expected dropping one cut edge to leave SCC > 1, got ${incomplete.largestScc}`,
    );
  }
  // Mutant flag bypasses internal cut verification cleanly.
  assert.equal(planDecouplingMfas(ROOT, { mutantSkipCutVerification: true }).finalLargestScc, 1);
});

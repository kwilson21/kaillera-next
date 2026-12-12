import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import test from 'node:test';

const PLAY_DIR = resolve(new URL('../../web/play', import.meta.url).pathname);

function findImportCycles(edges: ReadonlyMap<string, readonly string[]>): string[][] {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const dfs = (u: string): void => {
    state.set(u, 1);
    stack.push(u);
    for (const v of edges.get(u) ?? []) {
      const s = state.get(v);
      if (s === 1) cycles.push([...stack.slice(stack.indexOf(v)), v]);
      else if (s === undefined) dfs(v);
    }
    stack.pop();
    state.set(u, 2);
  };
  for (const u of edges.keys()) if (state.get(u) === undefined) dfs(u);
  return cycles;
}

function collectPlayEdges(): Map<string, string[]> {
  const files = readdirSync(PLAY_DIR)
    .filter((f) => f.endsWith('.ts'))
    .sort();
  const fileSet = new Set(files);
  const edges = new Map<string, string[]>();
  const re = /(?:from\s+|import\s*\(\s*|^\s*import\s+)['"](\.[^'"]+)['"]/gm;
  for (const file of files) {
    const src = readFileSync(join(PLAY_DIR, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const deps = new Set<string>();
    for (const m of src.matchAll(re)) {
      const spec = m[1];
      if (!spec) continue;
      const target = normalize(spec.replace(/^\.\//, '').replace(/^\.\.\/play\//, ''));
      if (fileSet.has(target)) deps.add(target);
    }
    edges.set(file, [...deps].sort());
  }
  return edges;
}

test('web/play modules have zero runtime, type-only, or re-export circular import cycles', () => {
  const edges = collectPlayEdges();
  assert.ok(edges.size >= 50, `expected >= 50 modules under web/play, got ${edges.size}`);
  const cycles = findImportCycles(edges);
  assert.deepEqual(
    cycles.map((c) => c.join(' -> ')),
    [],
    `Circular imports detected in web/play:\n${cycles.map((c) => c.join(' -> ')).join('\n')}`,
  );
});

test('K4 negative control: cycle detector catches runtime and type-only circular edges', () => {
  const seeded = new Map<string, string[]>([
    ['a.ts', ['b.ts']],
    ['b.ts', ['c.ts']],
    ['c.ts', ['a.ts']],
  ]);
  const cycles = findImportCycles(seeded);
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0]?.join(' -> '), 'a.ts -> b.ts -> c.ts -> a.ts');
});

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { posix, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function stripCommentsPreserveStrings(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g,
    (match) => (match.startsWith('//') || match.startsWith('/*') ? ' ' : match),
  );
}

function extractRelativeSpecifiers(source: string): string[] {
  const clean = stripCommentsPreserveStrings(source);
  const specs: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[*](?:\s+as\s+\w+)?|\{[^}]*\}|\w+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+\w+|\w+))*)\s+from\s*['"]([^'"]+)['"]/g,
    /\b(?:import|export)\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of clean.matchAll(re)) {
      const spec = m[1];
      if (spec && spec.startsWith('.')) specs.push(spec);
    }
  }
  return specs;
}

export function findTsImportCycles(files: ReadonlyMap<string, string>): string[] {
  const edges = new Map<string, string[]>();
  for (const [file, source] of files) {
    const dir = posix.dirname(file);
    const deps = new Set<string>();
    for (const spec of extractRelativeSpecifiers(source)) {
      const target = posix.normalize(posix.join(dir, spec));
      if (files.has(target)) deps.add(target);
    }
    edges.set(file, [...deps].sort());
  }

  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[] = [];

  const visit = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    for (const next of edges.get(node) ?? []) {
      const s = state.get(next) ?? 0;
      if (s === 1) {
        const idx = stack.indexOf(next);
        cycles.push([...stack.slice(idx), next].join(' -> '));
      } else if (s === 0) {
        visit(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const file of [...files.keys()].sort()) {
    if ((state.get(file) ?? 0) === 0) visit(file);
  }
  return cycles;
}

function collectTsFiles(dir: string, baseDir: string, out: Map<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, baseDir, out);
    else if (entry.name.endsWith('.ts'))
      out.set(relative(baseDir, full).replaceAll('\\', '/'), readFileSync(full, 'utf8'));
  }
}

describe('worker/src/do import DAG', () => {
  it('has zero runtime or type-only circular import cycles across all worker/src/do/*.ts modules', () => {
    const doDir = resolve(ROOT, 'worker/src/do');
    const files = new Map<string, string>();
    collectTsFiles(doDir, doDir, files);
    assert.ok(files.size >= 10, `expected >= 10 modules in worker/src/do, found ${files.size}`);
    const cycles = findTsImportCycles(files);
    assert.deepEqual(cycles, [], `Circular imports detected in worker/src/do:\n${cycles.join('\n')}`);
  });

  it('catches direct, type-only, and re-export circular import chains while allowing DAGs', () => {
    const directCycle = new Map([
      ['a.ts', "import { b } from './b.ts';"],
      ['b.ts', "import { a } from './a.ts';"],
    ]);
    assert.deepEqual(findTsImportCycles(directCycle), ['a.ts -> b.ts -> a.ts']);

    const typeAndReexportCycle = new Map([
      ['a.ts', "export { x } from './b.ts';"],
      ['b.ts', "import type { C } from './c.ts';"],
      ['c.ts', "import { y } from './a.ts';"],
    ]);
    assert.deepEqual(findTsImportCycles(typeAndReexportCycle), ['a.ts -> b.ts -> c.ts -> a.ts']);

    const dag = new Map([
      ['types.ts', 'export interface X {}'],
      ['b.ts', "import type { X } from './types.ts';"],
      ['a.ts', "import { b } from './b.ts';\nimport type { X } from './types.ts';"],
    ]);
    assert.deepEqual(findTsImportCycles(dag), []);
  });
});

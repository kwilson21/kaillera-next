import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROM_RUNNER_PATH = resolve(fileURLToPath(new URL('../../', import.meta.url)), '.github/workflows/rom-runner.yml');
const ALLOWED_TRIGGERS = new Set(['push', 'merge_group', 'workflow_dispatch']);
const SHA_PIN_RE = /^[^@\s]+@[0-9a-f]{40}$/;

function stripComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) {
      return line.slice(0, i);
    }
  }
  return line;
}

const unquote = (v: string): string => v.trim().replace(/^(["'])(.*)\1$/, '$2');

function parseWorkflow(yaml: string) {
  const triggers: string[] = [];
  const usesRefs: string[] = [];
  let romTwoPlayerEnv: string | null = null;
  let hasPullRequestExpr = false;
  let section: 'root' | 'on' | 'jobs' = 'root';
  let onIndent = -1;
  let jobsIndent = -1;
  let currentJob: string | null = null;
  let jobIndent = -1;
  let envMapIndent = -1;
  let blockIndent: number | null = null;

  for (const raw of yaml.split(/\r?\n/)) {
    const clean = stripComment(raw).trimEnd();
    if (!clean.trim()) continue;
    const indent = clean.match(/^ */)?.[0].length ?? 0;
    const trimmed = clean.trim();
    if (blockIndent !== null) {
      if (indent > blockIndent) continue;
      blockIndent = null;
    }
    if (/github\.event\.pull_request\b|github\.base_ref\b/.test(trimmed)) hasPullRequestExpr = true;
    const usesMatch = /^(?:-\s+)?uses:\s*(.+)$/.exec(trimmed);
    if (usesMatch?.[1]) usesRefs.push(unquote(usesMatch[1]));
    if (/:\s*[|>][-+]?\s*$/.test(trimmed)) blockIndent = indent;

    if (indent === 0) {
      envMapIndent = -1;
      currentJob = null;
      if (trimmed.startsWith('on:')) {
        const rest = trimmed.slice(3).trim();
        if (rest.startsWith('[') && rest.endsWith(']')) {
          triggers.push(...rest.slice(1, -1).split(',').map(unquote).filter(Boolean));
          section = 'root';
        } else if (rest) {
          triggers.push(unquote(rest));
          section = 'root';
        } else {
          section = 'on';
          onIndent = -1;
        }
      } else {
        section = trimmed === 'jobs:' ? 'jobs' : 'root';
        if (section === 'jobs') jobsIndent = -1;
      }
      continue;
    }
    if (section === 'on') {
      if (onIndent === -1) onIndent = indent;
      const key = indent === onIndent ? /^([A-Za-z0-9_-]+)\s*:/.exec(trimmed)?.[1] : undefined;
      if (key) triggers.push(key);
    } else if (section === 'jobs') {
      if (jobsIndent === -1) jobsIndent = indent;
      if (indent === jobsIndent) {
        currentJob = /^([A-Za-z0-9_-]+)\s*:/.exec(trimmed)?.[1] ?? null;
        jobIndent = -1;
        envMapIndent = -1;
      } else if (currentJob === 'rom-two-player') {
        if (jobIndent === -1) jobIndent = indent;
        if (envMapIndent !== -1 && indent > envMapIndent) {
          const name = /^name:\s*(.+)$/.exec(trimmed)?.[1];
          if (name) romTwoPlayerEnv = unquote(name);
        } else {
          envMapIndent = -1;
          const envMatch = indent === jobIndent ? /^environment:\s*(.*)$/.exec(trimmed) : null;
          if (envMatch) {
            const val = envMatch[1]?.trim() ?? '';
            if (val) romTwoPlayerEnv = unquote(val);
            else envMapIndent = indent;
          }
        }
      }
    }
  }
  return { triggers, romTwoPlayerEnv, usesRefs, hasPullRequestExpr };
}

export function validateRomRunnerWorkflow(yaml: string): string[] {
  const errors: string[] = [];
  const { triggers, romTwoPlayerEnv, usesRefs, hasPullRequestExpr } = parseWorkflow(yaml);
  if (triggers.length === 0) errors.push('Missing workflow `on:` triggers');
  for (const t of triggers) {
    if (!ALLOWED_TRIGGERS.has(t)) errors.push(`Disallowed trigger "${t}"`);
  }
  if (hasPullRequestExpr) errors.push('Workflow references pull_request event context or base_ref');
  if (romTwoPlayerEnv !== 'mac-rom-runner') {
    errors.push(`Job rom-two-player must declare environment: mac-rom-runner (got ${String(romTwoPlayerEnv)})`);
  }
  if (usesRefs.length === 0) errors.push('Expected at least one SHA-pinned `uses:` directive');
  for (const ref of usesRefs) {
    if (!SHA_PIN_RE.test(ref)) errors.push(`Unpinned action reference "${ref}" (must use 40-hex-char commit SHA)`);
  }
  return errors;
}

test('rom-runner.yml enforces trusted triggers, mac-rom-runner environment, and SHA-pinned actions', () => {
  assert.deepEqual(validateRomRunnerWorkflow(readFileSync(ROM_RUNNER_PATH, 'utf8')), []);
});

test('K4 negative controls fail red on missing environment, pull_request trigger, or unpinned uses', () => {
  const base = readFileSync(ROM_RUNNER_PATH, 'utf8');
  assert.match(
    validateRomRunnerWorkflow(base.replace('    environment: mac-rom-runner\n', '')).join('\n'),
    /environment: mac-rom-runner/,
  );
  assert.match(
    validateRomRunnerWorkflow(base.replace('environment: mac-rom-runner', 'environment: staging')).join('\n'),
    /environment: mac-rom-runner/,
  );
  assert.match(
    validateRomRunnerWorkflow(base.replace('  workflow_dispatch:\n', '  workflow_dispatch:\n  pull_request:\n')).join(
      '\n',
    ),
    /Disallowed trigger "pull_request"/,
  );
  assert.match(
    validateRomRunnerWorkflow(base.replace(/on:\n[\s\S]*?workflow_dispatch:\n/, 'on: [push, pull_request]\n')).join(
      '\n',
    ),
    /Disallowed trigger "pull_request"/,
  );
  assert.match(
    validateRomRunnerWorkflow(base.replace(/uses: actions\/checkout@[0-9a-f]{40}/, 'uses: actions/checkout@v7')).join(
      '\n',
    ),
    /Unpinned action reference/,
  );
  assert.match(
    validateRomRunnerWorkflow(
      base.replace(
        '      - uses: actions/checkout@',
        '      - uses: actions/setup-node@v7\n      - uses: actions/checkout@',
      ),
    ).join('\n'),
    /actions\/setup-node@v7/,
  );
});

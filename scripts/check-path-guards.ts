import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatesLedgerSchema } from './governance-schemas.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const FROZEN_V1_PREFIXES = [
  'web/static/netplay-rollback.js',
  'web/static/netplay-streaming.js',
  'web/static/play.js',
  'server/src/',
  'build/',
];

const NETPLAY_PATHS = [
  /^core\//,
  /^build\/kn_rollback\//,
  /^shared\/protocol\//,
  /^web\/netcode\//,
  /^web\/transport\//,
  /^web\/workers\//,
  /^web\/audio\//,
  /^web\/input\//,
  /^web\/static\/netplay-/,
  /^tests\/rb-two-player\.mjs$/,
  /^tests\/rollback-native\//,
];

export interface DiffEntry {
  status: string;
  path: string;
}

export interface PathGuardInput {
  diff: DiffEntry[];
  labels: Set<string>;
  activePhase: string;
  g1ToG5Passed: boolean;
}

export interface PathGuardResult {
  errors: string[];
  netplayTouched: boolean;
}

export function evaluatePathGuards(input: PathGuardInput): PathGuardResult {
  const errors: string[] = [];
  let netplayTouched = false;

  for (const { status, path: relPath } of input.diff) {
    if (NETPLAY_PATHS.some((re) => re.test(relPath))) {
      netplayTouched = true;
    }

    // K3 Rule 1: Deleting EmulatorJS requires G1-G5 passed in gates.json
    if (status === 'D' && relPath.startsWith('web/static/ejs/') && !input.g1ToG5Passed) {
      errors.push(
        `K3 violation: deleting EmulatorJS path "${relPath}" is blocked until G1-G5 are all "pass" in governance/gates.json`,
      );
    }

    // K3 Rule 2: Editing frozen v1 monoliths requires `v1-fix` label (Phase 3 deletion allowed once activePhase === '3')
    if (isFrozenV1Path(relPath)) {
      const allowedPhase3Delete = status === 'D' && (input.activePhase === '3' || input.activePhase === 'complete');
      if (!allowedPhase3Delete && !input.labels.has('v1-fix')) {
        errors.push(`K3 violation: modifying frozen v1 monolith "${relPath}" requires the "v1-fix" PR label`);
      }
    }

    // K3 Rule 3: Encore UI/queue/chat/patch paths blocked until Phase 3 closes
    if (isEncorePath(relPath) && input.activePhase !== 'complete') {
      errors.push(
        `K3 violation: Encore path "${relPath}" is strictly out of scope until activePhase === "complete" (currently "${input.activePhase}")`,
      );
    }
  }

  return { errors, netplayTouched };
}

function parseArgs(argv: string[]) {
  let base = '';
  let labelsRaw = process.env.PR_LABELS ?? '';
  let githubOutput = process.env.GITHUB_OUTPUT ?? '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base' && argv[i + 1]) base = argv[++i]!;
    else if (argv[i] === '--labels' && argv[i + 1]) labelsRaw = argv[++i]!;
    else if (argv[i] === '--github-output' && argv[i + 1]) githubOutput = argv[++i]!;
  }
  const labels = new Set(
    labelsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return { base, labels, githubOutput };
}

function getDiffEntries(base: string): DiffEntry[] {
  const args = base ? ['diff', '--name-status', `${base}...HEAD`] : ['status', '--porcelain'];
  const raw = execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  const entries: DiffEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    if (base) {
      const parts = line.split('\t');
      const status = parts[0]?.[0] ?? 'M';
      const filePath = status === 'R' ? (parts[2] ?? parts[1] ?? '') : (parts[1] ?? '');
      if (filePath) entries.push({ status, path: filePath });
    } else {
      const code = line.slice(0, 2).trim();
      const filePath = line.slice(3).trim();
      const status = code.includes('D') ? 'D' : code.includes('?') || code.includes('A') ? 'A' : 'M';
      if (filePath) entries.push({ status, path: filePath });
    }
  }
  return entries;
}

function isFrozenV1Path(relPath: string): boolean {
  return FROZEN_V1_PREFIXES.some((prefix) => (prefix.endsWith('/') ? relPath.startsWith(prefix) : relPath === prefix));
}

function isEncorePath(relPath: string): boolean {
  if (relPath === 'docs/encore.md') return false;
  return /(^|\/)encore(\/|$)/i.test(relPath) || /encore/i.test(relPath.split('/').pop() ?? '');
}

function main() {
  const { base, labels, githubOutput } = parseArgs(process.argv.slice(2));
  const gates = GatesLedgerSchema.parse(JSON.parse(readFileSync(resolve(ROOT, 'governance/gates.json'), 'utf8')));
  const diff = getDiffEntries(base);

  const g1ToG5Passed = (['G1', 'G2', 'G3', 'G4', 'G5'] as const).every((id) => gates.gates[id]?.status === 'pass');

  const { errors, netplayTouched } = evaluatePathGuards({
    diff,
    labels,
    activePhase: gates.activePhase,
    g1ToG5Passed,
  });

  if (githubOutput) {
    appendFileSync(githubOutput, `netplay_touched=${netplayTouched ? 'true' : 'false'}\n`);
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    process.exitCode = 1;
    return;
  }

  console.log(
    `Path guards check passed [filesChecked=${diff.length}, netplayTouched=${netplayTouched}, activePhase=${gates.activePhase}].`,
  );
}

if (import.meta.main) {
  main();
}

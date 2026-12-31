import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { V2_DIRS } from './check-import-boundaries.ts';
import {
  ContractsLedgerSchema,
  GatesLedgerSchema,
  InvariantMapSchema,
  RetireLedgerSchema,
  type ThresholdValue,
  phaseAtOrBefore,
  phaseStrictlyBefore,
} from './governance-schemas.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.mts', '.py', '.c', '.h']);
const LOC_SCAN_DIRS = [
  'web/src',
  'web/static',
  ...V2_DIRS.filter((d) => d.startsWith('web/')),
  'worker',
  'shared',
  'core',
  'server',
  'build/kn_rollback',
  'scripts',
];
const LOC_IGNORE_PREFIXES = ['web/static/ejs/', 'web/static/vendor/', 'web/static/dist/', 'core/softfloat/'];

const PackageManifestSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

function parseJsonFile<T>(relPath: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(readFileSync(resolve(ROOT, relPath), 'utf8')));
}

function walkFiles(dir: string, exts: Set<string>): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.venv' || entry.name === '__pycache__') continue;
      out.push(...walkFiles(full, exts));
    } else if (exts.has(extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

export const countLines = (text: string): number => text.split('\n').length - (text.endsWith('\n') ? 1 : 0);

export function checkLocViolations(rootDir: string, allowSet: ReadonlySet<string>): string[] {
  const errs: string[] = [];
  for (const relDir of LOC_SCAN_DIRS) {
    for (const file of walkFiles(resolve(rootDir, relDir), SOURCE_EXTS)) {
      const rel = relative(rootDir, file).replaceAll('\\', '/');
      if (LOC_IGNORE_PREFIXES.some((p) => rel.startsWith(p))) continue;
      const lines = countLines(readFileSync(file, 'utf8'));
      if (lines > 500 && !allowSet.has(rel)) {
        errs.push(`File ${rel} has ${lines} LOC (>500) and is not in owner-locked loc500Allowlist`);
      }
    }
  }
  return errs;
}

function checkNoNullThresholds(obj: Record<string, ThresholdValue>, gateId: string, errors: string[]): void {
  for (const [k, v] of Object.entries(obj)) {
    if (v === null) {
      errors.push(`Gate ${gateId} threshold "${k}" cannot be null for active/prior phase`);
    } else if (typeof v === 'object' && !Array.isArray(v)) {
      checkNoNullThresholds(v, `${gateId}.${k}`, errors);
    }
  }
}

function main() {
  const errors: string[] = [];

  const gates = parseJsonFile('governance/gates.json', GatesLedgerSchema);
  const contracts = parseJsonFile('governance/contracts.json', ContractsLedgerSchema);
  const retire = parseJsonFile('governance/retire.json', RetireLedgerSchema);
  const invMap = parseJsonFile('governance/invariant-retirement-map.json', InvariantMapSchema);

  const active = gates.activePhase;

  // 1. Gates ledger checks: zero null thresholds for active/prior phases; prior phases must all pass
  for (const [id, gate] of Object.entries(gates.gates)) {
    if (phaseAtOrBefore(gate.phase, active)) {
      checkNoNullThresholds(gate.thresholds, id, errors);
    }
    if (phaseStrictlyBefore(gate.phase, active) && gate.status !== 'pass') {
      errors.push(
        `Gate ${id} (phase ${gate.phase}) must be "pass" before activePhase "${active}" (currently "${gate.status}")`,
      );
    }
  }

  // 2. Contracts ledger checks: every contract due in active/prior phase must have passing status and existing test files
  const seenContractIds = new Set<string>();
  for (const c of contracts.contracts) {
    if (seenContractIds.has(c.id)) errors.push(`Duplicate contract id ${c.id}`);
    seenContractIds.add(c.id);
    if (phaseAtOrBefore(c.duePhase, active)) {
      if (c.status !== 'pass') {
        errors.push(`Contract ${c.id} (duePhase ${c.duePhase}) is "${c.status}" (must be "pass")`);
      }
      for (const testFile of c.testFiles) {
        if (!existsSync(resolve(ROOT, testFile))) {
          errors.push(`Contract ${c.id} references missing test file ${testFile}`);
        }
      }
      if (c.negativeControl && !existsSync(resolve(ROOT, c.negativeControl))) {
        errors.push(`Contract ${c.id} references missing negative control ${c.negativeControl}`);
      }
    }
  }

  // 3. Retire ledger checks: retired paths, workflow patterns, and symbols must be gone for retirePhase <= activePhase
  for (const item of retire.paths) {
    if (phaseAtOrBefore(item.retirePhase, active) && existsSync(resolve(ROOT, item.path))) {
      errors.push(`Retired path still exists in Phase ${active}: ${item.path} (retirePhase=${item.retirePhase})`);
    }
  }
  for (const wf of retire.workflows) {
    if (!phaseAtOrBefore(wf.duePhase, active)) continue;
    const wfPath = resolve(ROOT, wf.file);
    if (!existsSync(wfPath)) continue;
    const content = readFileSync(wfPath, 'utf8');
    const re = new RegExp(wf.forbiddenPattern);
    if (re.test(content)) {
      errors.push(
        `Workflow ${wf.file} still matches retired pattern /${wf.forbiddenPattern}/ (duePhase=${wf.duePhase})`,
      );
    }
  }
  for (const sym of retire.symbols) {
    if (!phaseAtOrBefore(sym.retirePhase, active)) continue;
    const re = new RegExp(sym.forbiddenRegex);
    const exts = new Set(sym.extensions);
    for (const target of sym.files) {
      const full = resolve(ROOT, target);
      if (!existsSync(full)) continue;
      const files = statSync(full).isDirectory() ? walkFiles(full, exts) : [full];
      for (const file of files) {
        const text = readFileSync(file, 'utf8');
        if (re.test(text)) {
          errors.push(`Retired symbol ${sym.id} matched in ${relative(ROOT, file)} (retirePhase=${sym.retirePhase})`);
        }
      }
    }
  }

  // 4. Dependency allowlist exact match against package.json
  const pkg = parseJsonFile('package.json', PackageManifestSchema);
  const actualDeps = Object.keys(pkg.dependencies ?? {}).sort();
  const actualDevDeps = Object.keys(pkg.devDependencies ?? {}).sort();
  const allowedDeps = [...gates.dependencyAllowlist.dependencies].sort();
  const allowedDevDeps = [...gates.dependencyAllowlist.devDependencies].sort();
  if (JSON.stringify(actualDeps) !== JSON.stringify(allowedDeps)) {
    errors.push(
      `package.json dependencies [${actualDeps.join(', ')}] do not match governance allowlist [${allowedDeps.join(', ')}]`,
    );
  }
  if (JSON.stringify(actualDevDeps) !== JSON.stringify(allowedDevDeps)) {
    errors.push(
      `package.json devDependencies [${actualDevDeps.join(', ')}] do not match governance allowlist [${allowedDevDeps.join(', ')}]`,
    );
  }

  // 5. 500-LOC exception allowlist check (non-growing)
  const allowSet = new Set(gates.loc500Allowlist.entries);
  if (allowSet.size !== gates.loc500Allowlist.entries.length) {
    errors.push('loc500Allowlist.entries contains duplicates');
  }
  if (gates.loc500Allowlist.entries.length > gates.loc500Allowlist.maxCount) {
    errors.push(
      `loc500Allowlist.entries (${gates.loc500Allowlist.entries.length}) exceeds maxCount (${gates.loc500Allowlist.maxCount})`,
    );
  }
  errors.push(...checkLocViolations(ROOT, allowSet));

  // 6. Invariant-retirement-map integrity check (100% coverage of 36681562^ + netplay-invariants.md)
  const quintCount = invMap.entries.filter((e) => e.sourceKind === 'quint').length;
  const dafnyCount = invMap.entries.filter((e) => e.sourceKind === 'dafny').length;
  const netplayCount = invMap.entries.filter((e) => e.sourceKind === 'netplay-invariants').length;
  if (quintCount !== invMap.summary.quintCount || quintCount < 82) {
    errors.push(`Invariant map quintCount mismatch: found ${quintCount}, summary=${invMap.summary.quintCount}`);
  }
  if (dafnyCount !== invMap.summary.dafnyCount || dafnyCount < 41) {
    errors.push(`Invariant map dafnyCount mismatch: found ${dafnyCount}, summary=${invMap.summary.dafnyCount}`);
  }
  if (netplayCount !== invMap.summary.netplayInvariantCount || netplayCount < 12) {
    errors.push(
      `Invariant map netplayInvariantCount mismatch: found ${netplayCount}, summary=${invMap.summary.netplayInvariantCount}`,
    );
  }
  const uniqueSources = new Set(invMap.entries.map((e) => e.source));
  if (uniqueSources.size !== invMap.entries.length) {
    errors.push('Duplicate source entry in governance/invariant-retirement-map.json');
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(`GOVERNANCE ERROR: ${err}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `Governance ledger check passed [phase=${active}, contracts=${contracts.contracts.length}, retirePaths=${retire.paths.length}, invariantsMapped=${invMap.entries.length}, loc500=${gates.loc500Allowlist.entries.length}/${gates.loc500Allowlist.maxCount}].`,
  );
}

if (import.meta.main) main();

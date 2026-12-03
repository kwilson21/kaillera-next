import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCAN_DIRS = ['worker/src', 'worker/migrations'];
const SCAN_EXTS = new Set(['.ts', '.sql']);

const FORBIDDEN_PATTERNS: ReadonlyArray<{ id: string; regex: RegExp; message: string }> = [
  {
    id: 'SQL-NO-DELETE-UPDATE-LIMIT',
    regex: /\b(?:DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b[^;]*\bLIMIT\b/is,
    message: 'DELETE/UPDATE ... LIMIT is non-portable between D1 and OpenOrange SQLite',
  },
  {
    id: 'SQL-NO-MATH-FUNCS',
    regex: /(?<!Math\.)\b(?:SIN|COS|TAN|ASIN|ACOS|ATAN|POW|POWER|SQRT|EXP|LN|LOG10|CEIL|FLOOR|MOD)\s*\(/i,
    message: 'SQLite math extension functions are non-portable across D1/OpenOrange builds',
  },
  {
    id: 'DO-ALARM-NEEDS-WAKE-EVAL',
    regex: /\.setAlarm\s*\(/,
    message: 'Verify wake-time deadline re-evaluation comment (`// portable-deadline-reeval`) accompanies setAlarm()',
  },
];

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (SCAN_EXTS.has(extname(entry.name))) out.push(full);
  }
  return out;
}

function main() {
  const errors: string[] = [];
  let checked = 0;

  for (const relDir of SCAN_DIRS) {
    for (const file of walk(resolve(ROOT, relDir))) {
      checked += 1;
      const rel = relative(ROOT, file).replaceAll('\\', '/');
      const content = readFileSync(file, 'utf8');
      for (const rule of FORBIDDEN_PATTERNS) {
        if (!rule.regex.test(content)) continue;
        if (rule.id === 'DO-ALARM-NEEDS-WAKE-EVAL' && content.includes('portable-deadline-reeval')) continue;
        errors.push(`[${rule.id}] ${rel}: ${rule.message}`);
      }
    }
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    process.exitCode = 1;
    return;
  }

  console.log(`Portable SQL check passed (${checked} files scanned under worker/).`);
}

main();

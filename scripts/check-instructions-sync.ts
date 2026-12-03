import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatesLedgerSchema } from './governance-schemas.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;

function main() {
  const gates = GatesLedgerSchema.parse(JSON.parse(readFileSync(resolve(ROOT, 'governance/gates.json'), 'utf8')));
  const errors: string[] = [];
  const phaseMarker = `**Active Redesign Phase:** \`${gates.activePhase}\``;

  for (const file of INSTRUCTION_FILES) {
    const full = resolve(ROOT, file);
    if (!existsSync(full)) {
      errors.push(`K5 violation: required instruction file ${file} is missing`);
      continue;
    }
    const content = readFileSync(full, 'utf8');
    if (!content.includes('docs/adr.md')) {
      errors.push(`K5 violation: ${file} must reference docs/adr.md`);
    }
    if (!content.includes(phaseMarker)) {
      errors.push(`K5 violation: ${file} is out of sync with governance/gates.json (expected "${phaseMarker}")`);
    }
    if (!content.includes('Stop on Red Ledger or Failed Gate')) {
      errors.push(`K5 violation: ${file} must include the "Stop on Red Ledger or Failed Gate" rule`);
    }
    if (/payloads\.py|window\.KNCore|plain scripts in `web\/static\/` use IIFEs/.test(content)) {
      errors.push(`K5 violation: ${file} still contains retired legacy IIFE/payloads.py instructions`);
    }
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    process.exitCode = 1;
    return;
  }

  console.log(`Instruction sync check passed (AGENTS.md & CLAUDE.md synced to Phase ${gates.activePhase}).`);
}

main();

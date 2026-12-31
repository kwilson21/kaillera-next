import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatesLedgerSchema, JobHealthSchema, phaseAtOrBefore } from './governance-schemas.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

export function checkScheduledJobs(rootDir: string = ROOT, nowMs: number = Date.now()) {
  const gates = GatesLedgerSchema.parse(JSON.parse(readFileSync(resolve(rootDir, 'governance/gates.json'), 'utf8')));
  const errors: string[] = [];
  let activeChecked = 0;

  for (const [jobName, cfg] of Object.entries(gates.scheduledJobs)) {
    if (!phaseAtOrBefore(cfg.activeFromPhase, gates.activePhase)) continue;
    activeChecked += 1;

    const healthPath = resolve(rootDir, cfg.healthFile);
    if (!existsSync(healthPath)) {
      errors.push(`K6 violation: scheduled job "${jobName}" missing health file ${cfg.healthFile}`);
      continue;
    }

    const health = JobHealthSchema.parse(JSON.parse(readFileSync(healthPath, 'utf8')));
    if (/^bootstrap-initial\b/i.test(health.runId)) {
      errors.push(`K6 violation: scheduled job "${jobName}" has bootstrap-initial stamp (runId=${health.runId})`);
    }
    if (health.lastConclusion !== 'success') {
      errors.push(`K6 violation: scheduled job "${jobName}" last run conclusion was "${health.lastConclusion}"`);
    }

    const ageHours = (nowMs - Date.parse(health.lastSuccessAt)) / 3_600_000;
    if (!Number.isFinite(ageHours) || ageHours > cfg.maxAgeHours) {
      errors.push(
        `K6 violation: scheduled job "${jobName}" is overdue (${ageHours.toFixed(1)}h > max ${cfg.maxAgeHours}h; lastSuccessAt=${health.lastSuccessAt})`,
      );
    }
  }

  return { errors, activeChecked };
}

function main() {
  const { errors, activeChecked } = checkScheduledJobs();
  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    process.exitCode = 1;
    return;
  }

  console.log(`Scheduled-job health check passed (${activeChecked} active job(s) healthy).`);
}

if (import.meta.main) main();

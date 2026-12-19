import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from '../shared/zod-jitless.ts';
import { isValidHttpOrigin, isValidWsOrigin } from '../web/site/runtime-config.ts';
import {
  DEFAULT_MAX_BACKUP_AGE_HOURS,
  DEFAULT_TIMEOUT_MS,
  checkFreshBackup,
  diagnoseEndpoints,
  evaluatePreflightChecks,
  fetchBounded,
  runLiveVerify,
  runPreflight,
  type CheckResult,
  type DiagnoseOptions,
  type PreflightOptions,
  type ProbeReport,
  type VerifyOptions,
} from './failover-checks.ts';

export {
  DEFAULT_MAX_BACKUP_AGE_HOURS,
  DEFAULT_TIMEOUT_MS,
  checkFreshBackup,
  diagnoseEndpoints,
  evaluatePreflightChecks,
  runLiveVerify,
  runPreflight,
  type CheckResult,
  type DiagnoseOptions,
  type PreflightOptions,
  type ProbeReport,
  type VerifyOptions,
};

export const DEFAULT_FAILOVER_STATE_PATH = 'deploy/openorange/failover-state.json';
export const DEFAULT_DESEC_API = 'https://desec.io/api/v1';

export const FailoverTargetSchema = z.enum(['cloudflare', 'home-box']);
const SfuProviderSchema = z.enum(['cloudflare-realtime', 'livekit']);
export type FailoverTarget = z.infer<typeof FailoverTargetSchema>;

export const FailoverStateSchema = z
  .object({
    activeTarget: FailoverTargetSchema,
    frontendHost: z.enum(['cloudflare', 'github-pages']),
    apiOrigin: z.string().refine(isValidHttpOrigin, { message: 'Invalid apiOrigin' }),
    wsOrigin: z.string().refine(isValidWsOrigin, { message: 'Invalid wsOrigin' }),
    sfuProvider: z.enum(['cloudflare-realtime', 'livekit']),
    updatedAt: z.string().min(1).max(64),
    reason: z.string().min(1).max(200),
  })
  .strict();
export type FailoverState = z.infer<typeof FailoverStateSchema>;

export interface RenderedRuntimeConfig {
  readonly activeTarget: FailoverTarget;
  readonly apiOrigin: string;
  readonly wsOrigin: string;
  readonly sfuProvider: 'cloudflare-realtime' | 'livekit';
}

export interface RuntimeConfigOverrides {
  readonly target?: FailoverTarget | undefined;
  readonly apiOrigin?: string | undefined;
  readonly wsOrigin?: string | undefined;
  readonly sfuProvider?: 'cloudflare-realtime' | 'livekit' | undefined;
}

export interface DesecRrsetPayload {
  readonly subname: string;
  readonly type: 'A' | 'AAAA' | 'CNAME';
  readonly ttl: number;
  readonly records: readonly string[];
}

export function renderRuntimeConfig(
  base: FailoverState,
  overrides: RuntimeConfigOverrides = {},
): RenderedRuntimeConfig {
  const apiOrigin = overrides.apiOrigin !== undefined ? overrides.apiOrigin : base.apiOrigin;
  const wsOrigin = overrides.wsOrigin !== undefined ? overrides.wsOrigin : base.wsOrigin;
  if (!isValidHttpOrigin(apiOrigin)) throw new Error(`Invalid apiOrigin: ${apiOrigin}`);
  if (!isValidWsOrigin(wsOrigin)) throw new Error(`Invalid wsOrigin: ${wsOrigin}`);
  return {
    activeTarget: overrides.target ?? base.activeTarget,
    apiOrigin,
    wsOrigin,
    sfuProvider: overrides.sfuProvider ?? base.sfuProvider,
  };
}

export function buildDesecRrsetPatch(
  subname: string,
  type: 'A' | 'AAAA' | 'CNAME',
  records: readonly string[],
  ttl: number = 60,
): DesecRrsetPayload {
  const cleanSub = subname.trim().toLowerCase();
  if (cleanSub.length > 0 && !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(cleanSub)) {
    throw new Error(`Invalid DNS subname: ${subname}`);
  }
  if (records.length === 0) throw new Error('DNS records list cannot be empty');
  const cleanRecords: string[] = [];
  for (const r of records) {
    const trimmed = r.trim();
    if (!trimmed) throw new Error('DNS record value cannot be blank');
    cleanRecords.push(type === 'CNAME' && !trimmed.endsWith('.') ? `${trimmed}.` : trimmed);
  }
  return { subname: cleanSub, type, ttl: Math.max(60, Math.floor(ttl)), records: cleanRecords };
}

const BOOLEAN_FLAGS = new Set(['dry-run', 'json']);

function parseFlags(argv: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith('--')) continue;
    const key = tok.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      out.set(key, 'true');
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Flag --${key} requires a value`);
    }
    out.set(key, next);
    i += 1;
  }
  return out;
}

function emit(
  payload: ProbeReport | RenderedRuntimeConfig | { readonly ok: boolean; readonly actions: readonly string[] },
  asJson: boolean,
): void {
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if ('checks' in payload) {
    for (const c of payload.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}: ${c.detail}`);
    return;
  }
  console.log(JSON.stringify(payload, null, 2));
}

async function applyDesecPatch(domain: string, payload: DesecRrsetPayload, token: string): Promise<void> {
  const res = await fetchBounded(fetch, `${DEFAULT_DESEC_API}/domains/${encodeURIComponent(domain)}/rrsets/`, {
    method: 'PATCH',
    headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify([payload]),
  });
  if (!res.ok) {
    throw new Error(`deSEC DNS patch failed: HTTP ${res.status} ${await res.text()}`);
  }
}

async function main(): Promise<void> {
  const [cmd = '', ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  const asJson = flags.get('json') === 'true';
  const dryRun = flags.get('dry-run') === 'true';

  if (cmd === 'render-config') {
    const statePath = resolve(flags.get('state') ?? DEFAULT_FAILOVER_STATE_PATH);
    const outPath = resolve(flags.get('out') ?? '/tmp/runtime-config.json');
    const base = FailoverStateSchema.parse(JSON.parse(readFileSync(statePath, 'utf8')));
    const targetRaw = flags.get('target');
    const sfuRaw = flags.get('sfu-provider');
    const rendered = renderRuntimeConfig(base, {
      target: targetRaw ? FailoverTargetSchema.parse(targetRaw) : undefined,
      apiOrigin: flags.get('api-origin'),
      wsOrigin: flags.get('ws-origin'),
      sfuProvider: sfuRaw !== undefined ? SfuProviderSchema.parse(sfuRaw) : undefined,
    });
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(rendered, null, 2)}\n`);
    emit(rendered, asJson);
    return;
  }

  if (cmd === 'diagnose') {
    const report = await diagnoseEndpoints({
      cloudflareUrl: flags.get('cloudflare-url') ?? 'https://kaillera-next-v2.cloudflare-rxi8d.workers.dev',
      pagesUrl: flags.get('pages-url'),
      homeUrl: flags.get('home-url'),
    });
    emit(report, asJson);
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === 'preflight') {
    const target = FailoverTargetSchema.parse(flags.get('target') ?? 'home-box');
    const apiUrl = flags.get('api-url') ?? '';
    const pagesUrl = flags.get('pages-url') ?? '';
    if (!apiUrl || !pagesUrl) throw new Error('preflight requires --api-url and --pages-url');
    const report = await runPreflight({
      target,
      apiUrl,
      pagesUrl,
      origin: flags.get('origin') ?? pagesUrl,
      backupDir: flags.get('backup-dir'),
      maxBackupAgeHours: flags.has('max-backup-age-hours') ? Number(flags.get('max-backup-age-hours')) : undefined,
    });
    emit(report, asJson);
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === 'verify') {
    const target = FailoverTargetSchema.parse(flags.get('target') ?? 'home-box');
    const pagesUrl = flags.get('pages-url') ?? '';
    if (!pagesUrl) throw new Error('verify requires --pages-url');
    const report = await runLiveVerify({
      target,
      pagesUrl,
      expectedApiOrigin: flags.get('api-origin') ?? '',
    });
    emit(report, asJson);
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === 'cutover' || cmd === 'rollback') {
    const target: FailoverTarget =
      cmd === 'rollback' ? 'cloudflare' : FailoverTargetSchema.parse(flags.get('target') ?? 'home-box');
    const apiOrigin = target === 'cloudflare' ? '' : (flags.get('api-origin') ?? '');
    const wsOrigin = target === 'cloudflare' ? '' : (flags.get('ws-origin') ?? '');
    const sfuProvider = target === 'cloudflare' ? 'cloudflare-realtime' : 'livekit';
    const pagesUrl = flags.get('pages-url') ?? '';
    const actions: string[] = [];

    if (target === 'home-box' && !dryRun) {
      if (!apiOrigin || !pagesUrl) throw new Error('cutover --target home-box requires --api-origin and --pages-url');
      const pre = await runPreflight({
        target,
        apiUrl: apiOrigin,
        pagesUrl,
        origin: flags.get('origin') ?? pagesUrl,
        backupDir: flags.get('backup-dir'),
      });
      if (!pre.ok) {
        emit(pre, asJson);
        process.exitCode = 1;
        return;
      }
      actions.push('preflight:passed');
    }

    const dnsDomain = flags.get('dns-domain');
    const dnsSub = flags.get('dns-subname');
    const dnsType = flags.get('dns-type');
    const dnsValue = flags.get('dns-value');
    const anyDnsFlag =
      dnsDomain !== undefined || dnsSub !== undefined || dnsType !== undefined || dnsValue !== undefined;
    let dnsPatch: { readonly domain: string; readonly sub: string; readonly payload: DesecRrsetPayload } | null = null;
    if (anyDnsFlag) {
      if (
        !dnsDomain ||
        dnsSub === undefined ||
        (dnsType !== 'A' && dnsType !== 'AAAA' && dnsType !== 'CNAME') ||
        !dnsValue
      ) {
        throw new Error(
          'All of --dns-domain, --dns-subname, --dns-type (A|AAAA|CNAME), and --dns-value are required together',
        );
      }
      dnsPatch = {
        domain: dnsDomain,
        sub: dnsSub,
        payload: buildDesecRrsetPatch(dnsSub, dnsType, [dnsValue], 60),
      };
      if (!dryRun && !process.env.DESEC_TOKEN) {
        throw new Error('DESEC_TOKEN env var required when --dns-* flags are set');
      }
    }

    const ghArgs = [
      'workflow',
      'run',
      'deploy-gh-pages.yml',
      '--ref',
      'main',
      '-f',
      `active_target=${target}`,
      '-f',
      `api_origin=${apiOrigin}`,
      '-f',
      `ws_origin=${wsOrigin}`,
      '-f',
      `sfu_provider=${sfuProvider}`,
    ];
    if (dryRun) {
      actions.push(`dry-run:gh ${ghArgs.join(' ')}`);
    } else {
      execFileSync('gh', ghArgs, { stdio: 'inherit' });
      actions.push(`dispatched:deploy-gh-pages.yml:${target}`);
    }

    if (dnsPatch) {
      if (dryRun) {
        actions.push(`dry-run:desec-patch:${dnsPatch.domain}:${JSON.stringify(dnsPatch.payload)}`);
      } else {
        try {
          await applyDesecPatch(dnsPatch.domain, dnsPatch.payload, process.env.DESEC_TOKEN!);
          actions.push(`desec-patched:${dnsPatch.sub}.${dnsPatch.domain}`);
        } catch (err) {
          console.warn(
            `[failover] WARNING: Pages workflow deploy-gh-pages.yml (${target}) was already dispatched, but deSEC DNS patch failed.`,
          );
          throw err;
        }
      }
    }
    emit({ ok: true, actions }, asJson);
    return;
  }

  throw new Error('Usage: node scripts/failover.ts <diagnose|preflight|render-config|cutover|verify|rollback> [flags]');
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[failover] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}

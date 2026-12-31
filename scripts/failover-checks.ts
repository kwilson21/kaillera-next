import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from '../shared/zod-jitless.ts';

export const FailoverTargetSchema = z.enum(['cloudflare', 'home-box']);
export type FailoverTarget = z.infer<typeof FailoverTargetSchema>;

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BACKUP_AGE_HOURS = 48;

export interface CheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly status?: number | undefined;
  readonly detail: string;
}

export interface ProbeReport {
  readonly ok: boolean;
  readonly checks: readonly CheckResult[];
}

export interface DiagnoseOptions {
  readonly cloudflareUrl?: string | undefined;
  readonly pagesUrl?: string | undefined;
  readonly homeUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface PreflightOptions {
  readonly target: FailoverTarget;
  readonly apiUrl: string;
  readonly pagesUrl: string;
  readonly origin: string;
  readonly backupDir?: string | undefined;
  readonly maxBackupAgeHours?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface VerifyOptions {
  readonly target: FailoverTarget;
  readonly pagesUrl: string;
  readonly expectedApiOrigin: string;
  readonly timeoutMs?: number | undefined;
}

export function evaluatePreflightChecks(checks: readonly CheckResult[]): ProbeReport {
  return { ok: checks.length > 0 && checks.every((c) => c.ok), checks };
}

export async function fetchBounded(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timer);
  }
}

async function probeUrl(
  name: string,
  url: string,
  fetchImpl: typeof fetch,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<CheckResult> {
  try {
    const res = await fetchBounded(fetchImpl, url, init, timeoutMs);
    return {
      name,
      ok: res.ok,
      status: res.status,
      detail: res.ok ? `HTTP ${res.status}` : `Unexpected HTTP ${res.status}`,
    };
  } catch (err) {
    return { name, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function diagnoseEndpoints(
  opts: DiagnoseOptions,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<ProbeReport> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const tasks: Promise<CheckResult>[] = [];
  if (opts.cloudflareUrl) {
    const base = opts.cloudflareUrl.replace(/\/+$/, '');
    tasks.push(probeUrl('cloudflare-health', `${base}/health`, fetchImpl, {}, timeoutMs));
    tasks.push(probeUrl('cloudflare-list', `${base}/list`, fetchImpl, {}, timeoutMs));
  }
  if (opts.pagesUrl) {
    const base = opts.pagesUrl.replace(/\/+$/, '');
    tasks.push(probeUrl('pages-root', `${base}/`, fetchImpl, {}, timeoutMs));
    tasks.push(probeUrl('pages-runtime-config', `${base}/runtime-config.json`, fetchImpl, {}, timeoutMs));
  }
  if (opts.homeUrl) {
    const base = opts.homeUrl.replace(/\/+$/, '');
    tasks.push(probeUrl('home-health', `${base}/health`, fetchImpl, {}, timeoutMs));
    tasks.push(probeUrl('home-list', `${base}/list`, fetchImpl, {}, timeoutMs));
  }
  return evaluatePreflightChecks(await Promise.all(tasks));
}

export function checkFreshBackup(backupDir: string, maxAgeHours: number, nowMs: number = Date.now()): CheckResult {
  const metaPath = resolve(backupDir, 'latest.json');
  if (!existsSync(metaPath)) {
    return { name: 'd1-backup-freshness', ok: false, detail: `Missing backup stamp at ${metaPath}` };
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(metaPath, 'utf8'));
    const parsed = z.object({ createdAt: z.string().min(1), file: z.string().min(1) }).safeParse(raw);
    if (!parsed.success) return { name: 'd1-backup-freshness', ok: false, detail: 'Malformed latest.json' };
    const createdMs = Date.parse(parsed.data.createdAt);
    if (!Number.isFinite(createdMs)) {
      return { name: 'd1-backup-freshness', ok: false, detail: `Invalid createdAt: ${parsed.data.createdAt}` };
    }
    const ageHours = (nowMs - createdMs) / 3_600_000;
    const ok = ageHours >= -1 && ageHours <= maxAgeHours;
    return {
      name: 'd1-backup-freshness',
      ok,
      detail: ok
        ? `Fresh (${ageHours.toFixed(1)}h <= ${maxAgeHours}h): ${parsed.data.file}`
        : `Stale (${ageHours.toFixed(1)}h > ${maxAgeHours}h): ${parsed.data.file}`,
    };
  } catch (err) {
    return { name: 'd1-backup-freshness', ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function runPreflight(
  opts: PreflightOptions,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<ProbeReport> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiBase = opts.apiUrl.replace(/\/+$/, '');
  const pagesBase = opts.pagesUrl.replace(/\/+$/, '');
  const checks: CheckResult[] = [];
  checks.push(await probeUrl('api-health', `${apiBase}/health`, fetchImpl, {}, timeoutMs));
  checks.push(await probeUrl('api-list', `${apiBase}/list`, fetchImpl, {}, timeoutMs));
  try {
    const pre = await fetchBounded(
      fetchImpl,
      `${apiBase}/api/v2/rooms`,
      { method: 'OPTIONS', headers: { Origin: opts.origin } },
      timeoutMs,
    );
    const acao = pre.headers.get('access-control-allow-origin');
    const ok = pre.status === 204 && acao === opts.origin;
    checks.push({
      name: 'api-cors-preflight',
      ok,
      status: pre.status,
      detail: ok ? `Allows ${opts.origin}` : `HTTP ${pre.status}, ACAO=${String(acao)}`,
    });
  } catch (err) {
    checks.push({ name: 'api-cors-preflight', ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
  checks.push(await probeUrl('pages-root', `${pagesBase}/`, fetchImpl, {}, timeoutMs));
  checks.push(await probeUrl('pages-coi-sw', `${pagesBase}/coi-sw.js`, fetchImpl, {}, timeoutMs));
  checks.push(await probeUrl('pages-core-manifest', `${pagesBase}/core/core-manifest.json`, fetchImpl, {}, timeoutMs));
  checks.push(await probeUrl('pages-core-wasm', `${pagesBase}/core/kn_core_webgl2.wasm`, fetchImpl, {}, timeoutMs));
  if (opts.backupDir) {
    checks.push(checkFreshBackup(opts.backupDir, opts.maxBackupAgeHours ?? DEFAULT_MAX_BACKUP_AGE_HOURS, opts.nowMs));
  }
  return evaluatePreflightChecks(checks);
}

export async function runLiveVerify(
  opts: VerifyOptions,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<ProbeReport> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pagesBase = opts.pagesUrl.replace(/\/+$/, '');
  const checks: CheckResult[] = [];
  for (const [name, rel] of [
    ['pages-root', '/'],
    ['pages-play', '/play.html'],
    ['pages-coi-sw', '/coi-sw.js'],
    ['pages-core-wasm', '/core/kn_core_webgl2.wasm'],
  ] as const) {
    checks.push(await probeUrl(name, `${pagesBase}${rel}`, fetchImpl, {}, timeoutMs));
  }
  try {
    const cfgRes = await fetchBounded(fetchImpl, `${pagesBase}/runtime-config.json`, { cache: 'no-store' }, timeoutMs);
    if (!cfgRes.ok) {
      checks.push({ name: 'runtime-config-match', ok: false, status: cfgRes.status, detail: `HTTP ${cfgRes.status}` });
    } else {
      const cfgRaw: unknown = await cfgRes.json();
      const parsed = z
        .object({ activeTarget: z.string().optional(), apiOrigin: z.string().default('') })
        .safeParse(cfgRaw);
      const ok =
        parsed.success &&
        parsed.data.apiOrigin === opts.expectedApiOrigin &&
        (parsed.data.activeTarget === undefined || parsed.data.activeTarget === opts.target);
      checks.push({
        name: 'runtime-config-match',
        ok,
        status: cfgRes.status,
        detail: ok
          ? `target=${opts.target} apiOrigin=${opts.expectedApiOrigin || '<same-origin>'}`
          : `Mismatch: ${JSON.stringify(cfgRaw)}`,
      });
    }
  } catch (err) {
    checks.push({
      name: 'runtime-config-match',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
  const apiBase = (opts.expectedApiOrigin || pagesBase).replace(/\/+$/, '');
  checks.push(await probeUrl('active-api-health', `${apiBase}/health`, fetchImpl, {}, timeoutMs));
  checks.push(await probeUrl('active-api-list', `${apiBase}/list`, fetchImpl, {}, timeoutMs));
  return evaluatePreflightChecks(checks);
}

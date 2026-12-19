import { z } from '../../shared/zod-jitless.ts';

export const DEFAULT_RUNTIME_CONFIG_PATH = '/runtime-config.json';
export const RUNTIME_CONFIG_META_NAME = 'kn-runtime-config';
export const RUNTIME_CONFIG_TIMEOUT_MS = 2_500;

interface MetaDocLike {
  readonly querySelector?: (selector: string) => { readonly getAttribute: (name: string) => string | null } | null;
}

export function readRuntimeConfigMetaPath(
  doc: MetaDocLike | undefined = typeof document !== 'undefined' ? document : undefined,
): string | null {
  const raw = doc?.querySelector?.(`meta[name="${RUNTIME_CONFIG_META_NAME}"]`)?.getAttribute('content')?.trim() ?? '';
  return raw.length > 0 ? raw : null;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

function isValidOrigin(raw: string, allowedProtocols: readonly [string, string]): boolean {
  if (raw === '') return true;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.origin !== raw) {
    // Allow explicit ws/wss origin equality since URL.origin returns "null" for ws:/wss: in some runtimes.
    const expected = `${parsed.protocol}//${parsed.host}`;
    if (expected !== raw) return false;
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') return false;
  if (parsed.search !== '' || parsed.hash !== '') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.protocol === allowedProtocols[0]) return true;
  return parsed.protocol === allowedProtocols[1] && isLoopbackHost(parsed.hostname);
}

export function isValidHttpOrigin(raw: string): boolean {
  return isValidOrigin(raw, ['https:', 'http:']);
}

export function isValidWsOrigin(raw: string): boolean {
  return isValidOrigin(raw, ['wss:', 'ws:']);
}

export const RuntimeConfigSchema = z
  .object({
    activeTarget: z.string().min(1).max(64).optional(),
    apiOrigin: z.string().refine(isValidHttpOrigin, { message: 'Invalid apiOrigin' }).default(''),
    wsOrigin: z.string().refine(isValidWsOrigin, { message: 'Invalid wsOrigin' }).default(''),
    sfuProvider: z.enum(['cloudflare-realtime', 'livekit']).optional(),
  })
  .strict();

export interface RuntimeConfig {
  readonly apiOrigin: string;
  readonly wsOrigin: string;
  readonly activeTarget?: string | undefined;
  readonly sfuProvider?: 'cloudflare-realtime' | 'livekit' | undefined;
}

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  apiOrigin: '',
  wsOrigin: '',
};

const BACKEND_EXACT_PATHS = new Set(['/list', '/health']);

export function isBackendApiPath(path: string): boolean {
  if (!path.startsWith('/')) return false;
  const qIdx = path.indexOf('?');
  const hIdx = path.indexOf('#');
  const cut = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
  const pathname = cut === -1 ? path : path.slice(0, cut);
  if (BACKEND_EXACT_PATHS.has(pathname)) return true;
  return pathname.startsWith('/api/') || pathname.startsWith('/room/') || pathname.startsWith('/admin/api/');
}

export async function loadRuntimeConfig(
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  configPath: string = DEFAULT_RUNTIME_CONFIG_PATH,
  timeoutMs: number = RUNTIME_CONFIG_TIMEOUT_MS,
): Promise<RuntimeConfig> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(configPath, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return DEFAULT_RUNTIME_CONFIG;
    const raw: unknown = await res.json();
    const parsed = RuntimeConfigSchema.safeParse(raw);
    if (!parsed.success) return DEFAULT_RUNTIME_CONFIG;
    return parsed.data;
  } catch {
    return DEFAULT_RUNTIME_CONFIG;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export function resolveApiUrl(url: string, config?: RuntimeConfig): string {
  if (!config || !config.apiOrigin || !isBackendApiPath(url)) return url;
  return `${config.apiOrigin}${url}`;
}

export function resolveAbsoluteApiUrl(
  path: string,
  config?: RuntimeConfig,
  origin: string = globalThis.location?.origin ?? '',
): string {
  if (config?.apiOrigin) return `${config.apiOrigin}${path}`;
  return `${origin}${path}`;
}

export function resolveWsUrl(
  path: string,
  config?: RuntimeConfig,
  loc?: { readonly protocol: string; readonly host: string },
): string {
  if (config?.wsOrigin) return `${config.wsOrigin}${path}`;
  if (config?.apiOrigin) {
    const wsBase = config.apiOrigin.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
    return `${wsBase}${path}`;
  }
  const activeLoc = loc ?? globalThis.location;
  const proto = activeLoc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${activeLoc.host}${path}`;
}

export function createRuntimeFetch(baseFetch: typeof fetch, config: RuntimeConfig): typeof fetch {
  if (!config.apiOrigin) return baseFetch;
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (typeof input === 'string') {
      return baseFetch(resolveApiUrl(input, config), init);
    }
    return baseFetch(input, init);
  };
}

export async function loadOptionalRuntimeConfig(
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  doc?: MetaDocLike,
  timeoutMs: number = RUNTIME_CONFIG_TIMEOUT_MS,
): Promise<RuntimeConfig> {
  const metaPath = readRuntimeConfigMetaPath(doc);
  if (!metaPath) return DEFAULT_RUNTIME_CONFIG;
  return loadRuntimeConfig(fetchImpl, metaPath, timeoutMs);
}

export function createDeferredRuntimeFetch(
  baseFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  configPromise?: Promise<RuntimeConfig>,
  configPath?: string,
): typeof fetch {
  const resolvedPath = configPath ?? readRuntimeConfigMetaPath();
  if (!configPromise && !resolvedPath) return baseFetch;
  let pending: Promise<RuntimeConfig> | null = configPromise ?? null;
  const getConfig = (): Promise<RuntimeConfig> => {
    if (pending === null) pending = loadRuntimeConfig(baseFetch, resolvedPath ?? DEFAULT_RUNTIME_CONFIG_PATH);
    return pending;
  };
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (typeof input === 'string' && isBackendApiPath(input)) {
      const cfg = await getConfig();
      return baseFetch(resolveApiUrl(input, cfg), init);
    }
    return baseFetch(input, init);
  };
}

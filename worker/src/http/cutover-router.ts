import { z } from '../../../shared/zod-jitless.ts';

export type CutoverEngine = 'v1' | 'v2';

export interface CutoverV1StateAdapter {
  getActiveCount(): number;
  hasRoom(roomId: string): boolean;
}

export interface CutoverStatus {
  defaultEngine: CutoverEngine;
  activeV1Rooms: number;
  zeroV1RoomsSince: number | null;
}

export interface CutoverRouterOptions {
  v1Url: string;
  v2Url: string;
  v1State: CutoverV1StateAdapter;
  initialEngine?: CutoverEngine;
  nowMs?: () => number;
  fetcher?: typeof fetch;
  isAuthorizedAdmin?: (req: Request) => boolean;
}

export interface CutoverRouter {
  fetch(req: Request): Promise<Response>;
  getStatus(): CutoverStatus;
  getRoomEngine(roomId: string): CutoverEngine | null;
}

const CutoverFlagBodySchema = z
  .object({
    defaultEngine: z.enum(['v1', 'v2']),
  })
  .strict();

const CreatedRoomSchema = z.object({
  roomId: z.string().min(1),
});

const HOP_BY_HOP_HEADERS = ['host', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'upgrade'];
const ROOM_LOOKUP_RE = /^\/room\/([A-Za-z0-9_-]+)$/;
const V1_CLOSE_RE = /^\/api\/rooms\/([A-Za-z0-9_-]+)\/close$/;
const V2_ROOM_RE = /^\/api\/v2\/rooms\/([A-Za-z0-9_-]+)/;

function trimTrailingSlash(baseUrl: string): string {
  return baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
}

type CutoverJsonPayload = CutoverStatus | { defaultEngine: CutoverEngine; activeV1Rooms: number } | { error: string };

function jsonResponse(payload: CutoverJsonPayload, status: number, extraHeaders?: Headers): Response {
  const headers = extraHeaders ? new Headers(extraHeaders) : new Headers();
  headers.set('Content-Type', 'application/json');
  return new Response(JSON.stringify(payload), { status, headers });
}

function isWebSocketUpgrade(req: Request): boolean {
  return req.headers.get('upgrade')?.toLowerCase() === 'websocket';
}

function sanitizeWebSocketHeaders(source: Headers): Headers {
  const out = new Headers(source);
  out.delete('host');
  out.delete('content-length');
  return out;
}

function sanitizeForwardHeaders(source: Headers): Headers {
  const out = new Headers(source);
  for (const name of HOP_BY_HOP_HEADERS) {
    out.delete(name);
  }
  return out;
}

function resolveCreationEngine(url: URL, headers: Headers, fallback: CutoverEngine): CutoverEngine {
  const queryEngine = url.searchParams.get('engine');
  if (queryEngine === 'v1' || queryEngine === 'v2') return queryEngine;
  const headerEngine = headers.get('x-kn-engine');
  if (headerEngine === 'v1' || headerEngine === 'v2') return headerEngine;
  return fallback;
}

export function createCutoverRouter(opts: CutoverRouterOptions): CutoverRouter {
  const v1Base = trimTrailingSlash(opts.v1Url);
  const v2Base = trimTrailingSlash(opts.v2Url);
  const v1State = opts.v1State;
  const nowMs = opts.nowMs ?? (() => Date.now());
  const fetcher = opts.fetcher ?? fetch;
  const isAuthorizedAdmin = opts.isAuthorizedAdmin;

  let defaultEngine: CutoverEngine = opts.initialEngine ?? 'v1';
  let zeroV1RoomsSince: number | null = null;
  const roomAffinity = new Map<string, CutoverEngine>();

  async function forwardRequest(
    targetBase: string,
    pathname: string,
    search: string,
    method: string,
    headers: Headers,
    bodyBytes: ArrayBuffer | undefined,
  ): Promise<{ status: number; headers: Headers; body: ArrayBuffer }> {
    const init: RequestInit = {
      method,
      headers: sanitizeForwardHeaders(headers),
    };
    if (bodyBytes !== undefined && method !== 'GET' && method !== 'HEAD') {
      init.body = bodyBytes;
    }
    const upstream = await fetcher(`${targetBase}${pathname}${search}`, init);
    const body = await upstream.arrayBuffer();
    return { status: upstream.status, headers: upstream.headers, body };
  }

  function getStatus(): CutoverStatus {
    return {
      defaultEngine,
      activeV1Rooms: v1State.getActiveCount(),
      zeroV1RoomsSince,
    };
  }

  function getRoomEngine(roomId: string): CutoverEngine | null {
    const mapped = roomAffinity.get(roomId);
    if (mapped) return mapped;
    if (v1State.hasRoom(roomId)) return 'v1';
    return null;
  }

  async function handleFlagUpdate(req: Request): Promise<Response> {
    if (!isAuthorizedAdmin || !isAuthorizedAdmin(req)) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }
    let rawText = '';
    try {
      rawText = await req.text();
    } catch {
      return jsonResponse({ error: 'Invalid defaultEngine' }, 400);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText || '{}');
    } catch {
      return jsonResponse({ error: 'Invalid defaultEngine' }, 400);
    }
    const parsed = CutoverFlagBodySchema.safeParse(parsedJson);
    if (!parsed.success) {
      return jsonResponse({ error: 'Invalid defaultEngine' }, 400);
    }
    defaultEngine = parsed.data.defaultEngine;
    return jsonResponse({ defaultEngine, activeV1Rooms: v1State.getActiveCount() }, 200);
  }

  async function handleRoomCreate(req: Request, url: URL): Promise<Response> {
    const targetEngine = resolveCreationEngine(url, req.headers, defaultEngine);
    const upstreamPath = targetEngine === 'v2' ? '/api/v2/rooms' : '/api/rooms';
    const targetBase = targetEngine === 'v2' ? v2Base : v1Base;
    const bodyBytes = await req.arrayBuffer();
    const fwdHeaders = new Headers();
    fwdHeaders.set('content-type', 'application/json');
    const proxied = await forwardRequest(targetBase, upstreamPath, '', 'POST', fwdHeaders, bodyBytes);
    if (proxied.status === 201) {
      try {
        const text = new TextDecoder().decode(proxied.body);
        const created = CreatedRoomSchema.safeParse(JSON.parse(text));
        if (created.success) {
          roomAffinity.set(created.data.roomId, targetEngine);
          if (targetEngine === 'v1') {
            zeroV1RoomsSince = null;
          }
        }
      } catch {
        // Ignore unparseable 201 body while preserving upstream response.
      }
    }
    const respHeaders = new Headers();
    respHeaders.set('Content-Type', 'application/json');
    respHeaders.set('X-Routed-Engine', targetEngine);
    return new Response(proxied.body, { status: proxied.status, headers: respHeaders });
  }

  async function fetchHandler(req: Request): Promise<Response> {
    const url = new URL(req.url, 'http://127.0.0.1');
    const { pathname, search } = url;

    if (req.method === 'GET' && pathname === '/_cutover/status') {
      return jsonResponse(getStatus(), 200);
    }

    if (req.method === 'POST' && pathname === '/_cutover/flag') {
      return handleFlagUpdate(req);
    }

    if (req.method === 'POST' && pathname === '/api/rooms/create') {
      return handleRoomCreate(req, url);
    }

    const roomLookup = ROOM_LOOKUP_RE.exec(pathname);
    if (req.method === 'GET' && roomLookup) {
      const roomId = roomLookup[1] ?? '';
      const engine: CutoverEngine = roomAffinity.get(roomId) ?? (v1State.hasRoom(roomId) ? 'v1' : 'v2');
      const targetBase = engine === 'v1' ? v1Base : v2Base;
      const proxied = await forwardRequest(targetBase, pathname, search, 'GET', new Headers(), undefined);
      const respHeaders = new Headers();
      respHeaders.set('Content-Type', proxied.headers.get('content-type') ?? 'application/json');
      respHeaders.set('X-Routed-Engine', engine);
      return new Response(proxied.body, { status: proxied.status, headers: respHeaders });
    }

    const v1Close = V1_CLOSE_RE.exec(pathname);
    if (req.method === 'POST' && v1Close) {
      const roomId = v1Close[1] ?? '';
      const proxied = await forwardRequest(v1Base, pathname, '', 'POST', new Headers(), undefined);
      if (proxied.status === 200) {
        roomAffinity.delete(roomId);
        if (v1State.getActiveCount() === 0) {
          zeroV1RoomsSince = nowMs();
        }
      }
      const respHeaders = new Headers();
      respHeaders.set('Content-Type', 'application/json');
      return new Response(proxied.body, { status: proxied.status, headers: respHeaders });
    }

    if (req.method === 'GET' && (pathname === '/list' || pathname === '/api/stats')) {
      const proxied = await forwardRequest(v2Base, pathname, search, 'GET', new Headers(), undefined);
      const respHeaders = new Headers();
      respHeaders.set('Content-Type', proxied.headers.get('content-type') ?? 'application/json');
      return new Response(proxied.body, { status: proxied.status, headers: respHeaders });
    }

    if (pathname.startsWith('/api/v2/')) {
      const roomMatch = V2_ROOM_RE.exec(pathname);
      const roomId = roomMatch?.[1];
      if (roomId && (roomAffinity.get(roomId) === 'v1' || v1State.hasRoom(roomId))) {
        return jsonResponse({ error: 'Room belongs to v1 engine' }, 409);
      }
      if (isWebSocketUpgrade(req)) {
        const wsHeaders = sanitizeWebSocketHeaders(req.headers);
        return fetcher(`${v2Base}${pathname}${search}`, {
          method: req.method,
          headers: wsHeaders,
        });
      }
      const bodyBytes = req.method !== 'GET' && req.method !== 'HEAD' ? await req.arrayBuffer() : undefined;
      const proxied = await forwardRequest(v2Base, pathname, search, req.method, req.headers, bodyBytes);
      const respHeaders = new Headers();
      respHeaders.set('Content-Type', proxied.headers.get('content-type') ?? 'application/json');
      respHeaders.set('X-Routed-Engine', 'v2');
      return new Response(proxied.body, { status: proxied.status, headers: respHeaders });
    }

    return jsonResponse({ error: 'Not found' }, 404);
  }

  return {
    fetch: fetchHandler,
    getStatus,
    getRoomEngine,
  };
}

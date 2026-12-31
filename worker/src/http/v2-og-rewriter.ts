import { RoomIdSchema, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import { findKnownRom } from '../../../shared/roms/known-roms.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import { extractClientIp } from '../auth/client-ip.ts';
import type { LobbyDirectoryAdapter, RoomDirectoryAdapter } from './api-schemas.ts';
import { getIsolateRouteLimiters, lookupWithMissGuard, type WorkerRouteLimiters } from './rate-limit.ts';

export interface HtmlRewriterElement {
  remove(): void;
  append(content: string, options?: { readonly html?: boolean }): void;
}
export interface HtmlRewriterHandler {
  element(element: HtmlRewriterElement): void;
}
export interface HtmlRewriterLike {
  on(selector: string, handler: HtmlRewriterHandler): HtmlRewriterLike;
  transform(response: Response): Response;
}
export interface R2ObjectWithOptionalBody {
  readonly size?: number;
  readonly body?: { cancel?(): Promise<void> } | null;
  arrayBuffer?(): Promise<ArrayBuffer>;
}
export interface R2BucketWithHead {
  get(key: string): Promise<R2ObjectWithOptionalBody | null>;
  head?(key: string): Promise<R2ObjectWithOptionalBody | null>;
}
export interface V2AssetRouteDeps {
  readonly assetsFetcher?: ((request: Request) => Promise<Response>) | undefined;
  readonly rooms?: Pick<RoomDirectoryAdapter, 'getRoomView'> | undefined;
  readonly lobby?: Pick<LobbyDirectoryAdapter, 'getList'> | undefined;
  readonly ogPreviewsBucket?: R2BucketWithHead | undefined;
  readonly htmlRewriterFactory?: (() => HtmlRewriterLike) | undefined;
  readonly isProd?: boolean | undefined;
  readonly trustedClientIpHeader?: string | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly routeLimiters?: WorkerRouteLimiters | undefined;
}

type OgRouteKind = 'home' | 'join' | 'play';
interface CfGlobalsWithHtmlRewriter {
  readonly HTMLRewriter?: new () => HtmlRewriterLike;
  readonly Response?: typeof Response;
}

const GAME_FAMILY_NAMES = new Map<string, string>([
  ['ssb64', 'Super Smash Bros.'],
  ['smash-remix', 'Smash Remix'],
]);
const GAME_OG_CARD_IDS = new Set(['ssb64', 'smash-remix']);

const OG_SELECTOR = 'meta[property^="og:"], meta[name="twitter:card"]';
const OG_META_TAG_RE =
  /<meta\b[^>]*(?:\bproperty\s*=\s*(?:"og:[^"]*"|'og:[^']*')|\bname\s*=\s*(?:"twitter:card"|'twitter:card'))[^>]*\/?>[ \t]*\r?\n?/gi;
const ATTR_ESC = new Map<string, string>([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
  ["'", '&#39;'],
]);

export function escapeHtmlAttr(value: string): string {
  return value.replaceAll(/[&<>"']/g, (ch) => ATTR_ESC.get(ch) ?? ch);
}

function matchOgRoute(pathname: string): OgRouteKind | null {
  if (pathname === '/' || pathname === '/index.html') return 'home';
  if (pathname === '/join' || pathname === '/join/') return 'join';
  if (pathname === '/play' || pathname === '/play/' || pathname === '/play.html' || pathname === '/play/play-v2.html') {
    return 'play';
  }
  return null;
}

function getDefaultRewriterFactory(): (() => HtmlRewriterLike) | null {
  const cfGlobals: CfGlobalsWithHtmlRewriter = globalThis;
  const Ctor = cfGlobals.HTMLRewriter;
  return typeof Ctor === 'function' ? () => new Ctor() : null;
}

async function roomHasLiveFrame(roomId: string, deps: V2AssetRouteDeps): Promise<boolean> {
  const key = `og-previews/${roomId}.jpg`;
  if (deps.ogPreviewsBucket) {
    try {
      if (typeof deps.ogPreviewsBucket.head === 'function') {
        const meta = await deps.ogPreviewsBucket.head(key);
        return Boolean(meta && (meta.size === undefined || meta.size > 0));
      }
      const obj = await deps.ogPreviewsBucket.get(key);
      if (!obj) return false;
      const nonEmpty =
        obj.size !== undefined ? obj.size > 0 : obj.arrayBuffer ? (await obj.arrayBuffer()).byteLength > 0 : true;
      void obj.body?.cancel?.().catch(() => {});
      return nonEmpty;
    } catch {
      return false;
    }
  }
  if (deps.lobby) {
    try {
      return (await deps.lobby.getList()).some((r) => r.room_code === roomId && r.frame_url != null);
    } catch {
      return false;
    }
  }
  return false;
}

async function buildOgMetaBlock(
  requestUrl: URL,
  routeKind: OgRouteKind,
  deps: V2AssetRouteDeps,
  requestHeaders?: Headers,
): Promise<string> {
  const origin = requestUrl.origin;
  const rawRoom = requestUrl.searchParams.get('room');
  const idCheck = rawRoom ? RoomIdSchema.safeParse(rawRoom) : null;
  const roomId = idCheck?.success ? idCheck.data : null;
  const spectate = requestUrl.searchParams.get('spectate') === '1';
  const query = roomId ? `?room=${encodeURIComponent(roomId)}${spectate ? '&spectate=1' : ''}` : '';
  const ogUrl = routeKind === 'home' ? `${origin}/` : `${origin}/${routeKind}${query}`;

  let view: RoomView | null = null;
  if (routeKind !== 'home' && roomId && deps.rooms) {
    const rooms = deps.rooms;
    const ip = extractClientIp(requestHeaders ?? new Headers(), Boolean(deps.isProd), deps.trustedClientIpHeader);
    const limiters = deps.routeLimiters ?? getIsolateRouteLimiters();
    const now = deps.nowMs ? deps.nowMs() : Date.now();
    try {
      const lookup = await lookupWithMissGuard(ip, now, limiters, async () => {
        const fetched = await rooms.getRoomView(roomId);
        return fetched && fetched.state !== 'closed' && fetched.listed && !fetched.hasPassword ? fetched : null;
      });
      view = lookup.ok ? lookup.view : null;
    } catch {
      view = null;
    }
  }

  const ogEligible = Boolean(
    view &&
    view.state === 'playing' &&
    view.listed &&
    !view.hasPassword &&
    view.captureAllowed &&
    view.seats.some((s) => s.connected),
  );
  const hasFrame = ogEligible && roomId !== null ? await roomHasLiveFrame(roomId, deps) : false;
  const publicOpenRoom = Boolean(
    view && roomId !== null && view.state !== 'closed' && view.listed && !view.hasPassword,
  );
  const cardGameId =
    publicOpenRoom && view
      ? ((view.romSha256 ? findKnownRom(view.romSha256)?.gameId : null) ?? view.gameId ?? null)
      : null;
  const hasGameCard = !hasFrame && cardGameId !== null && GAME_OG_CARD_IDS.has(cardGameId);
  const ogImage =
    hasFrame && roomId !== null
      ? `${origin}/api/v2/rooms/${encodeURIComponent(roomId)}/og.jpg`
      : hasGameCard && cardGameId !== null
        ? `${origin}/static/og/cards/${cardGameId}-${spectate ? 'watch' : 'play'}.jpg`
        : `${origin}/static/og/home.png`;

  let ogTitle = 'kaillera-next';
  let ogDescription = 'Play retro games online with friends — no install needed';
  if (publicOpenRoom && view && roomId !== null) {
    const rawHost =
      view.seats.find((s) => s.pid === view.roomOwnerId)?.name ??
      view.seats.find((s) => s.pid !== null)?.name ??
      roomId;
    const hostLabel = sanitizeUserText(rawHost, 32) || roomId;
    const gameLabel =
      (view.romSha256 ? findKnownRom(view.romSha256)?.game : null) ??
      (view.romName ? sanitizeUserText(view.romName, 64) : null) ??
      (view.gameId ? (GAME_FAMILY_NAMES.get(view.gameId) ?? sanitizeUserText(view.gameId, 64)) : '');
    const lead = spectate ? `Come watch! ${hostLabel} is playing` : `Ready to fight? ${hostLabel} is waiting`;
    ogTitle = gameLabel ? `${lead} · ${gameLabel}` : lead;
    ogDescription = 'kaillera-next — play retro games online with friends';
  }

  const tags: ReadonlyArray<readonly [string, string, string]> = [
    ['property', 'og:title', ogTitle],
    ['property', 'og:description', ogDescription],
    ['property', 'og:image', ogImage],
    ['property', 'og:image:type', hasFrame || hasGameCard ? 'image/jpeg' : 'image/png'],
    ['property', 'og:image:width', hasFrame ? '640' : '1200'],
    ['property', 'og:image:height', hasFrame ? '480' : '630'],
    ['property', 'og:url', ogUrl],
    ['property', 'og:type', 'website'],
    ['name', 'twitter:card', 'summary_large_image'],
  ];
  return tags
    .map(([attr, key, val]) => `<meta ${attr}="${escapeHtmlAttr(key)}" content="${escapeHtmlAttr(val)}" />`)
    .join('\n    ');
}

export async function maybeRewriteOgHtml(
  method: string,
  requestUrl: URL,
  res: Response,
  deps: V2AssetRouteDeps,
  requestHeaders?: Headers,
): Promise<Response> {
  const routeKind = matchOgRoute(requestUrl.pathname);
  if (!routeKind || res.status < 200 || res.status >= 300) return res;
  if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) return res;

  if (method === 'HEAD') {
    void res.body?.cancel?.().catch(() => {});
    return new Response(null, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) });
  }
  if (method !== 'GET') return res;

  const metaBlock = await buildOgMetaBlock(requestUrl, routeKind, deps, requestHeaders);
  const factory = deps.htmlRewriterFactory ?? getDefaultRewriterFactory();
  if (factory) {
    const transformed = factory()
      .on(OG_SELECTOR, { element: (el) => el.remove() })
      .on('head', { element: (el) => el.append(`${metaBlock}\n`, { html: true }) })
      .transform(res);
    const headers = new Headers(transformed.headers);
    headers.delete('Content-Length');
    return new Response(transformed.body, {
      status: transformed.status,
      statusText: transformed.statusText,
      headers,
    });
  }

  const html = await res.text();
  const rewritten = /<\/head>/i.test(html)
    ? html.replace(OG_META_TAG_RE, '').replace(/<\/head>/i, () => `    ${metaBlock}\n  </head>`)
    : html;
  const headers = new Headers(res.headers);
  headers.delete('Content-Length');
  return new Response(rewritten, { status: res.status, statusText: res.statusText, headers });
}

/** Bounded request helper and the narrow DOM/fetch shapes the v2 `/join` page uses (Stage 3 S2). */
import { z } from '../../shared/zod-jitless.ts';

/** What `Response.json()` can hold: the page parses it with a schema before using any of it. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** The part of a `GET /room/:id` answer the page reads. */
export interface RoomLookup {
  readonly status: string;
  readonly player_count: number;
  readonly max_players: number;
  readonly host_name: string | null;
  readonly game_id: string | null;
  readonly romName: string | null;
  readonly closed: boolean;
  readonly hasPassword?: boolean;
  readonly hostReturnDeadline?: number | null;
  readonly serverTime?: number | null;
  readonly returnDeadline?: number | null;
  readonly slot?: number | null;
}

const optionalText = z.string().nullable().catch(null);
const RoomLookupSchema = z.object({
  status: z.string(),
  player_count: z.number(),
  max_players: z.number(),
  host_name: optionalText,
  game_id: optionalText,
  romName: optionalText,
  closed: z.boolean().catch(false),
  hasPassword: z.boolean().optional(),
  hostReturnDeadline: z.number().nullable().optional(),
  serverTime: z.number().nullable().optional(),
  returnDeadline: z.number().nullable().optional(),
  slot: z.number().nullable().optional(),
});
const CreatedRoomSchema = z.object({ roomId: z.string().min(1) });

/** A room answer that fits, or null (treated as no answer by the caller). */
export function parseRoomLookup(body: JsonValue): RoomLookup | null {
  const parsed = RoomLookupSchema.safeParse(body);
  if (!parsed.success) return null;
  const { hostReturnDeadline: h, serverTime: s, returnDeadline: r, slot, hasPassword, ...rest } = parsed.data;
  let out: RoomLookup = rest;
  if (hasPassword !== undefined) out = { ...out, hasPassword };
  if (h !== undefined) out = { ...out, hostReturnDeadline: h };
  if (s !== undefined) out = { ...out, serverTime: s };
  if (r !== undefined) out = { ...out, returnDeadline: r };
  if (slot !== undefined) out = { ...out, slot };
  return out;
}

/** The new room's code from `POST /api/v2/rooms`, or null when the answer has none. */
export function parseCreatedRoom(body: JsonValue): string | null {
  const parsed = CreatedRoomSchema.safeParse(body);
  return parsed.success ? parsed.data.roomId : null;
}

/** Wall-clock deadline for every request this page makes, and how often an open room is re-read. */
export const REQUEST_DEADLINE_MS = 8_000;
export const POLL_INTERVAL_MS = 15_000;

export interface JoinEl<E> {
  hidden: boolean | string;
  textContent: string | null;
  className: string;
  href?: string | undefined;
  disabled?: boolean;
  readonly firstElementChild?: { readonly tagName: string } | null;
  readonly tagName?: string;
  addEventListener(type: 'click', listener: () => void): void;
  setAttribute(name: string, value: string): void;
  append(...nodes: E[]): void;
  replaceChildren(...nodes: E[]): void;
  focus?(opts?: { preventScroll?: boolean }): void;
}

export interface JoinDocument<E extends JoinEl<E>> {
  readonly hidden?: boolean | undefined;
  readonly activeElement?: { readonly tagName: string } | null;
  getElementById(id: string): E | null;
  createElement(tag: string): E;
  addEventListener?(type: 'visibilitychange', listener: () => void): void;
  removeEventListener?(type: 'visibilitychange', listener: () => void): void;
}

export interface JoinStorage {
  readonly length?: number;
  key?(index: number): string | null;
  getItem(key: string): string | null;
}

export interface JoinResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<JsonValue>;
}

export type JoinFetch = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<JoinResponse>;

export interface PageTarget {
  addEventListener(type: 'pagehide' | 'pageshow', listener: (ev: { readonly persisted?: boolean }) => void): void;
  removeEventListener(type: 'pagehide' | 'pageshow', listener: (ev: { readonly persisted?: boolean }) => void): void;
}

export interface JoinOptions {
  readonly fetchImpl?: JoinFetch;
  readonly location?: { readonly search: string; readonly href: string };
  readonly navigator?: { readonly userAgent: string; readonly clipboard?: { writeText(text: string): Promise<void> } };
  /** Whether the browser can run the game; defaults to a WebRTC + WebAssembly check. */
  readonly supported?: boolean;
  readonly navigate?: (url: string) => void;
  readonly deadlineMs?: number;
  readonly pollMs?: number;
  readonly holdTickMs?: number;
  readonly pageTarget?: PageTarget | null;
  readonly storage?: JoinStorage | null;
  readonly now?: () => number;
  readonly perfNow?: () => number;
}

export interface JoinHandle {
  refresh(): Promise<void>;
  dispose(): void;
}

export interface Answer {
  readonly ok: boolean;
  readonly status: number;
  readonly body: JsonValue;
}

/** One request, bounded in wall-clock time even when the server accepts it and then says nothing. */
export async function requestJson(
  fetchImpl: JoinFetch,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  deadlineMs: number,
  outer: AbortSignal,
): Promise<Answer> {
  const ctrl = new AbortController();
  const abort = (): void => ctrl.abort();
  if (outer.aborted) abort();
  outer.addEventListener('abort', abort);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    ctrl.signal.addEventListener('abort', () => reject(new Error('request aborted')));
    timer = setTimeout(abort, deadlineMs);
  });
  const work = (async (): Promise<Answer> => {
    const res = await fetchImpl(url, { ...init, signal: ctrl.signal });
    const body = await res.json().catch((): JsonValue => null);
    return { ok: res.ok, status: res.status, body };
  })();
  work.catch(() => undefined); // the race below reports it; a late failure must not go unhandled
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', abort);
  }
}

/** Every element the page drives; the mount refuses a page that lacks one. */
export const IDS: readonly string[] = (
  'inapp inapp-text inapp-copy room-returns inv-loading inv-main inv-kicker inv-title inv-facts inv-fullline ' +
  'inv-stack inv-join inv-join-hint inv-watch inv-watch-hint inv-next inv-closed closed-title ' +
  'closed-line closed-timer open-own inv-unsupported unsup-copy'
).split(' ');

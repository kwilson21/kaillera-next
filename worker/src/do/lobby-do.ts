import { z } from '../../../shared/zod-jitless.ts';
import { RoomIdSchema, RoomViewSchema } from '../../../shared/protocol/room-schemas.ts';
import { parseStrictJson, validationErrorResponse } from '../http/zod-middleware.ts';
import { migrateDoStorage } from './do-migrate.ts';
import type { PortableSqlStorage } from './do-schema.ts';
import {
  DEFAULT_LOBBY_STALE_TTL_MS,
  LobbyViewStore,
  type LobbyRoomEntry,
  type UpsertRoomInput,
  type UpsertRoomResult,
} from './lobby-view-store.ts';

export interface DurableObjectStorageLike {
  readonly sql?: PortableSqlStorage;
  setAlarm?(scheduledTime: number): Promise<void>;
  deleteAlarm?(): Promise<void>;
}

export interface DurableObjectStateLike {
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil?(promise: Promise<unknown>): void;
  readonly storage: DurableObjectStorageLike;
}

const LobbyUpsertRequestSchema = z
  .object({
    view: RoomViewSchema,
    roomName: z.string().min(1).max(64),
    gameTitle: z.string().max(64),
    nowMs: z.number().int().min(0),
    startedAtMs: z.number().int().min(0).nullable().optional(),
    forceRepublish: z.boolean().optional(),
  })
  .strict();

const LobbyRoomFrameRequestSchema = z
  .object({
    roomId: RoomIdSchema,
    updatedAtMs: z.number().int().min(0),
  })
  .strict();

const LobbyRoomReserveRequestSchema = z
  .object({
    roomId: RoomIdSchema,
    maxRooms: z.number().int().min(1).max(10_000),
  })
  .strict();

const LobbyRoomIdBodySchema = z.object({ roomId: RoomIdSchema }).strict();

const PENDING_RESERVATION_TTL_MS = 30_000;

export type RoomReservationVerdict = 'reserved' | 'full' | 'conflict';

export interface LobbyDOControllerOptions {
  readonly sql?: PortableSqlStorage;
  readonly nowMs?: () => number;
  readonly staleTtlMs?: number;
}

/**
 * Portable LobbyDO controller (ADR v3.1 D5, D10):
 * - Runs lazy DO SQLite migration on wake
 * - Wraps `LobbyViewStore` for monotonic `roomVersion` ingestion & republish after restart
 * - Serves v1+v2 compatible `GET /list` and admin room listings
 */
export class LobbyDOController {
  private readonly store = new LobbyViewStore();
  private readonly pendingReservations = new Map<string, number>();
  private readonly sql: PortableSqlStorage | null;
  private readonly nowMsFn: () => number;
  private readonly staleTtlMs: number;
  private migrated = false;

  constructor(opts: LobbyDOControllerOptions = {}) {
    this.sql = opts.sql ?? null;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
    this.staleTtlMs = opts.staleTtlMs ?? DEFAULT_LOBBY_STALE_TTL_MS;
  }

  ensureMigrated(): void {
    if (this.migrated || !this.sql) return;
    migrateDoStorage(this.sql, { nowMs: this.nowMsFn });
    this.migrated = true;
  }

  upsertRoom(input: UpsertRoomInput): UpsertRoomResult {
    this.ensureMigrated();
    this.pendingReservations.delete(input.view.roomId);
    return this.store.upsertRoom(input);
  }

  reserveRoomSlot(roomId: string, maxRooms: number, nowMs: number = this.nowMsFn()): RoomReservationVerdict {
    this.ensureMigrated();
    this.store.pruneExpired(nowMs, this.staleTtlMs);
    const activeIds = new Set<string>(this.store.listAllRooms().map((r) => r.view.roomId));
    for (const [id, exp] of this.pendingReservations.entries()) {
      if (exp <= nowMs) this.pendingReservations.delete(id);
      else activeIds.add(id);
    }
    if (activeIds.has(roomId)) return 'conflict';
    if (activeIds.size >= maxRooms) return 'full';
    this.pendingReservations.set(roomId, nowMs + PENDING_RESERVATION_TTL_MS);
    return 'reserved';
  }

  releaseRoomSlot(roomId: string): boolean {
    return this.pendingReservations.delete(roomId);
  }

  removeRoom(roomId: string): boolean {
    this.ensureMigrated();
    this.pendingReservations.delete(roomId);
    return this.store.removeRoom(roomId);
  }

  pruneExpired(nowMs: number = this.nowMsFn()): number {
    this.ensureMigrated();
    return this.store.pruneExpired(nowMs, this.staleTtlMs);
  }

  getList(nowMs: number = this.nowMsFn()): ReturnType<LobbyViewStore['toLobbyListResponse']> {
    this.ensureMigrated();
    this.store.pruneExpired(nowMs, this.staleTtlMs);
    return this.store.toLobbyListResponse(nowMs);
  }

  noteRoomFrame(roomId: string, updatedAtMs: number = this.nowMsFn()): boolean {
    this.ensureMigrated();
    return this.store.noteRoomFrame(roomId, updatedAtMs);
  }

  getEntry(roomId: string): LobbyRoomEntry | null {
    this.ensureMigrated();
    return this.store.getEntry(roomId);
  }

  listAdminRooms(nowMs: number = this.nowMsFn()): Array<{
    readonly roomId: string;
    readonly roomName: string;
    readonly gameTitle: string;
    readonly roomVersion: number;
    readonly mode: string;
    readonly state: string;
    readonly listed: boolean;
    readonly hasPassword: boolean;
    readonly playerCount: number;
    readonly spectatorCount: number;
    readonly updatedAtMs: number;
  }> {
    this.ensureMigrated();
    this.store.pruneExpired(nowMs, this.staleTtlMs);
    const entries = this.store.listAllRooms();
    return entries.map((entry) => ({
      roomId: entry.view.roomId,
      roomName: entry.roomName,
      gameTitle: entry.gameTitle,
      roomVersion: entry.view.roomVersion,
      mode: entry.view.mode,
      state: entry.view.state,
      listed: entry.view.listed,
      hasPassword: entry.view.hasPassword,
      playerCount: entry.view.seats.filter((s) => s.pid !== null).length,
      spectatorCount: entry.view.spectatorCount,
      updatedAtMs: entry.updatedAtMs,
    }));
  }

  async handleFetch(request: Request): Promise<Response> {
    this.ensureMigrated();
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/list') {
      return Response.json(this.getList());
    }

    if (request.method === 'GET' && url.pathname === '/admin/rooms') {
      return Response.json({ rooms: this.listAdminRooms() });
    }

    if (request.method === 'POST' && url.pathname === '/rooms/upsert') {
      const parsed = await parseStrictJson(request, LobbyUpsertRequestSchema);
      if (!parsed.ok) return validationErrorResponse(parsed);
      const data = parsed.data;
      type MutableUpsertRoomInput = { -readonly [K in keyof UpsertRoomInput]: UpsertRoomInput[K] };
      const input: MutableUpsertRoomInput = {
        view: data.view,
        roomName: data.roomName,
        gameTitle: data.gameTitle,
        nowMs: data.nowMs,
      };
      if (data.startedAtMs !== undefined) input.startedAtMs = data.startedAtMs;
      if (data.forceRepublish !== undefined) input.forceRepublish = data.forceRepublish;
      const result = this.upsertRoom(input);
      return Response.json(result);
    }

    if (request.method === 'POST' && url.pathname === '/rooms/frame') {
      const parsed = await parseStrictJson(request, LobbyRoomFrameRequestSchema);
      if (!parsed.ok) return validationErrorResponse(parsed);
      const updated = this.noteRoomFrame(parsed.data.roomId, parsed.data.updatedAtMs);
      return Response.json({ updated });
    }

    if (request.method === 'POST' && url.pathname === '/rooms/reserve') {
      const parsed = await parseStrictJson(request, LobbyRoomReserveRequestSchema);
      if (!parsed.ok) return validationErrorResponse(parsed);
      const verdict = this.reserveRoomSlot(parsed.data.roomId, parsed.data.maxRooms);
      return Response.json({ verdict });
    }

    if (request.method === 'POST' && url.pathname === '/rooms/release') {
      const parsed = await parseStrictJson(request, LobbyRoomIdBodySchema);
      if (!parsed.ok) return validationErrorResponse(parsed);
      return Response.json({ released: this.releaseRoomSlot(parsed.data.roomId) });
    }

    if (request.method === 'DELETE' && url.pathname.startsWith('/rooms/')) {
      const roomId = url.pathname.slice('/rooms/'.length);
      const validId = RoomIdSchema.safeParse(roomId);
      if (!validId.success) {
        return Response.json({ error: 'Invalid roomId' }, { status: 400 });
      }
      const removed = this.removeRoom(validId.data);
      return Response.json({ removed });
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  }
}

/**
 * Cloudflare Durable Object runtime wrapper for `LobbyDO` (ADR v3.1 D5, D10).
 * Exported from `worker/src/index.ts` matching `worker/wrangler.jsonc`.
 */
export class LobbyDO {
  private readonly controller: LobbyDOController;

  constructor(state: DurableObjectStateLike) {
    const opts: LobbyDOControllerOptions = state.storage.sql ? { sql: state.storage.sql } : {};
    this.controller = new LobbyDOController(opts);
    void state.blockConcurrencyWhile(async () => {
      this.controller.ensureMigrated();
    });
  }

  async fetch(request: Request): Promise<Response> {
    return this.controller.handleFetch(request);
  }
}

import { MAX_PLAYERS } from '../../shared/constants.ts';
import { ControlSealTailSchema, type ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';

export type ControlSealTail = Extract<ControlMessage, { readonly type: 'seal-tail' }>;

export interface SealTailInputEntry {
  readonly attemptId: number;
  readonly slot: number;
  readonly frame: number;
  readonly input: N64Input;
}

export interface SealFrontierDeps {
  readonly req: { readonly attemptId: number; readonly departedSlot: number; readonly deadlineMs: number };
  readonly queryLiveFrontier: ((departedSlot: number, attemptId: number) => Promise<number | null>) | null;
  readonly getFallbackFrontier?: ((departedSlot: number) => number) | undefined;
  readonly getSnapshotFrame: () => number | null;
  readonly reportSeal: (attemptId: number, departedSlot: number, highestContiguousFrame: number) => void;
}

const MAX_PENDING_SEAL_TAILS = 16;
const MAX_PENDING_PER_SENDER = 4;
const SEAL_TAIL_CHUNK_MAX = 512;

function authorizeSealTail(
  view: RoomView,
  fromSlot: number,
  msg: ControlSealTail,
  localSlot: number | null,
): 'accept' | 'buffer' | 'reject' {
  if (view.state !== 'playing') return 'reject';
  if (localSlot !== null && (fromSlot === localSlot || localSlot === msg.departedSlot)) return 'reject';
  const departed = view.seats.find((s) => s.slot === msg.departedSlot);
  if (!departed) return 'reject';
  const sender = view.seats.find((s) => s.slot === fromSlot);
  if (departed.sealedAtFrame === null) {
    return sender && sender.sealedAtFrame !== null ? 'reject' : 'buffer';
  }
  if (departed.sealedAtFrame !== msg.sealFrame) return 'reject';
  if (!sender || sender.pid === null || !sender.connected || sender.sealedAtFrame !== null) return 'reject';
  return fromSlot !== msg.departedSlot ? 'accept' : 'reject';
}

function toSealEntries(msg: ControlSealTail): SealTailInputEntry[] {
  return msg.inputs.map(([frame, [buttons, lx, ly, cx, cy]]) => ({
    attemptId: msg.attemptId,
    slot: msg.departedSlot,
    frame,
    input: { buttons, lx, ly, cx, cy },
  }));
}

/** Authorizes incoming `seal-tail` relays (#619) and buffers early DC arrivals beating WS `RoomView`. */
export class SealTailReceiver {
  private latestView: RoomView | null = null;
  private activeAttemptId = -1;
  private pending: Array<{ readonly fromSlot: number; readonly msg: ControlSealTail }> = [];

  handleSealTail(fromSlot: number, rawMsg: ControlSealTail, localSlot: number | null): readonly SealTailInputEntry[] {
    const parsed = ControlSealTailSchema.safeParse(rawMsg);
    if (!parsed.success) return [];
    const msg = parsed.data;
    if (
      msg.attemptId <= 0 ||
      fromSlot < 0 ||
      fromSlot >= MAX_PLAYERS ||
      fromSlot === msg.departedSlot ||
      (localSlot !== null && (fromSlot === localSlot || localSlot === msg.departedSlot)) ||
      (this.activeAttemptId >= 0 && msg.attemptId < this.activeAttemptId) ||
      msg.inputs.some(([frame]) => !Number.isInteger(frame) || frame < 0 || frame >= msg.sealFrame)
    ) {
      return [];
    }
    const view = this.latestView;
    if (!view || msg.attemptId > view.attemptId) {
      this.bufferPending(fromSlot, msg);
      return [];
    }
    const verdict = authorizeSealTail(view, fromSlot, msg, localSlot);
    if (verdict === 'buffer') this.bufferPending(fromSlot, msg);
    return verdict === 'accept' ? toSealEntries(msg) : [];
  }

  private bufferPending(fromSlot: number, msg: ControlSealTail): void {
    const dupIdx = this.pending.findIndex(
      (e) => e.fromSlot === fromSlot && e.msg.attemptId === msg.attemptId && e.msg.departedSlot === msg.departedSlot,
    );
    if (dupIdx >= 0) {
      this.pending[dupIdx] = { fromSlot, msg };
      return;
    }
    let senderCount = 0;
    for (const e of this.pending) if (e.fromSlot === fromSlot) senderCount += 1;
    if (senderCount < MAX_PENDING_PER_SENDER && this.pending.length < MAX_PENDING_SEAL_TAILS) {
      this.pending.push({ fromSlot, msg });
    }
  }

  syncRoomView(view: RoomView, localSlot: number | null): readonly SealTailInputEntry[] {
    this.latestView = view;
    if (view.attemptId !== this.activeAttemptId) this.activeAttemptId = view.attemptId;
    if (view.state !== 'playing') {
      this.pending = [];
      return [];
    }
    const flushed: SealTailInputEntry[] = [];
    const remaining: Array<{ readonly fromSlot: number; readonly msg: ControlSealTail }> = [];
    for (const entry of this.pending) {
      if (entry.msg.attemptId < view.attemptId) continue;
      if (entry.msg.attemptId > view.attemptId) {
        remaining.push(entry);
        continue;
      }
      const verdict = authorizeSealTail(view, entry.fromSlot, entry.msg, localSlot);
      if (verdict === 'buffer') remaining.push(entry);
      else if (verdict === 'accept') flushed.push(...toSealEntries(entry.msg));
    }
    this.pending = remaining;
    return flushed;
  }

  clear(): void {
    this.latestView = null;
    this.activeAttemptId = -1;
    this.pending = [];
  }
}

export function sendSealTailMessages(
  transport: Pick<TransportAdapter, 'sendControl'>,
  attemptId: number,
  departedSlot: number,
  sealFrame: number,
  inputs: readonly (readonly [number, N64Input])[],
): void {
  if (attemptId <= 0 || sealFrame <= 0 || inputs.length === 0) return;
  const valid = inputs.flatMap(([frame, i]): Array<[number, [number, number, number, number, number]]> =>
    Number.isInteger(frame) && frame >= 0 && frame < sealFrame
      ? [[frame, [i.buttons & 0xffff, i.lx, i.ly, i.cx, i.cy]]]
      : [],
  );
  for (let i = 0; i < valid.length; i += SEAL_TAIL_CHUNK_MAX) {
    const p = ControlSealTailSchema.safeParse({
      type: 'seal-tail',
      attemptId,
      departedSlot,
      sealFrame,
      inputs: valid.slice(i, i + SEAL_TAIL_CHUNK_MAX),
    });
    if (p.success) transport.sendControl(p.data);
  }
}

export async function resolveSealFrontier(deps: SealFrontierDeps): Promise<number> {
  const { req, queryLiveFrontier, getFallbackFrontier, getSnapshotFrame, reportSeal } = deps;
  let live: number | null = null;
  if (queryLiveFrontier) {
    try {
      live = await queryLiveFrontier(req.departedSlot, req.attemptId);
    } catch {
      live = null;
    }
  }
  const reported =
    live !== null
      ? Math.max(-1, Math.trunc(live))
      : Math.max(0, getFallbackFrontier?.(req.departedSlot) ?? getSnapshotFrame() ?? 0);
  reportSeal(req.attemptId, req.departedSlot, reported);
  return reported;
}

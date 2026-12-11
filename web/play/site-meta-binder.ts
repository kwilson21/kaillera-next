import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { SessionReportView } from '../site/feedback-model.ts';
import { bindSiteMeta, DEFAULT_SITE_FETCH_TIMEOUT_MS } from '../site/site-chrome.ts';

export { DEFAULT_SITE_FETCH_TIMEOUT_MS as DEFAULT_SITE_META_FETCH_TIMEOUT_MS };

export interface SiteMetaBinderOptions {
  readonly doc: Document;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly fetchTimeoutMs?: number | undefined;
}

export interface SiteMetaBinderHandle {
  loadVersion(): Promise<string | null>;
  openAbout(): void;
  openChangelog(): Promise<void>;
  dispose(): void;
}

/** Projects a Play `RoomView` into a bounded `SessionReportView` for feedback context. */
export function buildPlaySessionContext(view: RoomView | null, localPid: string): SessionReportView | null {
  if (!view) return null;
  const mySeat = view.seats.find((s) => s.pid === localPid);
  const peerStates = new Map<string, string>();
  let peerCount = 0;
  for (const seat of view.seats) {
    if (seat.pid === null || seat.pid === localPid) continue;
    peerCount += 1;
    peerStates.set(`p${seat.slot + 1}`, seat.connected ? 'connected' : 'disconnected');
  }
  return {
    roomCode: view.roomId,
    matchId: `${view.roomId}-${view.attemptId}`,
    playerSlot: mySeat ? mySeat.slot : null,
    peerCount,
    peerStates: peerStates.size > 0 ? Object.fromEntries(peerStates) : null,
  };
}

/** Binds `#kn-about` and `#kn-version` footer controls via shared `web/site/site-chrome.ts`. */
export function bindSiteMetaDom(opts: SiteMetaBinderOptions): SiteMetaBinderHandle {
  return bindSiteMeta({
    doc: opts.doc,
    fetchImpl: opts.fetchImpl,
    fetchTimeoutMs: opts.fetchTimeoutMs,
    retryOnFailure: true,
  });
}

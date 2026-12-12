import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { bindFeedbackChrome, type FeedbackChromeHandle } from '../site/site-chrome.ts';
import { startVersionGuard, type VersionGuardHandle } from '../site/version-guard.ts';
import {
  bindUnsupportedBrowserOverlay,
  probeBrowserCapabilities,
  type BrowserProbeEnv,
  type UnsupportedOverlayHandle,
} from './browser-probe.ts';
import type { ClipboardTarget } from './clipboard.ts';
import { bindPlayerNameDom, type PlayerNameBinderHandle } from './name-binder.ts';
import type { NoticesBinderHandle } from './notices-binder.ts';
import { bindRosterDom, type RosterBinderHandle } from './roster-binder.ts';
import type { ShellBinder } from './shell-binder.ts';
import { bindSiteMetaDom, buildPlaySessionContext, type SiteMetaBinderHandle } from './site-meta-binder.ts';

export interface PlaySiteChromeOptions {
  readonly doc: Document;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly localPid: string;
  readonly getLocalPid?: (() => string) | undefined;
  readonly getShellBinder: () => Pick<ShellBinder, 'getState' | 'dispatch'> | null;
  readonly getLatestView: () => RoomView | null;
  readonly notices: Pick<NoticesBinderHandle, 'showToast'>;
}

export interface PlaySiteChromeHandle {
  readonly feedback: FeedbackChromeHandle;
  readonly versionGuard: VersionGuardHandle;
  dispose(): void;
}

/** Mounts Play feedback FAB/toolbar/modal and match-aware version guard. */
export function mountPlaySiteChrome(opts: PlaySiteChromeOptions): PlaySiteChromeHandle {
  const feedback = bindFeedbackChrome({
    doc: opts.doc,
    fetchImpl: opts.fetchImpl,
    getSessionContext: () => buildPlaySessionContext(opts.getLatestView(), opts.getLocalPid?.() ?? opts.localPid),
    onToast: (msg, tone) => opts.notices.showToast(msg, tone, 'feedback'),
    onCloseMoreDropdown: () => opts.getShellBinder()?.dispatch({ type: 'CLOSE_OVERLAY' }),
  });
  const versionGuard = startVersionGuard({
    doc: opts.doc,
    fetchImpl: opts.fetchImpl,
    isMatchActive: () => {
      const screen = opts.getShellBinder()?.getState().screen;
      return screen === 'playing' || screen === 'loading' || screen === 'gesture';
    },
  });
  return {
    feedback,
    versionGuard,
    dispose(): void {
      feedback.dispose();
      versionGuard.dispose();
    },
  };
}

export interface Slice3BindersOptions {
  readonly doc: Document;
  readonly shellBinder?: Pick<ShellBinder, 'dispatch'> | null | undefined;
  readonly initialName?: string | null | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly probeEnv?: BrowserProbeEnv | undefined;
  readonly shareUrl?: string | undefined;
  readonly clipboard?: ClipboardTarget | null | undefined;
  readonly onCopyLink?: ((url: string) => void) | undefined;
  readonly onNameCommit?: ((normalizedName: string) => void) | undefined;
  readonly onClaimSlot?: ((slot: number) => void) | undefined;
  readonly onWatchInstead?: (() => void) | undefined;
}

export interface Slice3BindersHandle {
  readonly support: UnsupportedOverlayHandle;
  readonly roster: RosterBinderHandle;
  readonly playerName: PlayerNameBinderHandle;
  readonly siteMeta: SiteMetaBinderHandle;
  dispose(): void;
}

/** Unites all Slice 3 pure view-model DOM binders with zero inline styles and sole `setShown` visibility. */
export function mountSlice3Binders(opts: Slice3BindersOptions): Slice3BindersHandle {
  const { doc, shellBinder } = opts;
  const support = bindUnsupportedBrowserOverlay({
    doc,
    capabilities: probeBrowserCapabilities(opts.probeEnv),
    shareUrl: opts.shareUrl,
    clipboard: opts.clipboard,
    onCopyLink: opts.onCopyLink,
    onWatchInstead: opts.onWatchInstead,
  });
  if (!support.verdict.supported) {
    shellBinder?.dispatch({ type: 'COMPAT_UNSUPPORTED' });
  }
  const roster = bindRosterDom({ doc, onClaimSlot: opts.onClaimSlot });
  const playerName = bindPlayerNameDom({
    doc,
    initialName: opts.initialName,
    onNameCommit: opts.onNameCommit,
  });
  const siteMeta = bindSiteMetaDom({ doc, fetchImpl: opts.fetchImpl });

  return {
    support,
    roster,
    playerName,
    siteMeta,
    dispose(): void {
      support.dispose();
      roster.dispose();
      playerName.dispose();
      siteMeta.dispose();
    },
  };
}

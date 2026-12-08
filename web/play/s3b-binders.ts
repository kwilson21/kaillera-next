import {
  bindUnsupportedBrowserOverlay,
  probeBrowserCapabilities,
  type BrowserProbeEnv,
  type UnsupportedOverlayHandle,
} from './browser-probe.ts';
import { bindPlayerNameDom, type PlayerNameBinderHandle } from './name-binder.ts';
import { bindRosterDom, type RosterBinderHandle } from './roster-binder.ts';
import type { ShellBinder } from './shell-binder.ts';
import { bindSiteMetaDom, type SiteMetaBinderHandle } from './site-meta-binder.ts';

export interface Slice3BindersOptions {
  readonly doc: Document;
  readonly shellBinder?: Pick<ShellBinder, 'dispatch'> | null | undefined;
  readonly initialName?: string | null | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly probeEnv?: BrowserProbeEnv | undefined;
  readonly shareUrl?: string | undefined;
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

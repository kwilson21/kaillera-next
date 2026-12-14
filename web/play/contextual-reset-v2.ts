import {
  contextualResetIntent,
  initialContextualReset,
  normalizeRomSha256,
  transitionContextualReset,
  type ContextualResetEvent,
  type NativePause,
} from '../../shared/roms/native-pause.ts';
import { setShown } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';

export const CONTEXTUAL_RESET_DELAY_MS = 1_000;

export interface ContextualResetOptions {
  readonly doc: Document;
  readonly isActive: () => boolean;
  readonly getLocalSlot: () => number | null;
  readonly getRomSha256: () => string | null;
  readonly getMatchKey: () => string | null;
  readonly onHoldChange: (held: boolean) => void;
  readonly delayMs?: number | undefined;
  /** Optional timer seam returning a cancel callback; defaults to `globalThis.setTimeout`/`clearTimeout`. */
  readonly schedule?: ((fn: () => void, ms: number) => () => void) | undefined;
}

export interface ContextualResetHandle {
  updatePause(pause: NativePause | null): void;
  refresh(): void;
  cancel(): void;
  dispose(): void;
}

const NOOP_HANDLE: ContextualResetHandle = {
  updatePause: () => {},
  refresh: () => {},
  cancel: () => {},
  dispose: () => {},
};

function intentPrompt(intent: number): string {
  if (intent === 2) return '12CB: request a reset. The other player must agree.';
  if (intent === 3) return '12CB: hold to approve reset. Start declines.';
  return 'Paused game · release when the round ends';
}

/**
 * Strict-CSP binder for the automatic on-pause `#contextual-reset` affordance.
 * Never mutates RAM or inline styles; holds A + B + Z + R through `onHoldChange` only while the
 * local player owns the active pause and holds the button after the 1-second anti-accident delay.
 */
export function mountContextualReset(opts: ContextualResetOptions): ContextualResetHandle {
  const { doc } = opts;
  const panel = doc.getElementById(PLAY_IDS.contextualReset);
  const status = panel?.querySelector?.('p') ?? null;
  const button = panel?.querySelector?.('button') ?? null;
  if (!panel || !status || !button) return NOOP_HANDLE;

  const delayMs = opts.delayMs ?? CONTEXTUAL_RESET_DELAY_MS;
  const schedule =
    opts.schedule ??
    ((fn: () => void, ms: number): (() => void) => {
      const id = globalThis.setTimeout(fn, ms);
      return () => globalThis.clearTimeout(id);
    });
  const detach: Array<() => void> = [];
  let snapshot = initialContextualReset();
  let currentPause: NativePause | null = null;
  let cancelDelay: (() => void) | null = null;
  let lastHolding = false;
  let lastVisible = false;
  let lastStatusText = '';
  let disposed = false;

  const clearPendingTimer = (): void => {
    if (cancelDelay !== null) {
      cancelDelay();
      cancelDelay = null;
    }
  };

  const applyView = (): void => {
    const visible = snapshot.value === 'ready' || snapshot.value === 'holding';
    const holding = snapshot.value === 'holding';
    if (holding !== lastHolding) {
      lastHolding = holding;
      button.setAttribute('aria-pressed', String(holding));
      opts.onHoldChange(holding);
    }
    if (visible !== lastVisible) {
      lastVisible = visible;
      setShown(panel, visible);
      if (!visible && doc.activeElement === button && 'blur' in button && typeof button.blur === 'function') {
        button.blur();
      }
    }
  };

  const send = (event: ContextualResetEvent): void => {
    if (disposed) return;
    const prev = snapshot;
    snapshot = transitionContextualReset(snapshot, event);
    if (prev.context.scope !== snapshot.context.scope || prev.value !== snapshot.value) {
      clearPendingTimer();
      if (snapshot.value === 'pending') {
        const scope = snapshot.context.scope;
        cancelDelay = schedule(() => {
          cancelDelay = null;
          refresh();
          send({ type: 'elapsed', scope });
        }, delayMs);
      }
    }
    applyView();
  };

  const refresh = (): void => {
    if (disposed) return;
    const focused = typeof doc.hasFocus === 'function' ? doc.hasFocus() : true;
    const active = opts.isActive() && !doc.hidden && focused;
    if (!active || !currentPause) {
      if (snapshot.context.scope !== '' || snapshot.value !== 'hidden') send({ type: 'observe', scope: '' });
      return;
    }
    const rom = normalizeRomSha256(opts.getRomSha256());
    const localSlot = opts.getLocalSlot() ?? -1;
    const intent = contextualResetIntent(
      rom !== null,
      true,
      active,
      currentPause.owner,
      localSlot,
      currentPause.mode === '12cb',
      currentPause.requested,
    );
    const matchKey = opts.getMatchKey();
    const scope = intent > 0 && matchKey ? `${matchKey}/${rom}/${currentPause.owner}/${intent}` : '';
    if (scope !== '') {
      const nextText = intentPrompt(intent);
      if (nextText !== lastStatusText) {
        lastStatusText = nextText;
        status.textContent = nextText;
      }
    }
    if (scope !== snapshot.context.scope || snapshot.value === 'ready' || snapshot.value === 'holding') {
      send({ type: 'observe', scope });
    }
  };

  const press = (): void => {
    refresh();
    send({ type: 'press' });
  };
  const release = (): void => send({ type: 'release' });
  const cancel = (): void => send({ type: 'cancel' });

  const listen = (target: EventTarget | null, type: string, fn: (ev: Event) => void): void => {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, fn);
    detach.push(() => target.removeEventListener(type, fn));
  };

  listen(button, 'contextmenu', (ev) => ev.preventDefault());
  listen(button, 'pointerdown', (ev) => {
    if ('isPrimary' in ev && ev.isPrimary === false) return;
    if ('button' in ev && typeof ev.button === 'number' && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    if ('focus' in button && typeof button.focus === 'function') button.focus();
    if ('pointerId' in ev && typeof ev.pointerId === 'number' && typeof button.setPointerCapture === 'function') {
      try {
        button.setPointerCapture(ev.pointerId);
      } catch {
        // Synthetic events or unsupported environments may reject pointer capture.
      }
    }
    press();
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) listen(button, type, release);
  listen(button, 'keydown', (ev) => {
    if (!('key' in ev) || (ev.key !== ' ' && ev.key !== 'Enter')) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!('repeat' in ev && ev.repeat)) press();
  });
  listen(button, 'keyup', (ev) => {
    if (!('key' in ev) || (ev.key !== ' ' && ev.key !== 'Enter')) return;
    ev.preventDefault();
    ev.stopPropagation();
    release();
  });
  listen(button, 'click', (ev) => {
    if ('detail' in ev && ev.detail === 0) {
      if (lastHolding) release();
      else press();
    }
  });
  listen(typeof globalThis.addEventListener === 'function' ? globalThis : null, 'blur', cancel);
  listen(typeof globalThis.addEventListener === 'function' ? globalThis : null, 'pagehide', cancel);
  listen(typeof globalThis.addEventListener === 'function' ? globalThis : null, 'focus', refresh);
  listen(typeof doc.addEventListener === 'function' ? doc : null, 'visibilitychange', () => {
    if (doc.hidden) cancel();
    else refresh();
  });

  setShown(panel, false);
  button.setAttribute('aria-pressed', 'false');

  return {
    updatePause(pause: NativePause | null): void {
      if (disposed) return;
      currentPause = pause;
      refresh();
    },
    refresh,
    cancel,
    dispose(): void {
      if (disposed) return;
      clearPendingTimer();
      for (const off of detach.splice(0)) off();
      cancel();
      currentPause = null;
      disposed = true;
    },
  };
}

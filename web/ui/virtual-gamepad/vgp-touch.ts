/**
 * Normalized pointer/touch event extractors and multi-touch contact listener binding for VGP.
 *
 * Kept separate so `vgp-view.ts` stays concise and strictly under 500 LOC.
 */

export interface VgpPointerEventLike extends Event {
  readonly pointerId: number;
  readonly pointerType?: string;
  readonly clientX: number;
  readonly clientY: number;
}

export interface VgpTouchPoint {
  readonly identifier: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly target?: EventTarget | null;
}

export interface VgpTouchListLike {
  readonly length: number;
  readonly [index: number]: VgpTouchPoint | undefined;
}

export interface VgpTouchEventLike extends Event {
  readonly changedTouches: VgpTouchListLike;
}

export function asPointerEvent(ev: Event): VgpPointerEventLike | null {
  if (!('pointerId' in ev) || typeof ev.pointerId !== 'number') return null;
  if (!('clientX' in ev) || typeof ev.clientX !== 'number') return null;
  if (!('clientY' in ev) || typeof ev.clientY !== 'number') return null;
  // SAFETY: verified pointerId, clientX, and clientY numeric fields on Event above.
  return ev as VgpPointerEventLike;
}

export function asTouchEvent(ev: Event): VgpTouchEventLike | null {
  if (!('changedTouches' in ev)) return null;
  const touches = ev.changedTouches;
  if (!touches || typeof touches !== 'object' || !('length' in touches) || typeof touches.length !== 'number') {
    return null;
  }
  // SAFETY: verified changedTouches list structure on Event above.
  return ev as VgpTouchEventLike;
}

export interface VgpContactCallbacks {
  canEmit(): boolean;
  onBeginBatch?(kind?: 'touch' | 'pointer'): void;
  onContactStart(key: string, clientX: number, clientY: number, target: EventTarget | null): void;
  onContactMove(key: string, clientX: number, clientY: number): void;
  onContactEnd(key: string): boolean;
  hasActiveContact(key: string): boolean;
}

/** Binds `{ passive: false }` native touch listeners plus non-touch pointer fallbacks, returning `dispose`. */
export function bindVgpContactListeners(
  root: HTMLElement,
  cb: VgpContactCallbacks,
  doc: Document | null = root.ownerDocument,
): () => void {
  const eachTouch = (ev: VgpTouchEventLike, fn: (touch: VgpTouchPoint) => void): void => {
    for (let i = 0; i < ev.changedTouches.length; i += 1) {
      const touch = ev.changedTouches[i];
      if (touch) fn(touch);
    }
  };
  const onTouchStart = (rawEv: Event): void => {
    if (!cb.canEmit()) return;
    const ev = asTouchEvent(rawEv);
    if (!ev) return;
    ev.preventDefault();
    cb.onBeginBatch?.('touch');
    eachTouch(ev, (t) => cb.onContactStart(`t:${t.identifier}`, t.clientX, t.clientY, t.target ?? ev.target));
  };
  const onTouchMove = (rawEv: Event): void => {
    if (!cb.canEmit()) return;
    const ev = asTouchEvent(rawEv);
    if (!ev) return;
    ev.preventDefault();
    eachTouch(ev, (t) => cb.onContactMove(`t:${t.identifier}`, t.clientX, t.clientY));
  };
  const onTouchEndOrCancel = (rawEv: Event): void => {
    const ev = asTouchEvent(rawEv);
    if (!ev) return;
    let handled = false;
    eachTouch(ev, (t) => {
      if (cb.onContactEnd(`t:${t.identifier}`)) handled = true;
    });
    if (handled) ev.preventDefault();
  };
  const onPointerDown = (rawEv: Event): void => {
    if (!cb.canEmit()) return;
    const ev = asPointerEvent(rawEv);
    if (!ev || ev.pointerType === 'touch') return;
    ev.preventDefault();
    try {
      const target = ev.target;
      if (target && 'setPointerCapture' in target && typeof target.setPointerCapture === 'function') {
        // SAFETY: verified setPointerCapture is a callable method on ev.target above.
        (target as Element).setPointerCapture(ev.pointerId);
      }
    } catch {
      // Synthetic or detached pointer targets may reject capture.
    }
    cb.onBeginBatch?.('pointer');
    cb.onContactStart(`p:${ev.pointerId}`, ev.clientX, ev.clientY, ev.target);
  };
  const onPointerMove = (rawEv: Event): void => {
    if (!cb.canEmit()) return;
    const ev = asPointerEvent(rawEv);
    if (!ev || ev.pointerType === 'touch') return;
    const key = `p:${ev.pointerId}`;
    if (!cb.hasActiveContact(key)) return;
    ev.preventDefault();
    cb.onContactMove(key, ev.clientX, ev.clientY);
  };
  const onPointerUpOrCancel = (rawEv: Event): void => {
    const ev = asPointerEvent(rawEv);
    if (!ev || ev.pointerType === 'touch') return;
    if (cb.onContactEnd(`p:${ev.pointerId}`)) ev.preventDefault();
  };
  const rootListeners: readonly (readonly [string, (ev: Event) => void, AddEventListenerOptions?])[] = [
    ['touchstart', onTouchStart, { passive: false }],
    ['touchmove', onTouchMove, { passive: false }],
    ['touchend', onTouchEndOrCancel, { passive: false }],
    ['touchcancel', onTouchEndOrCancel, { passive: false }],
    ['pointerdown', onPointerDown],
  ];
  const docTarget: EventTarget = doc ?? root;
  const docListeners: readonly (readonly [string, (ev: Event) => void])[] = [
    ['pointermove', onPointerMove],
    ['pointerup', onPointerUpOrCancel],
    ['pointercancel', onPointerUpOrCancel],
  ];
  for (const [evType, fn, opt] of rootListeners) root.addEventListener(evType, fn, opt);
  for (const [evType, fn] of docListeners) docTarget.addEventListener(evType, fn);
  return () => {
    for (const [evType, fn] of rootListeners) root.removeEventListener(evType, fn);
    for (const [evType, fn] of docListeners) docTarget.removeEventListener(evType, fn);
  };
}

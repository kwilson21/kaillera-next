/**
 * CSP-clean Virtual On-Screen Gamepad (VGP) DOM/SVG builder and multi-touch `pointerId` event binder.
 *
 * Strictly avoids HTML string injection, inline styles, global `window` references, and explicit `any`.
 * Visibility and layout transforms use `hidden`, CSS classes, `data-vgp-*` attributes, and SVG `cx`/`cy` attributes.
 */
import type { N64Input } from '../../../shared/protocol/wire-codec.ts';
import type { InputSabWriter } from '../../input/input-sab.ts';
import {
  buttonIndex,
  computeButtonsAndCStick,
  cornerRadius,
  pointNearButton,
  pointOnButton,
  SLOP_PX,
  VGP_BUTTONS,
  type VgpRect,
} from './vgp-buttons.ts';
import {
  toOffsetStep,
  toScaleToken,
  VGP_GROUP_IDS,
  type VgpGroupId,
  type VgpModel,
  type VgpOrientation,
} from './vgp-model.ts';
import {
  SVG_KNOB_AT_REST,
  SVG_STICK_CENTER,
  SVG_STICK_VIEWBOX_SIZE,
  originOffset,
  STICK_RADIUS,
  stickOrigin,
  stickReading,
  svgKnobPosition,
  type Point,
} from './vgp-stick.ts';

export const VGP_OVERLAY_ID = 'virtual-gamepad';
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface VgpInputSink {
  setTouchButton(mask: number, pressed: boolean): void;
  setTouchStick(lx: number, ly: number): void;
  setTouchCStick?(cx: number, cy: number): void;
  clearLatches?(): void;
}

export interface VgpPointerEventLike extends Event {
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
}

export function asPointerEvent(ev: Event): VgpPointerEventLike | null {
  if (!('pointerId' in ev) || typeof ev.pointerId !== 'number') return null;
  if (!('clientX' in ev) || typeof ev.clientX !== 'number') return null;
  if (!('clientY' in ev) || typeof ev.clientY !== 'number') return null;
  // SAFETY: verified pointerId, clientX, and clientY numeric fields on Event above.
  return ev as VgpPointerEventLike;
}

export interface VgpComputedStyleLike {
  readonly borderTopLeftRadius: string;
}

export interface VgpViewOptions {
  readonly doc: Document;
  readonly model: VgpModel;
  readonly sink: VgpInputSink;
  readonly container?: HTMLElement;
  readonly getComputedStyle?: (element: Element) => VgpComputedStyleLike;
  readonly getOrientation?: () => VgpOrientation;
}

export interface VgpViewHandle {
  readonly root: HTMLElement;
  readonly stickZone: HTMLElement;
  readonly stickKnob: SVGElement;
  getGroupElements(group: VgpGroupId): readonly HTMLElement[];
  getVisibleGroupElement(group: VgpGroupId): HTMLElement | null;
  syncLayout(): void;
  clearTouches(): void;
  dispose(): void;
}

function createPublishedSink(publish: (input: N64Input) => void, onClear?: () => void): VgpInputSink {
  const cur = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
  const emit = (): void => publish({ ...cur });
  return {
    setTouchButton(mask: number, pressed: boolean): void {
      const next = pressed ? cur.buttons | mask : cur.buttons & ~mask;
      if (next === cur.buttons) return;
      cur.buttons = next;
      emit();
    },
    setTouchStick(nextLx: number, nextLy: number): void {
      if (nextLx === cur.lx && nextLy === cur.ly) return;
      cur.lx = nextLx;
      cur.ly = nextLy;
      emit();
    },
    setTouchCStick(nextCx: number, nextCy: number): void {
      if (nextCx === cur.cx && nextCy === cur.cy) return;
      cur.cx = nextCx;
      cur.cy = nextCy;
      emit();
    },
    clearLatches(): void {
      cur.buttons = cur.lx = cur.ly = cur.cx = cur.cy = 0;
      onClear?.();
    },
  };
}

/** Creates a `VgpInputSink` backed directly by `InputSabWriter` (D12 seqlock SAB). */
export function createSabInputSink(writer: InputSabWriter): VgpInputSink {
  return createPublishedSink(
    (input) => writer.publish(input),
    () => writer.clearOnBlurOrAttemptChange(),
  );
}

/** Creates a callback-driven `VgpInputSink` for standalone wiring and testing. */
export function createCallbackInputSink(onInput: (input: N64Input) => void): VgpInputSink {
  return createPublishedSink(onInput);
}

function defaultOrientation(doc: Document): VgpOrientation {
  const w = doc.documentElement?.clientWidth || (typeof globalThis.innerWidth === 'number' ? globalThis.innerWidth : 0);
  const h =
    doc.documentElement?.clientHeight || (typeof globalThis.innerHeight === 'number' ? globalThis.innerHeight : 0);
  return w > h && w > 0 ? 'landscape' : 'portrait';
}

function defaultGetComputedStyle(el: Element): VgpComputedStyleLike {
  return typeof globalThis.getComputedStyle === 'function'
    ? globalThis.getComputedStyle(el)
    : { borderTopLeftRadius: '0px' };
}

function isHiddenRect(rect: VgpRect): boolean {
  return rect.width <= 0 || rect.height <= 0;
}

function pointInStickZone(rect: VgpRect, x: number, y: number): boolean {
  if (isHiddenRect(rect)) return false;
  const rx = rect.width / 2;
  const ry = rect.height / 2;
  const dx = x - (rect.left + rx);
  const dy = y - (rect.top + ry);
  return (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1;
}

interface CachedButton {
  readonly element: HTMLElement;
  readonly index: number | undefined;
  readonly box: VgpRect;
  readonly radius: number;
}

function buildVgpDomTree(doc: Document, root: HTMLElement) {
  const groupElements = new Map<VgpGroupId, HTMLElement[]>();
  for (const id of VGP_GROUP_IDS) groupElements.set(id, []);
  const mkDiv = (className: string, group?: VgpGroupId): HTMLElement => {
    const el = doc.createElement('div');
    el.className = group ? `${className} vgp-group` : className;
    if (group) {
      el.setAttribute('data-vgp-group', group);
      groupElements.get(group)?.push(el);
    }
    return el;
  };
  const shoulders = mkDiv('vgp-shoulders');
  const lGroup = mkDiv('vgp-shoulder-slot vgp-l-slot', 'l');
  const rGroup = mkDiv('vgp-shoulder-slot vgp-r-slot', 'r');
  shoulders.append(lGroup, mkDiv('vgp-shoulder-spacer'), rGroup);

  const leftCol = mkDiv('vgp-left');
  const dpad = mkDiv('vgp-dpad', 'dpad');
  const stickZone = mkDiv('vgp-stick-zone', 'stick');
  leftCol.append(mkDiv('vgp-spacer'), dpad, stickZone);

  const rightCol = mkDiv('vgp-right');
  const cbuttons = mkDiv('vgp-cbuttons', 'cbuttons');
  const startLandscape = mkDiv('vgp-start-landscape', 'start');
  const zLandscape = mkDiv('vgp-z-landscape', 'z');
  const ab = mkDiv('vgp-ab', 'ab');
  const zPortrait = mkDiv('vgp-z-portrait', 'z');
  rightCol.append(mkDiv('vgp-spacer'), cbuttons, startLandscape, zLandscape, ab, zPortrait);

  const startPortrait = mkDiv('vgp-start-portrait', 'start');
  root.append(shoulders, leftCol, rightCol, startPortrait);

  const allButtonElements: HTMLButtonElement[] = [];
  const buttonsByIndex = new Map<number, HTMLButtonElement[]>();
  const addButton = (parent: HTMLElement, def: (typeof VGP_BUTTONS)[number]): void => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.className = `vgp-btn ${def.className}`;
    btn.textContent = def.label;
    btn.setAttribute('data-idx', String(def.index));
    btn.setAttribute('aria-label', def.ariaLabel);
    parent.appendChild(btn);
    allButtonElements.push(btn);
    const list = buttonsByIndex.get(def.index) ?? [];
    list.push(btn);
    buttonsByIndex.set(def.index, list);
  };
  for (const def of VGP_BUTTONS) {
    if (def.className === 'vgp-l') addButton(lGroup, def);
    else if (def.className === 'vgp-r') addButton(rGroup, def);
    else if (def.place === 'z') [zPortrait, zLandscape].forEach((p) => addButton(p, def));
    else if (def.place === 'start') [startPortrait, startLandscape].forEach((p) => addButton(p, def));
    else if (def.place === 'dpad') addButton(dpad, def);
    else if (def.place === 'cbuttons') addButton(cbuttons, def);
    else if (def.place === 'ab') addButton(ab, def);
  }
  return { stickZone, allButtonElements, buttonsByIndex, groupElements };
}

export function mountVgpView(opts: VgpViewOptions): VgpViewHandle {
  const { doc, model, sink } = opts;
  const container = opts.container ?? doc.body;
  const getStyle = opts.getComputedStyle ?? defaultGetComputedStyle;
  const resolveOrientation = opts.getOrientation ?? (() => defaultOrientation(doc));

  const root = doc.createElement('div');
  root.id = VGP_OVERLAY_ID;
  root.className = 'vgp-root';
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Virtual N64 gamepad');

  const mkCircle = (cls: string, r: string): SVGElement => {
    const c = doc.createElementNS(SVG_NS, 'circle');
    c.setAttribute('class', cls);
    c.setAttribute('cx', String(SVG_STICK_CENTER));
    c.setAttribute('cy', String(SVG_STICK_CENTER));
    c.setAttribute('r', r);
    return c;
  };
  const { stickZone, allButtonElements, buttonsByIndex, groupElements } = buildVgpDomTree(doc, root);

  const stickSvg = doc.createElementNS(SVG_NS, 'svg');
  stickSvg.setAttribute('class', 'vgp-stick-svg');
  stickSvg.setAttribute('viewBox', `0 0 ${SVG_STICK_VIEWBOX_SIZE} ${SVG_STICK_VIEWBOX_SIZE}`);
  stickSvg.setAttribute('aria-hidden', 'true');
  const stickRing = mkCircle('vgp-stick-ring', '56');
  const stickGate = mkCircle('vgp-stick-gate', '44');
  const stickKnob = mkCircle('vgp-stick-knob', '24');
  stickSvg.append(stickRing, stickGate, stickKnob);
  stickZone.appendChild(stickSvg);

  let stickPointerId: number | null = null;
  let stickCenter: Point | null = null;
  let lastLx = 0;
  let lastLy = 0;
  const buttonPointers = new Map<number, ReadonlySet<number>>();
  let heldIndices = new Set<number>();
  let buttonGeomCache: CachedButton[] | null = null;

  const setKnobSvgCoords = (cx: number, cy: number): void => {
    stickKnob.setAttribute('cx', String(cx));
    stickKnob.setAttribute('cy', String(cy));
  };

  const emitStick = (lx: number, ly: number): void => {
    if (lx === lastLx && ly === lastLy) return;
    lastLx = lx;
    lastLy = ly;
    sink.setTouchStick(lx, ly);
  };

  const reconcileHeldButtons = (): void => {
    const nextHeld = new Set<number>();
    for (const indices of buttonPointers.values()) {
      for (const idx of indices) nextHeld.add(idx);
    }
    const prevOut = computeButtonsAndCStick(heldIndices);
    const nextOut = computeButtonsAndCStick(nextHeld);
    const toggleAll = (idx: number, active: boolean): void => {
      for (const btn of buttonsByIndex.get(idx) ?? []) btn.classList.toggle('active', active);
    };
    for (const idx of heldIndices) if (!nextHeld.has(idx)) toggleAll(idx, false);
    for (const idx of nextHeld) if (!heldIndices.has(idx)) toggleAll(idx, true);
    if (prevOut.buttons !== nextOut.buttons) {
      for (const def of VGP_BUTTONS) {
        if (def.kind !== 'digital') continue;
        const wasOn = (prevOut.buttons & def.mask) !== 0;
        const isOn = (nextOut.buttons & def.mask) !== 0;
        if (wasOn !== isOn) sink.setTouchButton(def.mask, isOn);
      }
    }
    if (prevOut.cx !== nextOut.cx || prevOut.cy !== nextOut.cy) sink.setTouchCStick?.(nextOut.cx, nextOut.cy);
    heldIndices = nextHeld;
  };

  const clearTouches = (): void => {
    stickPointerId = null;
    stickCenter = null;
    setKnobSvgCoords(SVG_KNOB_AT_REST.cx, SVG_KNOB_AT_REST.cy);
    emitStick(0, 0);
    if (buttonPointers.size > 0 || heldIndices.size > 0) {
      buttonPointers.clear();
      reconcileHeldButtons();
    }
    sink.clearLatches?.();
  };

  const refreshButtonGeomCache = (): CachedButton[] => {
    const entries: CachedButton[] = [];
    for (const btn of allButtonElements) {
      const box = btn.getBoundingClientRect();
      if (isHiddenRect(box)) continue;
      entries.push({
        element: btn,
        index: buttonIndex(btn.getAttribute('data-idx') ?? undefined),
        box,
        radius: cornerRadius(getStyle(btn).borderTopLeftRadius),
      });
    }
    buttonGeomCache = entries;
    return entries;
  };

  const cachedButtons = (): readonly CachedButton[] => buttonGeomCache ?? refreshButtonGeomCache();

  const updateStickFromPointer = (clientX: number, clientY: number): void => {
    if (!stickCenter) return;
    const snap = model.getSnapshot();
    const reading = stickReading(stickCenter, clientX, clientY, {
      radius: STICK_RADIUS,
      deadzone: snap.layout.stickDeadzone,
      sensitivity: snap.layout.stickSensitivity,
    });
    const svgPos = svgKnobPosition(reading.knobX, reading.knobY, STICK_RADIUS);
    setKnobSvgCoords(svgPos.cx, svgPos.cy);
    emitStick(reading.lx, reading.ly);
  };

  const isStickTarget = (target: EventTarget | null): boolean =>
    target === stickZone || target === stickSvg || target === stickRing || target === stickGate || target === stickKnob;

  const onPointerDown = (rawEv: Event): void => {
    if (!model.canEmitGameplayInput()) return;
    const ev = asPointerEvent(rawEv);
    if (!ev) return;
    ev.preventDefault();
    try {
      root.setPointerCapture?.(ev.pointerId);
    } catch {
      // Synthetic pointer events in tests may not be registered with browser pointer capture.
    }
    const buttons = refreshButtonGeomCache();
    const zoneBox = stickZone.getBoundingClientRect();
    if (isStickTarget(ev.target) || pointInStickZone(zoneBox, ev.clientX, ev.clientY)) {
      stickPointerId = ev.pointerId;
      if (buttonPointers.delete(ev.pointerId)) reconcileHeldButtons();
      stickCenter = stickOrigin(zoneBox, ev.clientX, ev.clientY);
      const offset = originOffset(zoneBox, stickCenter);
      const svgPos = svgKnobPosition(offset.x, offset.y);
      setKnobSvgCoords(svgPos.cx, svgPos.cy);
      updateStickFromPointer(ev.clientX, ev.clientY);
      return;
    }
    let hitIdx: number | undefined;
    for (const entry of buttons) {
      if (pointOnButton(entry.box, entry.radius, ev.clientX, ev.clientY)) {
        hitIdx = entry.index;
        break;
      }
    }
    buttonPointers.set(ev.pointerId, hitIdx !== undefined ? new Set([hitIdx]) : new Set());
    reconcileHeldButtons();
  };

  const onPointerMove = (rawEv: Event): void => {
    if (!model.canEmitGameplayInput()) return;
    const ev = asPointerEvent(rawEv);
    if (!ev) return;
    if (ev.pointerId === stickPointerId && stickCenter) {
      ev.preventDefault();
      updateStickFromPointer(ev.clientX, ev.clientY);
      return;
    }
    if (!buttonPointers.has(ev.pointerId)) return;
    ev.preventDefault();
    const under = new Set<number>();
    for (const entry of cachedButtons()) {
      if (entry.index !== undefined && pointNearButton(entry.box, entry.radius, ev.clientX, ev.clientY, SLOP_PX)) {
        under.add(entry.index);
      }
    }
    buttonPointers.set(ev.pointerId, under);
    reconcileHeldButtons();
  };

  const onPointerUpOrCancel = (rawEv: Event): void => {
    const ev = asPointerEvent(rawEv);
    if (!ev) return;
    if (ev.pointerId === stickPointerId) {
      ev.preventDefault();
      stickPointerId = null;
      stickCenter = null;
      setKnobSvgCoords(SVG_KNOB_AT_REST.cx, SVG_KNOB_AT_REST.cy);
      emitStick(0, 0);
      return;
    }
    if (!buttonPointers.has(ev.pointerId)) return;
    ev.preventDefault();
    buttonPointers.delete(ev.pointerId);
    reconcileHeldButtons();
  };

  const setToggle = (el: Element, attr: string, val: string, clearWhen: string): void => {
    if (val === clearWhen) el.removeAttribute(attr);
    else el.setAttribute(attr, val);
  };

  const syncLayout = (): void => {
    const snap = model.getSnapshot();
    const orientation = snap.design.active ? snap.design.orientation : resolveOrientation();
    const map = orientation === 'portrait' ? snap.layout.portrait : snap.layout.landscape;

    root.hidden = !snap.visible;
    root.classList.toggle('vgp-hidden', !snap.visible);
    root.classList.toggle('vgp-design-active', snap.design.active);
    root.setAttribute('data-vgp-visible', String(snap.visible));
    root.setAttribute('data-vgp-orientation', orientation);

    for (const gid of VGP_GROUP_IDS) {
      const cfg = map[gid];
      const dx = String(toOffsetStep(cfg.x));
      const dy = String(toOffsetStep(cfg.y));
      const sc = toScaleToken(cfg.scale);
      for (const el of groupElements.get(gid) ?? []) {
        setToggle(el, 'data-vgp-dx', dx, '0');
        setToggle(el, 'data-vgp-dy', dy, '0');
        setToggle(el, 'data-vgp-scale', sc, '1');
        el.classList.toggle('vgp-group-selected', snap.design.active && snap.design.selectedGroup === gid);
      }
    }
    if (!snap.canEmitGameplayInput) {
      clearTouches();
      buttonGeomCache = null;
    }
  };

  const onVisibilityChange = (): void => {
    if (doc.hidden) clearTouches();
  };
  const onResize = (): void => {
    buttonGeomCache = null;
    syncLayout();
  };
  const pointerEvents: readonly (readonly [string, (ev: Event) => void])[] = [
    ['pointerdown', onPointerDown],
    ['pointermove', onPointerMove],
    ['pointerup', onPointerUpOrCancel],
    ['pointercancel', onPointerUpOrCancel],
  ];
  for (const [evType, fn] of pointerEvents) root.addEventListener(evType, fn);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  globalThis.addEventListener('blur', clearTouches);
  globalThis.addEventListener('resize', onResize);

  const unsubModel = model.subscribe(syncLayout);
  container.appendChild(root);
  syncLayout();

  return {
    root,
    stickZone,
    stickKnob,
    getGroupElements: (group) => [...(groupElements.get(group) ?? [])],
    getVisibleGroupElement: (group) => {
      const list = groupElements.get(group) ?? [];
      for (const el of list) {
        if (!isHiddenRect(el.getBoundingClientRect())) return el;
      }
      return list[0] ?? null;
    },
    syncLayout,
    clearTouches,
    dispose(): void {
      unsubModel();
      clearTouches();
      for (const [evType, fn] of pointerEvents) root.removeEventListener(evType, fn);
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      globalThis.removeEventListener('blur', clearTouches);
      globalThis.removeEventListener('resize', onResize);
      root.remove();
    },
  };
}

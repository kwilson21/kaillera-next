/**
 * CSP-clean Virtual On-Screen Gamepad (VGP) DOM/SVG builder and multi-touch event binder.
 *
 * Strictly avoids HTML string injection, inline styles, global `window` references, and explicit `any`.
 * Visibility and layout transforms use `hidden`, CSS classes, `data-vgp-*` attributes, and SVG `transform` attributes.
 */
import type { N64Input } from '../../../shared/protocol/wire-codec.ts';
import type { InputSabWriter } from '../../input/input-sab.ts';
import { setShown } from '../../play/dom-visibility.ts';
import {
  buttonIndex,
  computeButtonsAndCStick,
  cornerRadius,
  findHitButtonIndex,
  pointNearButton,
  SLOP_PX,
  VGP_BUTTONS,
  type VgpRect,
} from './vgp-buttons.ts';
import {
  syncOffsetAttributes,
  toOffsetPx,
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
import { asPointerEvent, bindVgpContactListeners, type VgpPointerEventLike } from './vgp-touch.ts';

export { asPointerEvent, type VgpPointerEventLike };

export const VGP_OVERLAY_ID = 'virtual-gamepad';
const SVG_NS = 'http://www.w3.org/2000/svg';

export interface VgpInputSink {
  setTouchButton(mask: number, pressed: boolean): void;
  setTouchStick(lx: number, ly: number): void;
  setTouchCStick?(cx: number, cy: number): void;
  clearLatches?(): void;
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
  readonly isAllowedVisible?: () => boolean;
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
  const shoulderSpacer = mkDiv('vgp-shoulder-spacer');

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

  const allButtonElements: HTMLElement[] = [];
  const buttonsByIndex = new Map<number, HTMLElement[]>();
  const addButton = (parent: HTMLElement, def: (typeof VGP_BUTTONS)[number], group?: VgpGroupId): void => {
    const btn = doc.createElement('div');
    btn.className = group ? `vgp-btn ${def.className} vgp-group` : `vgp-btn ${def.className}`;
    btn.textContent = def.label;
    btn.setAttribute('role', 'button');
    btn.setAttribute('data-idx', String(def.index));
    btn.setAttribute('aria-label', def.ariaLabel);
    if (group) {
      btn.setAttribute('data-vgp-group', group);
      groupElements.get(group)?.push(btn);
    }
    parent.appendChild(btn);
    allButtonElements.push(btn);
    const list = buttonsByIndex.get(def.index) ?? [];
    list.push(btn);
    buttonsByIndex.set(def.index, list);
  };
  for (const def of VGP_BUTTONS) {
    if (def.className === 'vgp-l') {
      addButton(shoulders, def, 'l');
      shoulders.appendChild(shoulderSpacer);
    } else if (def.className === 'vgp-r') addButton(shoulders, def, 'r');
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
  const stickKnob = mkCircle('vgp-stick-knob', '24');
  stickSvg.append(stickRing, stickKnob);
  stickZone.appendChild(stickSvg);

  let stickContactKey: string | null = null;
  let stickCenter: Point | null = null;
  let stickOriginOffset: Point = { x: 0, y: 0 };
  let lastLx = 0;
  let lastLy = 0;
  const buttonContacts = new Map<string, ReadonlySet<number>>();
  let heldIndices = new Set<number>();
  let buttonGeomCache: CachedButton[] | null = null;

  const setKnobTransform = (dx: number, dy: number): void => {
    stickKnob.setAttribute('transform', 'translate(' + dx + ' ' + dy + ')');
  };
  setKnobTransform(SVG_KNOB_AT_REST.dx, SVG_KNOB_AT_REST.dy);

  const emitStick = (lx: number, ly: number): void => {
    if (lx === lastLx && ly === lastLy) return;
    lastLx = lx;
    lastLy = ly;
    sink.setTouchStick(lx, ly);
  };

  const reconcileHeldButtons = (): void => {
    const nextHeld = new Set<number>();
    for (const indices of buttonContacts.values()) {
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
    stickContactKey = null;
    stickCenter = null;
    stickOriginOffset = { x: 0, y: 0 };
    setKnobTransform(SVG_KNOB_AT_REST.dx, SVG_KNOB_AT_REST.dy);
    emitStick(0, 0);
    if (buttonContacts.size > 0 || heldIndices.size > 0) {
      buttonContacts.clear();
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

  const updateStickFromContact = (clientX: number, clientY: number): void => {
    if (!stickCenter) return;
    const snap = model.getSnapshot();
    const reading = stickReading(stickCenter, clientX, clientY, {
      radius: STICK_RADIUS,
      deadzone: snap.layout.stickDeadzone,
      sensitivity: snap.layout.stickSensitivity,
    });
    const svgPos = svgKnobPosition(
      stickOriginOffset.x + reading.knobX,
      stickOriginOffset.y + reading.knobY,
      STICK_RADIUS,
    );
    setKnobTransform(svgPos.dx, svgPos.dy);
    emitStick(reading.lx, reading.ly);
  };

  const isStickTarget = (target: EventTarget | null): boolean =>
    target === stickZone || target === stickSvg || target === stickRing || target === stickKnob;

  const handleContactStart = (key: string, clientX: number, clientY: number, target: EventTarget | null): void => {
    const zoneBox = stickZone.getBoundingClientRect();
    const wantsStick =
      stickContactKey === null || stickContactKey === key
        ? isStickTarget(target) || pointInStickZone(zoneBox, clientX, clientY)
        : isStickTarget(target);
    if (wantsStick) {
      stickContactKey = key;
      if (buttonContacts.delete(key)) reconcileHeldButtons();
      stickCenter = stickOrigin(zoneBox, clientX, clientY);
      stickOriginOffset = originOffset(zoneBox, stickCenter);
      updateStickFromContact(clientX, clientY);
      return;
    }
    const hitIdx = findHitButtonIndex(cachedButtons(), clientX, clientY, SLOP_PX);
    buttonContacts.set(key, hitIdx !== undefined ? new Set([hitIdx]) : new Set());
    reconcileHeldButtons();
  };

  const handleContactMove = (key: string, clientX: number, clientY: number): void => {
    if (key === stickContactKey && stickCenter) {
      updateStickFromContact(clientX, clientY);
      return;
    }
    if (!buttonContacts.has(key)) return;
    const under = new Set<number>();
    for (const entry of cachedButtons()) {
      if (entry.index !== undefined && pointNearButton(entry.box, entry.radius, clientX, clientY, SLOP_PX)) {
        under.add(entry.index);
      }
    }
    buttonContacts.set(key, under);
    reconcileHeldButtons();
  };

  const handleContactEnd = (key: string): boolean => {
    if (key === stickContactKey) {
      stickContactKey = null;
      stickCenter = null;
      stickOriginOffset = { x: 0, y: 0 };
      setKnobTransform(SVG_KNOB_AT_REST.dx, SVG_KNOB_AT_REST.dy);
      emitStick(0, 0);
      return true;
    }
    if (!buttonContacts.has(key)) return false;
    buttonContacts.delete(key);
    reconcileHeldButtons();
    return true;
  };

  const setToggle = (el: Element, attr: string, val: string, clearWhen: string): void => {
    if (val === clearWhen) el.removeAttribute(attr);
    else el.setAttribute(attr, val);
  };

  const syncLayout = (): void => {
    const snap = model.getSnapshot();
    const effectiveVisible = snap.visible && (opts.isAllowedVisible ? opts.isAllowedVisible() : true);
    const orientation = snap.design.active ? snap.design.orientation : resolveOrientation();
    const map = orientation === 'portrait' ? snap.layout.portrait : snap.layout.landscape;

    setShown(root, effectiveVisible);
    doc.body?.classList?.toggle('vgp-visible', effectiveVisible);
    doc.body?.classList?.toggle('vgp-design-open', snap.design.active);
    root.classList.toggle('vgp-design-active', snap.design.active);
    root.setAttribute('data-vgp-visible', String(effectiveVisible));
    root.setAttribute('data-vgp-orientation', orientation);

    for (const gid of VGP_GROUP_IDS) {
      const cfg = map[gid];
      const px = toOffsetPx(cfg.x);
      const py = toOffsetPx(cfg.y);
      const sc = toScaleToken(cfg.scale);
      for (const el of groupElements.get(gid) ?? []) {
        syncOffsetAttributes(el, 'x', px);
        syncOffsetAttributes(el, 'y', py);
        setToggle(el, 'data-vgp-scale', sc, '1');
        el.classList.toggle('vgp-group-selected', snap.design.active && snap.design.selectedGroup === gid);
      }
    }
    buttonGeomCache = null;
    if (!effectiveVisible || !snap.canEmitGameplayInput) clearTouches();
  };

  const onVisibilityChange = (): void => {
    if (doc.hidden) clearTouches();
  };
  const onResize = (): void => {
    buttonGeomCache = null;
    const nextOrientation = resolveOrientation();
    const snap = model.getSnapshot();
    if (snap.design.active && snap.design.orientation !== nextOrientation) {
      model.setOrientation(nextOrientation);
      return;
    }
    syncLayout();
  };
  const unbindContacts = bindVgpContactListeners(
    root,
    {
      canEmit: () => model.canEmitGameplayInput(),
      onBeginBatch: (kind) => {
        if (kind === 'touch') buttonGeomCache = null;
      },
      onContactStart: handleContactStart,
      onContactMove: handleContactMove,
      onContactEnd: handleContactEnd,
      hasActiveContact: (key) => key === stickContactKey || buttonContacts.has(key),
    },
    doc,
  );
  doc.addEventListener('visibilitychange', onVisibilityChange);
  globalThis.addEventListener?.('blur', clearTouches);
  globalThis.addEventListener?.('resize', onResize);
  globalThis.addEventListener?.('orientationchange', onResize);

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
      unbindContacts();
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      globalThis.removeEventListener?.('blur', clearTouches);
      globalThis.removeEventListener?.('resize', onResize);
      globalThis.removeEventListener?.('orientationchange', onResize);
      if (typeof doc.body?.classList?.remove === 'function')
        doc.body.classList.remove('vgp-visible', 'vgp-design-open');
      else {
        doc.body?.classList?.toggle?.('vgp-visible', false);
        doc.body?.classList?.toggle?.('vgp-design-open', false);
      }
      root.remove();
    },
  };
}

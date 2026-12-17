/**
 * CSP-clean Virtual On-Screen Gamepad (VGP) DOM/SVG builder and multi-touch event binder.
 *
 * Strictly avoids HTML string injection, inline styles, global `window` references, and explicit `any`.
 * Visibility and layout transforms use `hidden`, CSS classes, `data-vgp-*` attributes, and SVG `transform` attributes.
 */
import { setShown } from '../../play/dom-visibility.ts';
import {
  buttonIndex,
  computeButtonsAndCStick,
  cornerRadius,
  createCallbackInputSink,
  createSabInputSink,
  findHitButtonIndex,
  pointNearButton,
  publishButtonOutput,
  SLOP_PX,
  VGP_BUTTONS,
  type VgpInputSink,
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
  DEADZONE,
  DEFAULT_SENSITIVITY,
  pointInStickZone,
  STICK_RADIUS,
  STICK_SLOP_PX,
  SVG_KNOB_AT_REST,
  SVG_STICK_CENTER,
  SVG_STICK_VIEWBOX_SIZE,
  stickOrigin,
  stickReading,
  stickTravelRadius,
  svgKnobPosition,
  type Point,
} from './vgp-stick.ts';
import { asPointerEvent, bindVgpContactListeners, type VgpPointerEventLike } from './vgp-touch.ts';

export { asPointerEvent, createCallbackInputSink, createSabInputSink, type VgpInputSink, type VgpPointerEventLike };

export const VGP_OVERLAY_ID = 'virtual-gamepad';
const SVG_NS = 'http://www.w3.org/2000/svg';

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
  let activeStickRadius = STICK_RADIUS;
  let lastLx = 0;
  let lastLy = 0;
  let lastKnobDx = Number.NaN;
  let lastKnobDy = Number.NaN;
  const buttonContacts = new Map<string, ReadonlySet<number>>();
  let heldIndices = new Set<number>();
  let buttonGeomCache: CachedButton[] | null = null;
  let stickZoneRect: VgpRect | null = null;
  let cachedDeadzone = DEADZONE;
  let cachedSensitivity = DEFAULT_SENSITIVITY;

  const setKnobTransform = (dx: number, dy: number): void => {
    if (dx === lastKnobDx && dy === lastKnobDy) return;
    lastKnobDx = dx;
    lastKnobDy = dy;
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
    publishButtonOutput(sink, computeButtonsAndCStick(heldIndices), computeButtonsAndCStick(nextHeld));
    const toggleAll = (idx: number, active: boolean): void => {
      for (const btn of buttonsByIndex.get(idx) ?? []) btn.classList.toggle('active', active);
    };
    for (const idx of heldIndices) if (!nextHeld.has(idx)) toggleAll(idx, false);
    for (const idx of nextHeld) if (!heldIndices.has(idx)) toggleAll(idx, true);
    heldIndices = nextHeld;
  };

  const clearTouches = (): void => {
    stickContactKey = null;
    stickCenter = null;
    activeStickRadius = STICK_RADIUS;
    emitStick(0, 0);
    setKnobTransform(SVG_KNOB_AT_REST.dx, SVG_KNOB_AT_REST.dy);
    if (buttonContacts.size > 0 || heldIndices.size > 0) {
      buttonContacts.clear();
      reconcileHeldButtons();
    }
    sink.clearLatches?.();
  };

  const invalidateGeomCache = (): void => {
    buttonGeomCache = null;
    stickZoneRect = null;
  };

  const getStickZoneRect = (): VgpRect => {
    if (stickZoneRect && !isHiddenRect(stickZoneRect)) return stickZoneRect;
    const rect = stickZone.getBoundingClientRect();
    if (!isHiddenRect(rect)) stickZoneRect = rect;
    return rect;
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
    if (entries.length > 0) buttonGeomCache = entries;
    return entries;
  };

  const cachedButtons = (): readonly CachedButton[] => buttonGeomCache ?? refreshButtonGeomCache();

  const updateStickFromContact = (clientX: number, clientY: number): void => {
    if (!stickCenter) return;
    const reading = stickReading(stickCenter, clientX, clientY, {
      radius: activeStickRadius,
      deadzone: cachedDeadzone,
      sensitivity: cachedSensitivity,
    });
    emitStick(reading.lx, reading.ly);
    const svgPos = svgKnobPosition(reading.knobX, reading.knobY, activeStickRadius);
    setKnobTransform(svgPos.dx, svgPos.dy);
  };

  const isStickTarget = (target: EventTarget | null): boolean =>
    target === stickZone || target === stickSvg || target === stickRing || target === stickKnob;

  const engageStick = (key: string, zoneBox: VgpRect, clientX: number, clientY: number): void => {
    stickContactKey = key;
    if (buttonContacts.delete(key)) reconcileHeldButtons();
    stickCenter = stickOrigin(zoneBox, clientX, clientY);
    activeStickRadius = stickTravelRadius(zoneBox);
    updateStickFromContact(clientX, clientY);
  };

  const handleContactStart = (key: string, clientX: number, clientY: number, target: EventTarget | null): void => {
    const zoneBox = getStickZoneRect();
    const wantsStick =
      stickContactKey === null || stickContactKey === key
        ? isStickTarget(target) || pointInStickZone(zoneBox, clientX, clientY)
        : isStickTarget(target);
    if (wantsStick) {
      engageStick(key, zoneBox, clientX, clientY);
      return;
    }
    const hitIdx = findHitButtonIndex(cachedButtons(), clientX, clientY, SLOP_PX);
    if (
      hitIdx === undefined &&
      stickContactKey === null &&
      pointInStickZone(zoneBox, clientX, clientY, STICK_SLOP_PX)
    ) {
      engageStick(key, zoneBox, clientX, clientY);
      return;
    }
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
      activeStickRadius = STICK_RADIUS;
      emitStick(0, 0);
      setKnobTransform(SVG_KNOB_AT_REST.dx, SVG_KNOB_AT_REST.dy);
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
    cachedDeadzone = snap.layout.stickDeadzone;
    cachedSensitivity = snap.layout.stickSensitivity;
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
    invalidateGeomCache();
    if (!effectiveVisible || !snap.canEmitGameplayInput) clearTouches();
  };

  const onVisibilityChange = (): void => {
    if (doc.hidden) clearTouches();
  };
  const onResize = (): void => {
    invalidateGeomCache();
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
      onContactStart: handleContactStart,
      onContactMove: handleContactMove,
      onContactEnd: handleContactEnd,
      hasActiveContact: (key) => key === stickContactKey || buttonContacts.has(key),
    },
    doc,
  );
  doc.addEventListener('visibilitychange', onVisibilityChange);
  doc.addEventListener('fullscreenchange', invalidateGeomCache);
  globalThis.addEventListener?.('blur', clearTouches);
  globalThis.addEventListener?.('resize', onResize);
  globalThis.addEventListener?.('orientationchange', onResize);
  globalThis.addEventListener?.('scroll', invalidateGeomCache, { passive: true });
  const vv = typeof globalThis.visualViewport !== 'undefined' ? globalThis.visualViewport : null;
  vv?.addEventListener?.('resize', invalidateGeomCache);
  vv?.addEventListener?.('scroll', invalidateGeomCache);
  const ro =
    typeof globalThis.ResizeObserver === 'function' ? new globalThis.ResizeObserver(invalidateGeomCache) : null;
  ro?.observe(root);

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
      doc.removeEventListener('fullscreenchange', invalidateGeomCache);
      globalThis.removeEventListener?.('blur', clearTouches);
      globalThis.removeEventListener?.('resize', onResize);
      globalThis.removeEventListener?.('orientationchange', onResize);
      globalThis.removeEventListener?.('scroll', invalidateGeomCache);
      vv?.removeEventListener?.('resize', invalidateGeomCache);
      vv?.removeEventListener?.('scroll', invalidateGeomCache);
      ro?.disconnect();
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

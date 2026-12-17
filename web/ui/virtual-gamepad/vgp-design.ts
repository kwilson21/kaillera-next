/**
 * CSP-clean VGP Design Mode interactive drag/resize/reset overlay.
 *
 * Isolates gameplay input emission completely while active (`model.enterDesignMode()`),
 * renders selection & resize handles via SVG viewBox attributes (zero inline styles, zero HTML string injection,
 * zero global `window` references, zero explicit `any`), and persists normalized layout positions via `VgpModel`.
 */
import { clampGroupOffset, collectClampBounds, isNonEmptyRect, measureTightGroupRect } from './vgp-bounds.ts';
import type { VgpRect } from './vgp-buttons.ts';
import {
  isVgpGroupId,
  toOffsetPx,
  toScaleToken,
  VGP_GROUP_IDS,
  VGP_SCALE_STEPS,
  type VgpGroupId,
  type VgpModel,
  type VgpOrientation,
} from './vgp-model.ts';
import { asPointerEvent, type VgpViewHandle } from './vgp-view.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DESIGN_VIEWBOX = 1000;
const EMPTY_RECT: VgpRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };

const GROUP_LABELS: Readonly<Record<VgpGroupId, string>> = Object.freeze({
  dpad: 'D-Pad',
  stick: 'Analog Stick',
  cbuttons: 'C-Buttons',
  ab: 'A / B',
  l: 'L Shoulder',
  r: 'R Shoulder',
  z: 'Z Trigger',
  start: 'Start',
});

export interface VgpDesignOptions {
  readonly doc: Document;
  readonly model: VgpModel;
  readonly view: VgpViewHandle;
  readonly container?: HTMLElement;
}

export interface VgpDesignHandle {
  readonly overlay: HTMLElement;
  readonly selectionRect: SVGElement;
  readonly resizeHandle: SVGElement;
  refreshSelection(): void;
  dispose(): void;
}

type DragSession =
  | {
      readonly kind: 'move';
      readonly group: VgpGroupId;
      readonly pointerId: number;
      readonly startX: number;
      readonly startY: number;
      readonly initialPxX: number;
      readonly initialPxY: number;
      readonly initialTightRect: VgpRect;
    }
  | {
      readonly kind: 'resize';
      readonly group: VgpGroupId;
      readonly pointerId: number;
      readonly startX: number;
      readonly startY: number;
      readonly initialScale: number;
    };

function findGroupFromTarget(target: EventTarget | null, boundary: HTMLElement): VgpGroupId | null {
  let cur: Element | null = target instanceof Element ? target : null;
  while (cur && cur !== boundary) {
    const raw = cur.getAttribute('data-vgp-group');
    if (isVgpGroupId(raw)) return raw;
    cur = cur.parentElement;
  }
  return null;
}

function trySetPointerCapture(target: EventTarget | null, pointerId: number): void {
  try {
    if (target && 'setPointerCapture' in target && typeof target.setPointerCapture === 'function') {
      // SAFETY: verified setPointerCapture is a callable method on target above.
      (target as Element).setPointerCapture(pointerId);
    }
  } catch {
    // Synthetic or detached pointer targets may reject capture.
  }
}

function stepScale(current: number, delta: -1 | 1): number {
  const token = Number(toScaleToken(current));
  let idx = VGP_SCALE_STEPS.indexOf(1);
  for (let i = 0; i < VGP_SCALE_STEPS.length; i += 1) {
    if (VGP_SCALE_STEPS[i] === token) {
      idx = i;
      break;
    }
  }
  const nextIdx = Math.max(0, Math.min(VGP_SCALE_STEPS.length - 1, idx + delta));
  return VGP_SCALE_STEPS[nextIdx] ?? 1;
}

function scaleRectAroundCenter(rect: VgpRect, factor: number): VgpRect {
  if (!isNonEmptyRect(rect) || !Number.isFinite(factor) || factor <= 0 || factor === 1) return rect;
  const cx = (rect.left + rect.right) / 2;
  const cy = (rect.top + rect.bottom) / 2;
  const halfW = (rect.width * factor) / 2;
  const halfH = (rect.height * factor) / 2;
  return {
    left: cx - halfW,
    top: cy - halfH,
    right: cx + halfW,
    bottom: cy + halfH,
    width: halfW * 2,
    height: halfH * 2,
  };
}

export function mountVgpDesignMode(opts: VgpDesignOptions): VgpDesignHandle {
  const { doc, model, view } = opts;
  const container = opts.container ?? doc.body;

  const overlay = doc.createElement('div');
  overlay.className = 'vgp-design-overlay';
  overlay.setAttribute('role', 'region');
  overlay.setAttribute('aria-label', 'Virtual gamepad layout designer');
  overlay.hidden = true;

  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'vgp-design-svg');
  svg.setAttribute('viewBox', `0 0 ${DESIGN_VIEWBOX} ${DESIGN_VIEWBOX}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const selectionRect = doc.createElementNS(SVG_NS, 'rect');
  selectionRect.setAttribute('class', 'vgp-design-selection');
  selectionRect.setAttribute('x', '0');
  selectionRect.setAttribute('y', '0');
  selectionRect.setAttribute('width', '0');
  selectionRect.setAttribute('height', '0');
  selectionRect.setAttribute('rx', '8');

  const resizeHandle = doc.createElementNS(SVG_NS, 'circle');
  resizeHandle.setAttribute('class', 'vgp-design-resize-handle');
  resizeHandle.setAttribute('data-vgp-action', 'resize');
  resizeHandle.setAttribute('cx', '0');
  resizeHandle.setAttribute('cy', '0');
  resizeHandle.setAttribute('r', '14');

  svg.appendChild(selectionRect);
  svg.appendChild(resizeHandle);
  overlay.appendChild(svg);

  const bar = doc.createElement('div');
  bar.className = 'vgp-design-bar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Layout editor controls');

  const title = doc.createElement('span');
  title.className = 'vgp-design-title';
  const selectedLabel = doc.createElement('strong');
  selectedLabel.className = 'vgp-design-selected-label';
  selectedLabel.textContent = GROUP_LABELS.ab;
  title.appendChild(doc.createTextNode('Layout: '));
  title.appendChild(selectedLabel);

  const mkActionBtn = (label: string, action: string, extraClass?: string): HTMLButtonElement => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = extraClass ? `vgp-design-btn ${extraClass}` : 'vgp-design-btn';
    btn.textContent = label;
    btn.setAttribute('data-vgp-action', action);
    return btn;
  };

  const nextGroupBtn = mkActionBtn('Next', 'next-group');
  const scaleDownBtn = mkActionBtn('Smaller', 'scale-down');
  const scaleUpBtn = mkActionBtn('Larger', 'scale-up');
  const resetGroupBtn = mkActionBtn('Reset Group', 'reset-group');
  const resetAllBtn = mkActionBtn('Reset All', 'reset-all');
  const cancelBtn = mkActionBtn('Cancel', 'cancel', 'vgp-design-cancel');
  const doneBtn = mkActionBtn('Done', 'done', 'vgp-design-done');

  bar.append(title, nextGroupBtn, scaleDownBtn, scaleUpBtn, resetGroupBtn, resetAllBtn, cancelBtn, doneBtn);
  overlay.appendChild(bar);

  let drag: DragSession | null = null;

  const refreshSelection = (): void => {
    const snap = model.getSnapshot();
    const active = snap.design.active;
    overlay.hidden = !active;
    overlay.classList.toggle('vgp-design-visible', active);

    const selected = snap.design.selectedGroup;
    selectedLabel.textContent = selected ? GROUP_LABELS[selected] : 'None';

    if (!active || !selected) {
      selectionRect.setAttribute('width', '0');
      selectionRect.setAttribute('height', '0');
      resizeHandle.setAttribute('cx', '0');
      resizeHandle.setAttribute('cy', '0');
      return;
    }

    const groupEl = view.getVisibleGroupElement(selected);
    const svgBox = svg.getBoundingClientRect();
    const overlayBox = isNonEmptyRect(svgBox) ? svgBox : overlay.getBoundingClientRect();
    const groupBox = groupEl ? measureTightGroupRect(groupEl) : undefined;
    if (!groupBox || !isNonEmptyRect(overlayBox) || !isNonEmptyRect(groupBox)) {
      selectionRect.setAttribute('x', '0');
      selectionRect.setAttribute('y', '0');
      selectionRect.setAttribute('width', '0');
      selectionRect.setAttribute('height', '0');
      resizeHandle.setAttribute('cx', '0');
      resizeHandle.setAttribute('cy', '0');
      return;
    }

    const x = Math.round(((groupBox.left - overlayBox.left) / overlayBox.width) * DESIGN_VIEWBOX);
    const y = Math.round(((groupBox.top - overlayBox.top) / overlayBox.height) * DESIGN_VIEWBOX);
    const width = Math.max(1, Math.round((groupBox.width / overlayBox.width) * DESIGN_VIEWBOX));
    const height = Math.max(1, Math.round((groupBox.height / overlayBox.height) * DESIGN_VIEWBOX));
    selectionRect.setAttribute('x', String(x));
    selectionRect.setAttribute('y', String(y));
    selectionRect.setAttribute('width', String(width));
    selectionRect.setAttribute('height', String(height));
    resizeHandle.setAttribute('cx', String(x + width));
    resizeHandle.setAttribute('cy', String(y + height));
  };

  const findGroupAtPoint = (x: number, y: number): VgpGroupId | null => {
    for (const gid of VGP_GROUP_IDS) {
      const el = view.getVisibleGroupElement(gid);
      if (!el) continue;
      const box = measureTightGroupRect(el);
      if (isNonEmptyRect(box) && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
        return gid;
      }
    }
    return null;
  };

  const onRootPointerDown = (rawEv: Event): void => {
    const snap = model.getSnapshot();
    if (!snap.design.active) return;
    const ev = asPointerEvent(rawEv);
    if (!ev || ev.target === resizeHandle) return;
    const hitGroup = findGroupFromTarget(ev.target, view.root) ?? findGroupAtPoint(ev.clientX, ev.clientY);
    if (!hitGroup) return;
    ev.preventDefault();
    trySetPointerCapture(ev.target, ev.pointerId);
    const map = snap.design.orientation === 'portrait' ? snap.layout.portrait : snap.layout.landscape;
    const initial = map[hitGroup];
    const groupEl = view.getVisibleGroupElement(hitGroup);
    model.selectGroup(hitGroup);
    model.setDraggingGroup(hitGroup);
    drag = {
      kind: 'move',
      group: hitGroup,
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      initialPxX: toOffsetPx(initial.x),
      initialPxY: toOffsetPx(initial.y),
      initialTightRect: groupEl ? measureTightGroupRect(groupEl) : EMPTY_RECT,
    };
  };

  const onResizePointerDown = (rawEv: Event): void => {
    const snap = model.getSnapshot();
    if (!snap.design.active || !snap.design.selectedGroup) return;
    const ev = asPointerEvent(rawEv);
    if (!ev) return;
    ev.preventDefault();
    trySetPointerCapture(ev.target, ev.pointerId);
    const group = snap.design.selectedGroup;
    const map = snap.design.orientation === 'portrait' ? snap.layout.portrait : snap.layout.landscape;
    model.setDraggingGroup(group);
    drag = {
      kind: 'resize',
      group,
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      initialScale: map[group].scale,
    };
  };

  const applyScaleAndClamp = (orientation: VgpOrientation, group: VgpGroupId, desiredScale: number): void => {
    const beforeSnap = model.getSnapshot();
    const beforeMap = orientation === 'portrait' ? beforeSnap.layout.portrait : beforeSnap.layout.landscape;
    const prev = beforeMap[group];
    const groupEl = view.getVisibleGroupElement(group);
    const preRect = groupEl ? measureTightGroupRect(groupEl) : EMPTY_RECT;

    const updated = model.updateGroupLayout(orientation, group, { scale: desiredScale });
    if (!groupEl || !isNonEmptyRect(preRect)) return;

    const prevCssScale = Number(toScaleToken(prev.scale));
    const nextCssScale = Number(toScaleToken(updated.scale));
    if (nextCssScale === prevCssScale) return;

    const measuredPost = measureTightGroupRect(groupEl);
    const postRect =
      Math.abs(measuredPost.width - preRect.width) > 0.01 || Math.abs(measuredPost.height - preRect.height) > 0.01
        ? measuredPost
        : scaleRectAroundCenter(preRect, nextCssScale / prevCssScale);

    const pxX = toOffsetPx(updated.x);
    const pxY = toOffsetPx(updated.y);
    const clamped = clampGroupOffset({
      initialRect: postRect,
      initialPxX: pxX,
      initialPxY: pxY,
      desiredPxX: pxX,
      desiredPxY: pxY,
      bounds: collectClampBounds(doc, bar),
    });
    if (clamped.pxX !== pxX || clamped.pxY !== pxY) {
      model.updateGroupLayout(orientation, group, { x: clamped.x, y: clamped.y });
    }
  };

  const onPointerMove = (rawEv: Event): void => {
    if (!drag) return;
    const snap = model.getSnapshot();
    if (!snap.design.active) {
      drag = null;
      return;
    }
    const ev = asPointerEvent(rawEv);
    if (!ev || ev.pointerId !== drag.pointerId) return;
    ev.preventDefault();
    const dx = ev.clientX - drag.startX;
    const dy = ev.clientY - drag.startY;
    if (drag.kind === 'move') {
      const clamped = clampGroupOffset({
        initialRect: drag.initialTightRect,
        initialPxX: drag.initialPxX,
        initialPxY: drag.initialPxY,
        desiredPxX: drag.initialPxX + dx,
        desiredPxY: drag.initialPxY + dy,
        bounds: collectClampBounds(doc, bar),
      });
      model.updateGroupLayout(snap.design.orientation, drag.group, { x: clamped.x, y: clamped.y });
    } else {
      applyScaleAndClamp(snap.design.orientation, drag.group, drag.initialScale + (dx + dy) / 240);
    }
  };

  const onPointerEnd = (rawEv: Event): void => {
    if (!drag) return;
    const ev = asPointerEvent(rawEv);
    if (!ev || ev.pointerId !== drag.pointerId) return;
    drag = null;
    model.setDraggingGroup(null);
  };

  const adjustScale = (delta: -1 | 1): void => {
    const snap = model.getSnapshot();
    const group = snap.design.selectedGroup;
    if (!snap.design.active || !group) return;
    const map = snap.design.orientation === 'portrait' ? snap.layout.portrait : snap.layout.landscape;
    applyScaleAndClamp(snap.design.orientation, group, stepScale(map[group].scale, delta));
  };

  const onNextGroup = (): void => {
    const snap = model.getSnapshot();
    if (!snap.design.active) return;
    model.cycleGroup(1);
  };
  const onScaleDown = (): void => adjustScale(-1);
  const onScaleUp = (): void => adjustScale(1);
  const onResetGroup = (): void => {
    const snap = model.getSnapshot();
    if (!snap.design.active || !snap.design.selectedGroup) return;
    model.resetGroup(snap.design.orientation, snap.design.selectedGroup);
  };
  const onResetAll = (): void => {
    const snap = model.getSnapshot();
    if (!snap.design.active) return;
    model.resetAll();
  };
  const onCancel = (): void => {
    drag = null;
    model.exitDesignMode(false);
  };
  const onDone = (): void => {
    drag = null;
    model.exitDesignMode(true);
  };

  view.root.addEventListener('pointerdown', onRootPointerDown);
  resizeHandle.addEventListener('pointerdown', onResizePointerDown);
  doc.addEventListener('pointermove', onPointerMove);
  doc.addEventListener('pointerup', onPointerEnd);
  doc.addEventListener('pointercancel', onPointerEnd);
  globalThis.addEventListener?.('resize', refreshSelection);
  globalThis.addEventListener?.('orientationchange', refreshSelection);
  nextGroupBtn.addEventListener('click', onNextGroup);
  scaleDownBtn.addEventListener('click', onScaleDown);
  scaleUpBtn.addEventListener('click', onScaleUp);
  resetGroupBtn.addEventListener('click', onResetGroup);
  resetAllBtn.addEventListener('click', onResetAll);
  cancelBtn.addEventListener('click', onCancel);
  doneBtn.addEventListener('click', onDone);

  let lastOrientation = model.getSnapshot().design.orientation;
  const unsubModel = model.subscribe((snap) => {
    if (snap.design.orientation !== lastOrientation) {
      lastOrientation = snap.design.orientation;
      if (drag) {
        drag = null;
        model.setDraggingGroup(null);
      }
    }
    refreshSelection();
  });

  container.appendChild(overlay);
  refreshSelection();

  return {
    overlay,
    selectionRect,
    resizeHandle,
    refreshSelection,
    dispose(): void {
      unsubModel();
      drag = null;
      view.root.removeEventListener('pointerdown', onRootPointerDown);
      resizeHandle.removeEventListener('pointerdown', onResizePointerDown);
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerup', onPointerEnd);
      doc.removeEventListener('pointercancel', onPointerEnd);
      globalThis.removeEventListener?.('resize', refreshSelection);
      globalThis.removeEventListener?.('orientationchange', refreshSelection);
      nextGroupBtn.removeEventListener('click', onNextGroup);
      scaleDownBtn.removeEventListener('click', onScaleDown);
      scaleUpBtn.removeEventListener('click', onScaleUp);
      resetGroupBtn.removeEventListener('click', onResetGroup);
      resetAllBtn.removeEventListener('click', onResetAll);
      cancelBtn.removeEventListener('click', onCancel);
      doneBtn.removeEventListener('click', onDone);
      overlay.remove();
    },
  };
}

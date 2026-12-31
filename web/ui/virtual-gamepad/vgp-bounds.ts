/**
 * Tight selection-box geometry measurement and non-overlapping screen-boundary clamping for VGP Design Mode.
 */
import { PLAY_IDS } from '../../site/dom-tokens.ts';
import type { VgpRect } from './vgp-buttons.ts';
import { VGP_MAX_OFFSET_PX } from './vgp-layout-codec.ts';

const EDGE_MARGIN_PX = 4;

export interface VgpClampBounds {
  readonly viewportW: number;
  readonly viewportH: number;
  readonly toolbarTop: number | null;
  readonly forbidden: readonly VgpRect[];
}

export interface VgpClampOffsetInput {
  readonly initialRect: VgpRect;
  readonly initialPxX: number;
  readonly initialPxY: number;
  readonly desiredPxX: number;
  readonly desiredPxY: number;
  readonly bounds: VgpClampBounds;
  readonly clearance?: number;
}

export interface VgpClampedOffset {
  readonly pxX: number;
  readonly pxY: number;
  readonly x: number;
  readonly y: number;
}

export function isNonEmptyRect(rect: VgpRect): boolean {
  return rect.width > 0 && rect.height > 0;
}

export function translateRect(rect: VgpRect, dx: number, dy: number): VgpRect {
  return {
    left: rect.left + dx,
    top: rect.top + dy,
    right: rect.right + dx,
    bottom: rect.bottom + dy,
    width: rect.width,
    height: rect.height,
  };
}

function collectClassDescendants(root: Element, className: string, out: Element[]): void {
  const children = root.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!child) continue;
    if (child.classList.contains(className)) out.push(child);
    collectClassDescendants(child, className, out);
  }
}

/** Measures the tight union rect of visible controls inside `groupEl`. */
export function measureTightGroupRect(groupEl: Element): VgpRect {
  const btns: Element[] = [];
  collectClassDescendants(groupEl, 'vgp-btn', btns);
  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;
  let foundBtn = false;
  for (const btn of btns) {
    const box = btn.getBoundingClientRect();
    if (!isNonEmptyRect(box)) continue;
    foundBtn = true;
    if (box.left < minLeft) minLeft = box.left;
    if (box.top < minTop) minTop = box.top;
    if (box.right > maxRight) maxRight = box.right;
    if (box.bottom > maxBottom) maxBottom = box.bottom;
  }
  if (foundBtn) {
    return {
      left: minLeft,
      top: minTop,
      right: maxRight,
      bottom: maxBottom,
      width: maxRight - minLeft,
      height: maxBottom - minTop,
    };
  }
  const rings: Element[] = [];
  collectClassDescendants(groupEl, 'vgp-stick-ring', rings);
  for (const ring of rings) {
    const box = ring.getBoundingClientRect();
    if (isNonEmptyRect(box)) return box;
  }
  return groupEl.getBoundingClientRect();
}

export function collectClampBounds(doc: Document, designBarEl: Element | null): VgpClampBounds {
  const docElRect = doc.documentElement?.getBoundingClientRect?.();
  const viewportW =
    doc.documentElement?.clientWidth ||
    (docElRect && docElRect.width > 0 ? docElRect.width : 0) ||
    (typeof globalThis.innerWidth === 'number' ? globalThis.innerWidth : 0);
  const viewportH =
    doc.documentElement?.clientHeight ||
    (docElRect && docElRect.height > 0 ? docElRect.height : 0) ||
    (typeof globalThis.innerHeight === 'number' ? globalThis.innerHeight : 0);

  let toolbarTop: number | null = null;
  const toolbar = doc.getElementById?.(PLAY_IDS.toolbar) ?? null;
  if (toolbar) {
    const tBox = toolbar.getBoundingClientRect();
    if (isNonEmptyRect(tBox) && tBox.top > EDGE_MARGIN_PX) toolbarTop = tBox.top;
  }

  const forbidden: VgpRect[] = [];
  const gameEl = doc.getElementById?.(PLAY_IDS.game) ?? null;
  if (gameEl) {
    const gBox = gameEl.getBoundingClientRect();
    if (isNonEmptyRect(gBox)) forbidden.push(gBox);
  }
  if (designBarEl) {
    const bBox = designBarEl.getBoundingClientRect();
    if (isNonEmptyRect(bBox)) forbidden.push(bBox);
  }
  return { viewportW, viewportH, toolbarTop, forbidden };
}

function clampMaxRange(px: number): number {
  const clamped = Math.max(-VGP_MAX_OFFSET_PX, Math.min(VGP_MAX_OFFSET_PX, Math.round(px)));
  return clamped === 0 ? 0 : clamped;
}

function rectsOverlap(a: VgpRect, b: VgpRect, pad: number): boolean {
  return a.left < b.right + pad && a.right > b.left - pad && a.top < b.bottom + pad && a.bottom > b.top - pad;
}

export function clampGroupOffset(input: VgpClampOffsetInput): VgpClampedOffset {
  const { initialRect, initialPxX, initialPxY, bounds } = input;
  const pad = input.clearance ?? EDGE_MARGIN_PX;
  const rawX = clampMaxRange(input.desiredPxX);
  const rawY = clampMaxRange(input.desiredPxY);
  if (!isNonEmptyRect(initialRect) || bounds.viewportW <= 0 || bounds.viewportH <= 0) {
    return { pxX: rawX, pxY: rawY, x: rawX / VGP_MAX_OFFSET_PX, y: rawY / VGP_MAX_OFFSET_PX };
  }

  const minLeft = EDGE_MARGIN_PX;
  const maxRight = Math.max(minLeft + initialRect.width, bounds.viewportW - EDGE_MARGIN_PX);
  const minTop = EDGE_MARGIN_PX;
  const maxBottomRaw =
    bounds.toolbarTop !== null && bounds.toolbarTop > EDGE_MARGIN_PX
      ? Math.min(bounds.viewportH - EDGE_MARGIN_PX, bounds.toolbarTop - EDGE_MARGIN_PX)
      : bounds.viewportH - EDGE_MARGIN_PX;
  const maxBottom = Math.max(minTop + initialRect.height, maxBottomRaw);

  const minPxX = Math.max(-VGP_MAX_OFFSET_PX, Math.ceil(initialPxX + (minLeft - initialRect.left)));
  const maxPxX = Math.min(VGP_MAX_OFFSET_PX, Math.floor(initialPxX + (maxRight - initialRect.right)));
  const minPxY = Math.max(-VGP_MAX_OFFSET_PX, Math.ceil(initialPxY + (minTop - initialRect.top)));
  const maxPxY = Math.min(VGP_MAX_OFFSET_PX, Math.floor(initialPxY + (maxBottom - initialRect.bottom)));

  const clampXOuter = (px: number): number =>
    minPxX <= maxPxX ? Math.max(minPxX, Math.min(maxPxX, Math.round(px))) : rawX;
  const clampYOuter = (px: number): number =>
    minPxY <= maxPxY ? Math.max(minPxY, Math.min(maxPxY, Math.round(px))) : rawY;

  const targetX = clampXOuter(rawX);
  const targetY = clampYOuter(rawY);

  const isClear = (pxX: number, pxY: number): boolean => {
    if (pxX < -VGP_MAX_OFFSET_PX || pxX > VGP_MAX_OFFSET_PX) return false;
    if (pxY < -VGP_MAX_OFFSET_PX || pxY > VGP_MAX_OFFSET_PX) return false;
    if (minPxX <= maxPxX && (pxX < minPxX || pxX > maxPxX)) return false;
    if (minPxY <= maxPxY && (pxY < minPxY || pxY > maxPxY)) return false;
    const cand = translateRect(initialRect, pxX - initialPxX, pxY - initialPxY);
    for (const obs of bounds.forbidden) {
      if (rectsOverlap(cand, obs, pad)) return false;
    }
    return true;
  };

  if (isClear(targetX, targetY)) {
    return {
      pxX: targetX === 0 ? 0 : targetX,
      pxY: targetY === 0 ? 0 : targetY,
      x: targetX / VGP_MAX_OFFSET_PX,
      y: targetY / VGP_MAX_OFFSET_PX,
    };
  }

  const candXs = new Set<number>([targetX, initialPxX]);
  const candYs = new Set<number>([targetY, initialPxY]);
  for (const obs of bounds.forbidden) {
    candXs.add(clampXOuter(Math.floor(initialPxX + (obs.left - pad - initialRect.right))));
    candXs.add(clampXOuter(Math.ceil(initialPxX + (obs.right + pad - initialRect.left))));
    candYs.add(clampYOuter(Math.floor(initialPxY + (obs.top - pad - initialRect.bottom))));
    candYs.add(clampYOuter(Math.ceil(initialPxY + (obs.bottom + pad - initialRect.top))));
  }

  let bestX = isClear(initialPxX, initialPxY) ? initialPxX : targetX;
  let bestY = isClear(initialPxX, initialPxY) ? initialPxY : targetY;
  let bestDistSq = Infinity;
  for (const cx of candXs) {
    for (const cy of candYs) {
      if (!isClear(cx, cy)) continue;
      const dSq = (cx - targetX) * (cx - targetX) + (cy - targetY) * (cy - targetY);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestX = cx;
        bestY = cy;
      }
    }
  }
  const pxX = bestX === 0 ? 0 : bestX;
  const pxY = bestY === 0 ? 0 : bestY;
  return { pxX, pxY, x: pxX / VGP_MAX_OFFSET_PX, y: pxY / VGP_MAX_OFFSET_PX };
}

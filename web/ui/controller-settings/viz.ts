import type { AxisName } from '../../input/gamepad-axes.ts';
import {
  cStickAxes,
  deadzoneRingRadius,
  deadzoneText,
  hundredthsFromSlider,
  percentText,
  rangeFromSlider,
  rangeRingRadius,
  rangeText,
  sensitivityText,
  sliderHundredths,
} from './logic.ts';
import { type DeadzoneKey, type PanelGamepads, RANGE_KEY, SENSITIVITY_KEY } from './model.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface ElementAttrs {
  readonly id?: string;
  readonly className?: string;
  readonly type?: string;
  readonly min?: string;
  readonly max?: string;
  readonly value?: string;
  readonly step?: string;
  readonly onClick?: () => void;
  readonly onInput?: () => void;
  readonly onChange?: () => void;
}

export function createDomEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: ElementAttrs | null,
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (attrs) {
    if (attrs.id) node.id = attrs.id;
    if (attrs.className) node.className = attrs.className;
    if (attrs.type) node.setAttribute('type', attrs.type);
    if (attrs.min) node.setAttribute('min', attrs.min);
    if (attrs.max) node.setAttribute('max', attrs.max);
    if (attrs.step) node.setAttribute('step', attrs.step);
    if (attrs.value !== undefined) {
      node.setAttribute('value', attrs.value);
      if ('value' in node) {
        // SAFETY: input/select/option elements expose `.value` as string.
        (node as HTMLInputElement).value = attrs.value;
      }
    }
    if (attrs.onClick) node.addEventListener('click', attrs.onClick);
    if (attrs.onInput) node.addEventListener('input', attrs.onInput);
    if (attrs.onChange) node.addEventListener('change', attrs.onChange);
  }
  for (const child of children) {
    if (typeof child === 'string') node.appendChild(doc.createTextNode(child));
    else if (child) node.appendChild(child);
  }
  return node;
}

interface StickDrawingRefs {
  readonly svg: SVGElement;
  readonly dot: SVGElement;
  readonly dzRing: SVGElement;
  readonly rangeRing: SVGElement;
  readonly trail1?: SVGElement | undefined;
  readonly trail2?: SVGElement | undefined;
}

function svgNode(doc: Document, tag: 'circle' | 'line', attrs: Readonly<Record<string, string>>): SVGElement {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function buildStickSvg(
  doc: Document,
  size: number,
  outerR: number,
  guideR: number,
  dzR: number,
  pad: number,
  withTrail: boolean,
): StickDrawingRefs {
  const c = String(size / 2);
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  const outer = svgNode(doc, 'circle', {
    cx: c,
    cy: c,
    r: String(outerR),
    fill: 'none',
    stroke: '#1e293b',
    'stroke-width': '1.5',
  });
  const rangeRing = svgNode(doc, 'circle', {
    cx: c,
    cy: c,
    r: String(guideR),
    fill: 'none',
    stroke: '#334155',
    'stroke-width': '1',
    'stroke-dasharray': '3,3',
    class: 'cs-range-ring',
  });
  const dzRing = svgNode(doc, 'circle', {
    cx: c,
    cy: c,
    r: String(dzR),
    fill: 'rgba(239,68,68,0.08)',
    stroke: '#ef4444',
    'stroke-width': '1',
    'stroke-opacity': '0.4',
    class: 'cs-dz-ring',
  });
  const vLine = svgNode(doc, 'line', {
    x1: c,
    y1: String(pad),
    x2: c,
    y2: String(size - pad),
    stroke: '#1e293b',
    'stroke-width': '0.5',
  });
  const hLine = svgNode(doc, 'line', {
    x1: String(pad),
    y1: c,
    x2: String(size - pad),
    y2: c,
    stroke: '#1e293b',
    'stroke-width': '0.5',
  });
  svg.append(outer, rangeRing, dzRing, vLine, hLine);
  let trail1: SVGElement | undefined;
  let trail2: SVGElement | undefined;
  if (withTrail) {
    trail2 = svgNode(doc, 'circle', { cx: c, cy: c, r: '2.5', fill: '#3b82f6', opacity: '0.2', class: 'cs-trail-2' });
    trail1 = svgNode(doc, 'circle', { cx: c, cy: c, r: '3', fill: '#3b82f6', opacity: '0.4', class: 'cs-trail-1' });
    svg.append(trail2, trail1);
  }
  const dot = svgNode(doc, 'circle', {
    cx: c,
    cy: c,
    r: withTrail ? '5' : '4',
    fill: withTrail ? '#3b82f6' : '#64748b',
    class: 'cs-dot',
  });
  svg.appendChild(dot);
  return { svg, dot, dzRing, rangeRing, trail1, trail2 };
}

export interface StickPreviewHandle {
  build(parent: HTMLElement): void;
  update(slot: number): void;
  reset(): void;
}

const clampNorm = (v: number): number => (Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0);
const clampNum = (v: number, min: number, max: number, fallback: number): number =>
  Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;

export function createStickPreview(doc: Document, gamepads: PanelGamepads): StickPreviewHandle {
  let vizLeft: StickDrawingRefs | null = null;
  let vizRight: StickDrawingRefs | null = null;
  let vizLeftCoords: HTMLElement | null = null;
  let vizRightCoords: HTMLElement | null = null;
  let vizNoGamepad: HTMLElement | null = null;
  let trailHistory = [
    { x: 60, y: 60 },
    { x: 60, y: 60 },
  ];

  const readRawAxes = (slot: number) => {
    const active = gamepads.getActiveProfile(slot);
    if (!active) return null;
    const padIndex = gamepads.getAssignments()[String(slot)]?.gamepadIndex;
    if (padIndex === undefined) return null;
    const pad = gamepads.nativeGetGamepads()[padIndex];
    if (!pad) return null;
    const profile = active.profile;
    const cStick = cStickAxes(profile.axisButtons);
    const read = (name: AxisName, index: number): number => {
      if (!Number.isInteger(index) || index < 0 || index >= pad.axes.length) return 0;
      const raw = pad.axes[index];
      if (raw === undefined || !Number.isFinite(raw)) return 0;
      return clampNorm(gamepads.axisTransform(profile, name)(raw, gamepads.axisCenter(padIndex, index)));
    };
    const stickX = profile.axes?.stickX;
    const stickY = profile.axes?.stickY;
    return {
      lx: stickX ? read('lx', stickX.index) : 0,
      ly: stickY ? read('ly', stickY.index) : 0,
      cx: read('cx', cStick.cx),
      cy: read('cy', cStick.cy),
    };
  };

  return {
    build(parent: HTMLElement): void {
      parent.appendChild(createDomEl(doc, 'div', { className: 'cs-section-label' }, 'Live Stick Preview'));
      const wrap = createDomEl(doc, 'div', { className: 'cs-viz-wrap' });
      const row = createDomEl(doc, 'div', { className: 'cs-viz-row' });

      const leftRef = buildStickSvg(doc, 120, 56, 37, 8, 8, true);
      vizLeft = leftRef;
      vizLeftCoords = createDomEl(doc, 'div', { className: 'cs-viz-coords' }, 'X: 0  Y: 0');
      const leftCol = createDomEl(
        doc,
        'div',
        { className: 'cs-viz-col' },
        createDomEl(doc, 'div', { className: 'cs-viz-label' }, 'Left Stick'),
        leftRef.svg,
        vizLeftCoords,
      );

      const rightRef = buildStickSvg(doc, 80, 36, 24, 5, 6, false);
      vizRight = rightRef;
      vizRightCoords = createDomEl(doc, 'div', { className: 'cs-viz-coords cs-viz-coords-right' }, 'X: 0  Y: 0');
      const rightCol = createDomEl(
        doc,
        'div',
        { className: 'cs-viz-col' },
        createDomEl(doc, 'div', { className: 'cs-viz-label' }, 'C-Stick'),
        rightRef.svg,
        vizRightCoords,
      );

      row.append(leftCol, rightCol);
      vizNoGamepad = createDomEl(doc, 'div', { className: 'cs-no-gamepad hidden' }, 'No gamepad detected');
      vizNoGamepad.hidden = true;
      wrap.append(row, vizNoGamepad);
      parent.appendChild(wrap);
    },
    update(slot: number): void {
      if (!vizLeft && !vizRight) return;
      const settings = gamepads.getCurrentSettings();
      vizLeft?.dzRing.setAttribute('r', String(deadzoneRingRadius(56, settings.deadzones.lx)));
      vizLeft?.rangeRing.setAttribute('r', String(rangeRingRadius(settings.range)));
      vizRight?.dzRing.setAttribute('r', String(deadzoneRingRadius(36, settings.deadzones.cx)));

      const raw = readRawAxes(slot);
      if (!raw) {
        if (vizNoGamepad) {
          vizNoGamepad.hidden = false;
          vizNoGamepad.classList.remove('hidden');
        }
        return;
      }
      if (vizNoGamepad) {
        vizNoGamepad.hidden = true;
        vizNoGamepad.classList.add('hidden');
      }

      const lx = 60 + raw.lx * 52;
      const ly = 60 + raw.ly * 52;
      trailHistory.push({ x: lx, y: ly });
      if (trailHistory.length > 3) trailHistory.shift();
      vizLeft?.trail1?.setAttribute('cx', String(trailHistory[1]?.x ?? 60));
      vizLeft?.trail1?.setAttribute('cy', String(trailHistory[1]?.y ?? 60));
      vizLeft?.trail2?.setAttribute('cx', String(trailHistory[0]?.x ?? 60));
      vizLeft?.trail2?.setAttribute('cy', String(trailHistory[0]?.y ?? 60));
      vizLeft?.dot.setAttribute('cx', String(lx));
      vizLeft?.dot.setAttribute('cy', String(ly));
      if (vizLeftCoords) vizLeftCoords.textContent = `X:${percentText(raw.lx)}  Y:${percentText(raw.ly)}`;

      const cx = 40 + raw.cx * 33;
      const cy = 40 + raw.cy * 33;
      vizRight?.dot.setAttribute('cx', String(cx));
      vizRight?.dot.setAttribute('cy', String(cy));
      if (vizRightCoords) vizRightCoords.textContent = `X:${percentText(raw.cx)}  Y:${percentText(raw.cy)}`;
    },
    reset(): void {
      vizLeft = null;
      vizRight = null;
      vizLeftCoords = null;
      vizRightCoords = null;
      vizNoGamepad = null;
      trailHistory = [
        { x: 60, y: 60 },
        { x: 60, y: 60 },
      ];
    },
  };
}

export function buildAnalogTuningSection(
  doc: Document,
  parent: HTMLElement,
  gamepads: PanelGamepads,
  getScope: () => 'game' | 'global',
): void {
  parent.appendChild(createDomEl(doc, 'div', { className: 'cs-section-label' }, 'Analog Tuning'));
  const settings = gamepads.getCurrentSettings();
  const initialRange = clampNum(Math.round(settings.range), 10, 100, 66);
  const initialSens = clampNum(settings.sensitivity, 0.5, 2.0, 1.0);
  const rangeVal = createDomEl(
    doc,
    'span',
    { className: 'cs-slider-val cs-slider-val-range' },
    rangeText(initialRange),
  );
  const rangeInput = createDomEl(doc, 'input', {
    type: 'range',
    min: '10',
    max: '100',
    value: String(initialRange),
    step: '1',
    onInput: () => {
      const v = rangeFromSlider(rangeInput.value);
      rangeVal.textContent = rangeText(v);
      gamepads.setSetting(RANGE_KEY, v, getScope());
    },
  });
  parent.appendChild(
    createDomEl(
      doc,
      'div',
      { className: 'cs-slider-row' },
      createDomEl(
        doc,
        'div',
        { className: 'cs-slider-header' },
        createDomEl(doc, 'span', { className: 'cs-slider-name' }, 'Range'),
        rangeVal,
      ),
      rangeInput,
      createDomEl(doc, 'div', { className: 'cs-slider-hint' }, 'Max output magnitude (66% = ±83 N64 units)'),
    ),
  );

  const sensVal = createDomEl(
    doc,
    'span',
    { className: 'cs-slider-val cs-slider-val-sens' },
    sensitivityText(initialSens),
  );
  const sensInput = createDomEl(doc, 'input', {
    type: 'range',
    min: '50',
    max: '200',
    value: sliderHundredths(initialSens),
    step: '5',
    onInput: () => {
      const v = clampNum(hundredthsFromSlider(sensInput.value), 0.5, 2.0, 1.0);
      sensVal.textContent = sensitivityText(v);
      gamepads.setSetting(SENSITIVITY_KEY, v, getScope());
    },
  });
  parent.appendChild(
    createDomEl(
      doc,
      'div',
      { className: 'cs-slider-row' },
      createDomEl(
        doc,
        'div',
        { className: 'cs-slider-header' },
        createDomEl(doc, 'span', { className: 'cs-slider-name' }, 'Sensitivity'),
        sensVal,
      ),
      sensInput,
      createDomEl(
        doc,
        'div',
        { className: 'cs-slider-ticks' },
        createDomEl(doc, 'span', { className: 'cs-slider-hint' }, 'Gentle'),
        createDomEl(doc, 'span', { className: 'cs-slider-hint' }, 'Linear'),
        createDomEl(doc, 'span', { className: 'cs-slider-hint' }, 'Aggressive'),
      ),
    ),
  );
}

function buildDzSlider(
  doc: Document,
  gamepads: PanelGamepads,
  getScope: () => 'game' | 'global',
  label: string,
  key: DeadzoneKey,
  value: number,
): HTMLElement {
  const initialDz = clampNum(value, 0, 0.5, 0.15);
  const val = createDomEl(doc, 'span', { className: 'cs-dz-val' }, deadzoneText(initialDz));
  const input = createDomEl(doc, 'input', {
    type: 'range',
    min: '0',
    max: '50',
    value: sliderHundredths(initialDz),
    step: '1',
    className: 'cs-dz-slider',
    onInput: () => {
      const v = clampNum(hundredthsFromSlider(input.value), 0, 0.5, 0.15);
      val.textContent = deadzoneText(v);
      gamepads.setSetting(key, v, getScope());
    },
  });
  return createDomEl(
    doc,
    'div',
    { className: 'cs-dz-row' },
    createDomEl(doc, 'span', { className: 'cs-dz-axis' }, label),
    input,
    val,
  );
}

export function buildDeadzonesSection(
  doc: Document,
  parent: HTMLElement,
  gamepads: PanelGamepads,
  getScope: () => 'game' | 'global',
): void {
  parent.appendChild(createDomEl(doc, 'div', { className: 'cs-section-label' }, 'Deadzone'));
  const settings = gamepads.getCurrentSettings();
  parent.append(
    createDomEl(
      doc,
      'div',
      { className: 'cs-dz-card' },
      createDomEl(doc, 'div', { className: 'cs-dz-title' }, 'Left Stick'),
      buildDzSlider(doc, gamepads, getScope, 'X', 'kn-deadzone-lx', settings.deadzones.lx),
      buildDzSlider(doc, gamepads, getScope, 'Y', 'kn-deadzone-ly', settings.deadzones.ly),
    ),
    createDomEl(
      doc,
      'div',
      { className: 'cs-dz-card' },
      createDomEl(doc, 'div', { className: 'cs-dz-title' }, 'C-Stick'),
      buildDzSlider(doc, gamepads, getScope, 'X', 'kn-deadzone-cx', settings.deadzones.cx),
      buildDzSlider(doc, gamepads, getScope, 'Y', 'kn-deadzone-cy', settings.deadzones.cy),
    ),
  );
}

import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { bootIsolatedPage } from '../site/coi-guard.ts';
import { mountDemoBenchUi } from './bench-ui.ts';
import { DemoLabApp, type DemoLabOptions, type DemoLabSnapshot } from './index.ts';
import { SMASH64_SCENES, type AutopilotPhase } from './menu-autopilot.ts';

export { DemoLabApp, type DemoLabOptions, type DemoLabSnapshot } from './index.ts';

const DEMO_AUTOPILOT_SCENE_SEQUENCE: readonly number[] = [
  SMASH64_SCENES.title,
  SMASH64_SCENES.modeSelect,
  SMASH64_SCENES.css,
  SMASH64_SCENES.stageSelect,
  SMASH64_SCENES.vsMatch,
];

export interface DemoLabRuntimeState {
  readonly snapshot: DemoLabSnapshot;
  readonly seekMinFrame: number;
  readonly seekMaxFrame: number;
  readonly selectedSeekFrame: number;
  readonly autopilotActive: boolean;
  readonly autopilotPhase: AutopilotPhase;
  readonly autopilotTicks: number;
  readonly lastAction: string;
}

/**
 * Pure-ESM Demo Lab runtime controller wiring step, 12-slot ring seek slider,
 * raw RAM hex inspector, and menu autopilot cleanly to `DemoLabApp` (zero `window.*`).
 */
export class DemoLabRuntime {
  readonly app: DemoLabApp;
  private autopilotActive = false;
  private autopilotTicks = 0;
  private selectedSeekFrame = 0;
  private lastAction = 'Initialized demo lab.';

  constructor(opts: DemoLabOptions = {}) {
    this.app = new DemoLabApp(opts);
  }

  stepManual(): DemoLabRuntimeState {
    const snap = this.app.step(
      { buttons: 0x8000, lx: 40, ly: 0, cx: 0, cy: 0 },
      { buttons: 0x4000, lx: -40, ly: 0, cx: 0, cy: 0 },
    );
    this.selectedSeekFrame = snap.frameP0;
    this.lastAction = `Stepped to frame ${snap.frameP0}.`;
    return this.getState();
  }

  seekToFrame(frame: number): boolean {
    const ok = this.app.seekP0(frame);
    if (ok) {
      this.selectedSeekFrame = frame;
      this.lastAction = `Seeked P0 to retained ring frame ${frame}.`;
    } else {
      this.lastAction = `Frame ${frame} is not in the 12-slot ring.`;
    }
    return ok;
  }

  toggleAutopilot(nowMs: number = Date.now()): DemoLabRuntimeState {
    const snap = this.app.getSnapshot();
    if (this.autopilotActive) {
      this.app.autopilot.stop();
      this.autopilotActive = false;
      this.lastAction = 'Autopilot stopped.';
      return this.getState();
    }

    this.autopilotTicks = 0;
    this.app.autopilot.start(snap.frameP0, nowMs);
    this.autopilotActive = true;
    this.lastAction = 'Autopilot started.';
    return this.stepAutopilot(nowMs);
  }

  stepAutopilot(nowMs: number = Date.now()): DemoLabRuntimeState {
    const snapBefore = this.app.getSnapshot();
    if (!this.autopilotActive) {
      this.app.autopilot.start(snapBefore.frameP0, nowMs);
      this.autopilotActive = true;
      this.autopilotTicks = 0;
    }

    const sceneIdx = Math.min(DEMO_AUTOPILOT_SCENE_SEQUENCE.length - 1, Math.floor(this.autopilotTicks / 4));
    const scene = DEMO_AUTOPILOT_SCENE_SEQUENCE[sceneIdx] ?? SMASH64_SCENES.vsMatch;
    const out = this.app.autopilot.step(snapBefore.frameP0, scene, nowMs);
    const peerInput: N64Input = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
    const snapAfter = this.app.step(out.input, peerInput);

    this.autopilotTicks += 1;
    this.selectedSeekFrame = snapAfter.frameP0;
    if (out.phase === 'in_match' || out.phase === 'timed_out') {
      this.autopilotActive = false;
    }
    this.lastAction = `Autopilot phase=${out.phase} frame=${snapAfter.frameP0}.`;
    return this.getState();
  }

  getState(): DemoLabRuntimeState {
    const snapshot = this.app.getSnapshot();
    const first = snapshot.ringEntries[0];
    const last = snapshot.ringEntries[snapshot.ringEntries.length - 1];
    return {
      snapshot,
      seekMinFrame: first ? first.frame : 0,
      seekMaxFrame: last ? last.frame : snapshot.frameP0,
      selectedSeekFrame: this.selectedSeekFrame,
      autopilotActive: this.autopilotActive,
      autopilotPhase: this.app.autopilot.getPhase(),
      autopilotTicks: this.autopilotTicks,
      lastAction: this.lastAction,
    };
  }

  dispose(): void {
    this.app.dispose();
  }
}

function ensureElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  parent: HTMLElement,
  id: string,
  tag: K,
): HTMLElementTagNameMap[K] {
  const existing = doc.getElementById(id);
  if (existing && existing.tagName.toLowerCase() === tag) {
    // SAFETY: tagName match guarantees the DOM node is the requested HTML element subtype.
    return existing as HTMLElementTagNameMap[K];
  }
  const el = doc.createElement(tag);
  el.id = id;
  parent.appendChild(el);
  return el;
}

/**
 * Mounts interactive seek-to-frame slider, raw RAM hex inspector, and menu-autopilot
 * button onto `web/demo/lab.html` without inline scripts or inline styles (strict CSP).
 */
export function mountDemoLabRuntime(doc: Document = globalThis.document): DemoLabRuntime | null {
  const main = doc.querySelector<HTMLElement>('main');
  const output = doc.querySelector<HTMLElement>('#demo-lab-output');
  const existingStepBtn = doc.querySelector<HTMLButtonElement>('#demo-step-btn');
  if (!main || !output || !existingStepBtn) return null;

  // Replace step button to detach any legacy listener attached by web/demo/index.ts.
  const stepBtn = doc.createElement('button');
  stepBtn.id = 'demo-step-btn';
  stepBtn.type = 'button';
  stepBtn.textContent = existingStepBtn.textContent ?? 'Step Frame';
  existingStepBtn.replaceWith(stepBtn);

  const controls = ensureElement(doc, main, 'demo-lab-controls', 'section');
  const seekLabel = ensureElement(doc, controls, 'demo-seek-label', 'label');
  seekLabel.htmlFor = 'demo-seek-slider';
  seekLabel.textContent = 'Ring Seek Frame: 0';

  const seekSlider = ensureElement(doc, controls, 'demo-seek-slider', 'input');
  seekSlider.type = 'range';
  seekSlider.min = '0';
  seekSlider.max = '0';
  seekSlider.value = '0';

  const autopilotBtn = ensureElement(doc, controls, 'demo-autopilot-btn', 'button');
  autopilotBtn.type = 'button';
  autopilotBtn.textContent = 'Run Menu Autopilot';

  const autopilotStatus = ensureElement(doc, controls, 'demo-autopilot-status', 'p');
  const ramHexHeading = ensureElement(doc, controls, 'demo-ram-heading', 'h2');
  ramHexHeading.textContent = 'Raw RAM Hex Inspector';
  const ramHexEl = ensureElement(doc, controls, 'demo-ram-hex', 'pre');

  const runtime = new DemoLabRuntime();

  const render = (state: DemoLabRuntimeState): void => {
    seekSlider.min = String(state.seekMinFrame);
    seekSlider.max = String(state.seekMaxFrame);
    seekSlider.value = String(state.selectedSeekFrame);
    seekSlider.disabled = state.snapshot.ringEntries.length === 0;
    seekLabel.textContent = `Ring Seek Frame: ${state.selectedSeekFrame} (${state.seekMinFrame}..${state.seekMaxFrame})`;
    autopilotBtn.textContent = state.autopilotActive ? 'Step Menu Autopilot' : 'Run Menu Autopilot';
    autopilotStatus.textContent = `Autopilot: ${state.autopilotPhase} · ${state.lastAction}`;
    ramHexEl.textContent = state.snapshot.ramPreviewHex;
    output.textContent = JSON.stringify(state.snapshot, null, 2);
  };

  render(runtime.getState());

  stepBtn.addEventListener('click', () => {
    render(runtime.stepManual());
  });

  seekSlider.addEventListener('input', () => {
    const targetFrame = Number.parseInt(seekSlider.value, 10);
    if (Number.isFinite(targetFrame)) {
      runtime.seekToFrame(targetFrame);
      render(runtime.getState());
    }
  });

  autopilotBtn.addEventListener('click', () => {
    render(runtime.stepAutopilot());
  });

  mountDemoBenchUi({ doc });

  return runtime;
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    void bootIsolatedPage(() => {
      void mountDemoLabRuntime(document);
    });
  });
}

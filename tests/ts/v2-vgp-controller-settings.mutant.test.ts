import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import * as T4 from '../../web/ui/controller-settings/logic.ts';
import * as T5 from '../../web/ui/controller-settings/panel.ts';
import { VgpModel } from '../../web/ui/virtual-gamepad/vgp-model.ts';
import * as T3 from '../../web/ui/virtual-gamepad/vgp-stick.ts';
import * as T1 from '../../web/ui/virtual-gamepad/vgp-touch.ts';
import * as T2 from '../../web/ui/virtual-gamepad/vgp-view.ts';

const tmp = mkdtempSync(join(tmpdir(), 'kn-vgp-ctrl-'));
let [seq, noop, yes, empty] = [0, () => {}, () => true, () => []];
const cl = { add: noop, remove: noop, toggle: () => false, contains: () => false };
const c0 = { canEmit: yes, onContactStart: noop, onContactMove: noop, hasActiveContact: yes };
const bo = { bundle: true, format: 'esm' as const, platform: 'node' as const, logLevel: 'silent' as const };
test.after(() => rmSync(tmp, { recursive: true, force: true }));
function mkDoc() {
  const nodes: Array<{ className: string; disabled: boolean }> = [];
  const p = {
    className: '',
    disabled: false,
    classList: cl,
    append: noop,
    remove: noop,
    removeAttribute: noop,
    appendChild: <C>(c: C) => c,
  };
  const mk = () => {
    const a = new Map<string, string>();
    const e = Object.assign(new EventTarget(), p, { setAttribute: (k: string, v: string) => void a.set(k, v) });
    const o: object = Object.assign(e, { getAttribute: (k: string) => a.get(k) ?? null });
    nodes.push(e);
    // SAFETY: o implements the HTMLElement members accessed by vgp-view and panel.
    return o as HTMLElement;
  };
  const t = { createElement: mk, createElementNS: mk, body: mk(), createTextNode: (s: string) => ({ textContent: s }) };
  const d: object = Object.assign(new EventTarget(), p, t);
  // SAFETY: d implements the Document & EventTarget members accessed by vgp-view, vgp-touch, and panel.
  return { doc: d as Document & EventTarget, nodes };
}
async function mut<T>(_r: T, rel: string, a: string, b: string): Promise<T> {
  const [abs, outfile] = [fileURLToPath(new URL(`../../web/ui/${rel}`, import.meta.url)), join(tmp, `${++seq}.mjs`)];
  const src = readFileSync(abs, 'utf8');
  const contents = src.replaceAll(a, b);
  assert.notEqual(contents, src, `no-op: ${rel}`);
  await build({ ...bo, stdin: { contents, resolveDir: dirname(abs), loader: 'ts' }, outfile });
  return import(pathToFileURL(outfile).href);
}
test('K4 VGP & controller settings mutants fail RED (#729, #731, stick deadzone, settings panel)', async () => {
  const prev = [globalThis.addEventListener, globalThis.removeEventListener] as const;
  globalThis.addEventListener = globalThis.removeEventListener = noop;
  try {
    const run729 = (m: typeof T1) => {
      const [{ doc }, pt, ends] = [mkDoc(), { pointerId: 1, pointerType: 'mouse', clientX: 5, clientY: 5 }, [0]];
      const root = doc.createElement('div');
      const off = m.bindVgpContactListeners(root, { ...c0, onContactEnd: () => ++ends[0]! > 0 }, doc);
      root.dispatchEvent(Object.assign(new Event('pointerdown'), pt));
      doc.dispatchEvent(Object.assign(new Event('pointerup'), pt));
      return (off(), ends[0]! > 0);
    };
    assert.ok(run729(T1) && !run729(await mut(T1, 'virtual-gamepad/vgp-touch.ts', 'doc ?? root', 'root')));
    const [model, sink] = [new VgpModel({ hasCoarsePointer: true }), T2.createCallbackInputSink(noop)];
    const run731 = (m: typeof T2) => {
      const v = m.mountVgpView({ doc: mkDoc().doc, model, sink });
      const l = v.getGroupElements('l')[0];
      return (v.dispose(), Boolean(l?.className.includes('vgp-l') && l.getAttribute('data-vgp-group') === 'l'));
    };
    assert.ok(run731(T2) && !run731(await mut(T2, 'virtual-gamepad/vgp-view.ts', "def, 'l'", 'def')));
    const z86 = { left: 10, top: 400, right: 96, bottom: 486, width: 86, height: 86 };
    const m3 = await mut(T3, 'virtual-gamepad/vgp-stick.ts', 'minDim * STICK_TRAVEL_RATIO', 'STICK_RADIUS');
    const m4 = await mut(
      T3,
      'virtual-gamepad/vgp-stick.ts',
      'const ny = dy / clampedDist;',
      'const ny = Math.abs(dy) < Math.abs(dx) * 0.4 ? 0 : dy / clampedDist;',
    );
    const o = { x: 200, y: 300 };
    assert.ok(T3.stickTravelRadius(z86) < T3.STICK_RADIUS && m3.stickTravelRadius(z86) === T3.STICK_RADIUS);
    assert.ok(T3.stickReading(o, 250, 315).ly !== 0 && m4.stickReading(o, 250, 315).ly === 0);
    const [b, h] = [[{ pressed: true }], new Set([0])];
    const m5 = await mut(T4, 'controller-settings/logic.ts', 'baselineButtons?.has(i)', 'false');
    assert.ok(T4.capturedInput(0, b, [0], [0], h) === null && m5.capturedInput(0, b, [0], [0], h) !== null);
    const cfg = { range: 66, sensitivity: 1, deadzones: { lx: 0.12, ly: 0.12, cx: 0.12, cy: 0.12 } };
    const g = (k: PropertyKey) => (k === 'getCurrentSettings' ? () => cfg : k === 'getActiveProfile' ? noop : empty);
    // SAFETY: Proxy supplies the PanelGamepads methods invoked by mountControllerSettingsPanel.
    const gm = new Proxy({}, { get: (_, k) => g(k) }) as Parameters<
      typeof T5.mountControllerSettingsPanel
    >[0]['gamepadManager'];
    const runDis = (m: typeof T5) => {
      const { doc, nodes } = mkDoc();
      const p = m.mountControllerSettingsPanel({ document: doc, gamepadManager: gm });
      return (p.open(), p.dispose(), nodes.some((e) => e.className.includes('cs-map-bind') && e.disabled));
    };
    assert.ok(runDis(T5) && !runDis(await mut(T5, 'controller-settings/panel.ts', 'profile === null', 'false')));
  } finally {
    [globalThis.addEventListener, globalThis.removeEventListener] = prev;
  }
});

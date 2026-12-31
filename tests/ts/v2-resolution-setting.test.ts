import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import {
  canvasSizeForResFactor,
  clampResFactor,
  DEFAULT_DESKTOP_RES_FACTOR,
  DESKTOP_RES_OPTIONS,
  DESKTOP_RES_STORAGE_KEY,
  effectiveResFactor,
  isDesktopResolutionSupported,
  loadDesktopResFactor,
  mountDesktopResolutionControl,
  saveDesktopResFactor,
} from '../../web/play/resolution-setting.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

interface FakeNode {
  tagName: string;
  id: string;
  className: string;
  htmlFor: string;
  textContent: string;
  value: string;
  selected: boolean;
  attrs: Map<string, string>;
  children: FakeNode[];
  parentNode: FakeNode | null;
  nextSibling: FakeNode | null;
  listeners: Map<string, Set<() => void>>;
  setAttribute(name: string, value: string): void;
  appendChild(child: FakeNode): FakeNode;
  after(next: FakeNode): void;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
  remove(): void;
}

function makeFakeElement(tag: string): FakeNode {
  const node: FakeNode = {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    htmlFor: '',
    textContent: '',
    value: '',
    selected: false,
    attrs: new Map<string, string>(),
    children: [],
    parentNode: null,
    nextSibling: null,
    listeners: new Map<string, Set<() => void>>(),
    setAttribute(name, value) {
      this.attrs.set(name, value);
    },
    appendChild(child) {
      child.parentNode = this;
      const prev = this.children[this.children.length - 1];
      if (prev) prev.nextSibling = child;
      child.nextSibling = null;
      this.children.push(child);
      return child;
    },
    after(next) {
      if (!this.parentNode) return;
      next.parentNode = this.parentNode;
      const idx = this.parentNode.children.indexOf(this);
      this.parentNode.children.splice(idx >= 0 ? idx + 1 : this.parentNode.children.length, 0, next);
    },
    addEventListener(type, fn) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set<() => void>();
        this.listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      for (let i = 0; i < this.parentNode.children.length; i += 1) {
        const cur = this.parentNode.children[i];
        if (cur) cur.nextSibling = this.parentNode.children[i + 1] ?? null;
      }
      this.parentNode = null;
    },
  };
  return node;
}

function makeFakeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string): string | null => map.get(k) ?? null,
    setItem: (k: string, v: string): void => void map.set(k, v),
  };
}

describe('desktop render resolution setting & Core C env contract', () => {
  it('clamps factors, computes 4:3 backing sizes, and defaults safely to 1x', () => {
    assert.equal(DEFAULT_DESKTOP_RES_FACTOR, 1);
    assert.equal(DESKTOP_RES_OPTIONS.length, 4);
    assert.equal(clampResFactor(undefined), 1);
    assert.equal(clampResFactor('bad'), 1);
    assert.equal(clampResFactor(0), 1);
    assert.equal(clampResFactor(2), 2);
    assert.equal(clampResFactor('3'), 3);
    assert.equal(clampResFactor(99), 4);
    assert.deepEqual(canvasSizeForResFactor(1), { width: 640, height: 480 });
    assert.deepEqual(canvasSizeForResFactor(2), { width: 640, height: 480 });
    assert.deepEqual(canvasSizeForResFactor(3), { width: 960, height: 720 });
    assert.deepEqual(canvasSizeForResFactor(4), { width: 1280, height: 960 });
  });

  it('locks mobile devices and streaming hosts to 1x while allowing 1x..4x on desktop', () => {
    assert.equal(isDesktopResolutionSupported({ userAgent: 'Mozilla/5.0 (Macintosh)', maxTouchPoints: 0 }, null), true);
    assert.equal(isDesktopResolutionSupported({ userAgent: 'iPhone OS 18_0', maxTouchPoints: 5 }, null), false);
    assert.equal(
      isDesktopResolutionSupported({ userAgent: 'Mozilla/5.0 (X11; Linux)', maxTouchPoints: 5 }, (q) => ({
        matches: q.includes('pointer: coarse'),
      })),
      false,
    );
    assert.equal(effectiveResFactor({ requested: 4, desktopSupported: true, streamingHost: false }), 4);
    assert.equal(effectiveResFactor({ requested: 4, desktopSupported: false, streamingHost: false }), 1);
    assert.equal(effectiveResFactor({ requested: 4, desktopSupported: true, streamingHost: true }), 1);
  });

  it('mounts cleanly on desktop, persists choice across sessions, and skips mounting on mobile', () => {
    const parent = makeFakeElement('div');
    const anchor = makeFakeElement('div');
    anchor.id = PLAY_IDS.inputPredictorSetting;
    const sibling = makeFakeElement('div');
    parent.appendChild(anchor);
    parent.appendChild(sibling);
    const doc = {
      createElement: (tag: string) => makeFakeElement(tag),
      getElementById: (id: string) => (id === anchor.id ? anchor : null),
    };

    const storage = makeFakeStorage();
    saveDesktopResFactor(storage, 3);
    assert.equal(loadDesktopResFactor(storage), 3);
    assert.equal(storage.map.get(DESKTOP_RES_STORAGE_KEY), '3');

    const mobileCtrl = mountDesktopResolutionControl({
      doc,
      storage,
      anchor,
      desktopSupported: false,
    });
    assert.equal(mobileCtrl.supported, false);
    assert.equal(mobileCtrl.getFactor(), 1);
    assert.equal(parent.children.length, 2);

    let notified = 0;
    const desktopCtrl = mountDesktopResolutionControl({
      doc,
      storage,
      anchor,
      desktopSupported: true,
      onChange: (f) => {
        notified = f;
      },
    });
    assert.equal(desktopCtrl.supported, true);
    assert.equal(desktopCtrl.getFactor(), 3);
    assert.equal(parent.children.length, 3);
    const card = parent.children[1]!;
    assert.equal(card.className, 'card-section kn-res-setting');
    const select = card.children[0]!.children[1]!;
    select.value = '4';
    for (const fn of select.listeners.get('change') ?? []) fn();
    assert.equal(desktopCtrl.getFactor(), 4);
    assert.equal(notified, 4);
    assert.equal(loadDesktopResFactor(storage), 4);

    desktopCtrl.dispose();
    assert.equal(parent.children.length, 2);
  });

  it('falls back to globalThis.localStorage when opts.storage is omitted and handles throwing storage', () => {
    const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const store = makeFakeStorage();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: store });
    try {
      const parent = makeFakeElement('div');
      const anchor = makeFakeElement('div');
      parent.appendChild(anchor);
      const doc = {
        createElement: (tag: string) => makeFakeElement(tag),
        getElementById: () => anchor,
      };
      const first = mountDesktopResolutionControl({ doc, anchor, desktopSupported: true });
      const select = parent.children[1]!.children[0]!.children[1]!;
      select.value = '3';
      for (const fn of select.listeners.get('change') ?? []) fn();
      assert.equal(first.getFactor(), 3);
      first.dispose();

      // Remount with storage omitted must reload saved '3' across sessions/reloads.
      const reloaded = mountDesktopResolutionControl({ doc, anchor, desktopSupported: true });
      assert.equal(reloaded.getFactor(), 3);
      reloaded.dispose();

      // SecurityError on localStorage access degrades cleanly to 1x.
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get() {
          throw new Error('SecurityError');
        },
      });
      assert.equal(loadDesktopResFactor(), 1);
      saveDesktopResFactor(undefined, 4);
    } finally {
      if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('cross-res determinism runner fails closed (exit 1) when KN_ROM is missing (K4)', () => {
    const res = spawnSync(process.execPath, [resolve(REPO_ROOT, 'tests/browser/v2-cross-res-determinism.mjs')], {
      env: { ...process.env, KN_ROM: '', KN_ROM_URL: '' },
      encoding: 'utf8',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /K4 FAIL-CLOSED:/);
  });

  it('compiles Core C kn_host_env.h + kn_host.c and verifies 1x..4x pins without enabling RDRAM copy', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'kn-res-c-'));
    try {
      const driverPath = join(tmp, 'test_res.c');
      const exePath = join(tmp, 'test_res');
      writeFileSync(
        driverPath,
        `#include <assert.h>
#include <stdbool.h>
#include <string.h>
#include "kn_host_env.h"

extern void kn_host_set_res_factor(int factor);
extern int kn_host_bootstrap_init(void);
extern void kn_host_deinit(void);

int main(void) {
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-NativeResFactor", false, false, 0), "1") == 0);
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-43screensize", false, false, 1), "640x480") == 0);
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-NativeResFactor", false, false, 2), "2") == 0);
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-43screensize", false, false, 2), "640x480") == 0);
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-NativeResFactor", false, false, 3), "3") == 0);
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-43screensize", false, false, 3), "960x720") == 0);
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-NativeResFactor", false, false, 9), "4") == 0);
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-43screensize", false, false, 9), "1280x960") == 0);
  /* Netplay must keep RDRAM color/depth copy Off regardless of render scale. */
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-EnableCopyColorToRDRAM", false, false, 4), "Off") == 0);
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-EnableCopyDepthToRDRAM", false, false, 4), "Off") == 0);
  assert(strcmp(kn_host_env_lookup_var("mupen64plus-EnableCopyAuxToRDRAM", false, false, 4), "False") == 0);

  kn_host_set_res_factor(4);
  kn_host_set_res_factor(1);
  kn_host_deinit();
  return 0;
}
`,
      );
      execFileSync(
        'cc',
        [
          '-std=c11',
          '-Wall',
          '-Wextra',
          '-Werror',
          `-I${resolve(REPO_ROOT, 'core')}`,
          resolve(REPO_ROOT, 'core/kn_host.c'),
          driverPath,
          '-o',
          exePath,
        ],
        { stdio: 'pipe' },
      );
      execFileSync(exePath, { stdio: 'pipe' });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

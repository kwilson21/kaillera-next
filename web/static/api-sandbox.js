/**
 * api-sandbox.js — Centralized native browser API reference management.
 *
 * Must be loaded BEFORE all other scripts. Saves native references to
 * browser APIs that lockstep mode overrides, and provides explicit
 * override/restore lifecycle.
 *
 * Usage:
 *   APISandbox.nativeRAF(cb)          — real requestAnimationFrame
 *   APISandbox.nativePerfNow()        — real performance.now()
 *   APISandbox.nativeGetGamepads()    — real navigator.getGamepads()
 *   APISandbox.overrideRAF(fn)        — replace rAF (returns restore fn)
 *   APISandbox.overridePerfNow(fn)    — replace performance.now
 *   APISandbox.overrideGetGamepads(fn) — replace navigator.getGamepads
 *   APISandbox.restoreAll()           — restore all overrides at once
 */
(function () {
  'use strict';

  // Save native references at load time — before anything can override them.
  const _nativeRAF = window.requestAnimationFrame.bind(window);
  const _nativeCancelRAF = window.cancelAnimationFrame.bind(window);
  const _nativePerfNow = performance.now.bind(performance);
  // Use the prototype method directly — survives navigator.getGamepads being overridden.
  const _protoGetGamepads = Navigator.prototype.getGamepads;
  const _nativeGetGamepads = _protoGetGamepads ? () => _protoGetGamepads.call(navigator) : () => [];

  // Track which APIs are currently overridden
  let _rafOverridden = false;
  let _perfNowOverridden = false;
  let _getGamepadsOverridden = false;

  window.APISandbox = {
    // ── Native references (always return real browser behavior) ──
    nativeRAF: (cb) => _nativeRAF(cb),
    nativeCancelRAF: (id) => _nativeCancelRAF(id),
    nativePerfNow: () => _nativePerfNow(),
    nativeGetGamepads: () => _nativeGetGamepads(),

    // ── Individual overrides (applied at different times by lockstep) ──
    overrideRAF: (fn) => {
      window.requestAnimationFrame = fn;
      _rafOverridden = true;
    },

    overridePerfNow: (fn) => {
      performance.now = fn;
      _perfNowOverridden = true;
    },

    overrideGetGamepads: (fn) => {
      navigator.getGamepads = fn;
      _getGamepadsOverridden = true;
    },

    // ── Restore all overrides at once ──
    restoreAll: () => {
      if (_rafOverridden) {
        window.requestAnimationFrame = _nativeRAF;
        _rafOverridden = false;
      }
      if (_perfNowOverridden) {
        performance.now = _nativePerfNow;
        _perfNowOverridden = false;
      }
      if (_getGamepadsOverridden) {
        navigator.getGamepads = _nativeGetGamepads;
        _getGamepadsOverridden = false;
      }
    },

    isOverridden: (api) => {
      if (api === 'raf') return _rafOverridden;
      if (api === 'perfNow') return _perfNowOverridden;
      if (api === 'getGamepads') return _getGamepadsOverridden;
      return false;
    },
  };

  // ── Suppress WebGL "no texture bound" warnings from mupen64plus core ──
  // The WASM core calls glTexParameteri before binding a texture, which is
  // harmless but spams the console. Track bound textures per (unit, target)
  // via bindTexture/activeTexture/deleteTexture instead of calling synchronous
  // ctx.getParameter() (which stalls the GPU pipeline and broke WebGL2 targets).
  const _origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    const ctx = _origGetContext.call(this, type, attrs);
    if (ctx && (type === 'webgl' || type === 'webgl2') && !ctx._kn_patched) {
      const origTexParam = ctx.texParameteri.bind(ctx);
      const origBindTex = ctx.bindTexture.bind(ctx);
      const origActiveTex = ctx.activeTexture.bind(ctx);
      const origDeleteTex = ctx.deleteTexture.bind(ctx);
      let activeUnit = ctx.TEXTURE0;
      const bound = new Map();
      ctx.activeTexture = function (unit) {
        activeUnit = unit;
        origActiveTex(unit);
      };
      ctx.bindTexture = function (target, texture) {
        let unitMap = bound.get(activeUnit);
        if (!unitMap) {
          unitMap = new Map();
          bound.set(activeUnit, unitMap);
        }
        unitMap.set(target, texture || null);
        origBindTex(target, texture);
      };
      ctx.deleteTexture = function (texture) {
        if (texture) {
          for (const unitMap of bound.values()) {
            for (const [target, tex] of unitMap) {
              if (tex === texture) unitMap.set(target, null);
            }
          }
        }
        origDeleteTex(texture);
      };
      ctx.texParameteri = function (target, pname, param) {
        if (!bound.get(activeUnit)?.get(target)) return; // no texture bound — skip
        origTexParam(target, pname, param);
      };
      ctx._kn_patched = true;
    }
    return ctx;
  };

  // ── Guard navigator.wakeLock.request against unhandled rejections ──
  // RetroArch's PlatformEmscriptenDoSetWakeLock calls navigator.wakeLock.request('screen')
  // without a .catch() handler, which fires an unhandledrejection error when wake-lock
  // permission is denied (e.g. headless browsers, background tabs, low-power mode).
  if (typeof navigator !== 'undefined' && navigator.wakeLock && typeof navigator.wakeLock.request === 'function') {
    const _origWakeLockRequest = navigator.wakeLock.request.bind(navigator.wakeLock);
    const _noopSentinel = {
      released: true,
      type: 'screen',
      release: () => Promise.resolve(),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    try {
      navigator.wakeLock.request = function (...args) {
        try {
          return Promise.resolve(_origWakeLockRequest(...args)).catch(() => _noopSentinel);
        } catch (_) {
          return Promise.resolve(_noopSentinel);
        }
      };
    } catch (_) {
      // Non-writable wakeLock.request — leave untouched.
    }
  }
})();

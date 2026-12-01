// Every run, both pages: what a resync leaves out of kn_sync_read. Each
// kn_sync_read records the page's hidden state as it is read (the 18 packed
// words, kn_get_hidden_state_fingerprint, and a hash of the RSP HLE state),
// by the core's frame; each kn_set_frame that follows a kn_sync_write (the
// end of a resync's apply step, applySyncState) records the same, by the
// frame set, before any frame runs. The run compares the guest's with the
// host's read for that frame (resyncExtras in summary.json).
export const resyncExtrasProbeInitScript = (wrapNativeExport) => {
  window.__knWrapNativeExport = wrapNativeExport;
  const P = { reads: [], applies: [], socketSends: [], wrapped: false, modules: 0 };
  const seen = new WeakSet();
  window.__knResyncExtras = P;
  const hashHle = (bytes) => {
    let h = 2166136261;
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
    return h.toString(16);
  };
  const recordSocketSend = ({ frame, requestId, targetSid, hiddenWords, hle }) => {
    const sent = {
      frame,
      answerFor: requestId ?? 0,
      targetSid,
      words: Array.isArray(hiddenWords) ? hiddenWords.slice() : null,
      hle: null,
      hleBytes: 0,
    };
    if (typeof hle === 'string' && hle.length) {
      try {
        const bytes = Uint8Array.from(atob(hle), (char) => char.charCodeAt(0));
        sent.hle = hashHle(bytes);
        sent.hleBytes = bytes.length;
      } catch (_) {
        // An invalid wire value stays incomplete for evidence verification.
      }
    }
    P.socketSends.push(sent);
  };
  Object.defineProperty(P, 'recordSocketSend', { value: recordSocketSend });
  const hiddenOf = (m) => {
    const out = { fp: m._kn_get_hidden_state_fingerprint?.() ?? null, words: null, hle: null, hleBytes: 0 };
    if (m._kn_pack_hidden_state_impl) {
      const ptr = m._malloc(18 * 4);
      m._kn_pack_hidden_state_impl(ptr);
      out.words = Array.from(new Uint32Array(m.HEAPU32.buffer, ptr, 18));
      m._free(ptr);
    }
    const size = m._kn_hle_state_size?.() ?? 0;
    if (size > 0 && m._kn_hle_save_to) {
      const ptr = m._malloc(size);
      m._kn_hle_save_to(ptr);
      const bytes = new Uint8Array(m.HEAPU8.buffer, ptr, size);
      out.hle = hashHle(bytes);
      m._free(ptr);
      out.hleBytes = size;
    }
    if (window.__knReadFight) out.fight = window.__knReadFight();
    return out;
  };
  const wrap = () => {
    const m = window.EJS_emulator?.gameManager?.Module;
    if (!m?._kn_sync_read || !m._kn_sync_write || !m._kn_set_frame || !m._kn_get_frame || seen.has(m)) return;
    seen.add(m);
    P.modules++;
    const around = (name, body) => Object.assign(wrapNativeExport(m, name, body), { knResyncProbe: true });
    around('_kn_sync_read', (call, args) => {
      const n = call(...args);
      if (n > 0) {
        const read = { frame: m._kn_get_frame(), ...hiddenOf(m) };
        P.reads.push(read);
        if (read.fight) window.__knSavedFight?.(read.frame, read.fight);
      }
      return n;
    });
    let wrote = false;
    around('_kn_sync_write', (call, args) => {
      const r = call(...args);
      wrote = r === 0;
      return r;
    });
    around('_kn_set_frame', (call, args) => {
      if (wrote) {
        const resync = window.NetplayRollback?.getInfo?.()?.resyncCount ?? null;
        P.applies.push({ frame: args[0], resync, ...hiddenOf(m) });
      }
      const audit = wrote && window.__tp?.captureReconnectRewind;
      const before = audit ? m._kn_get_frame() : null;
      wrote = false;
      const result = call(...args);
      if (audit && m._kn_get_frame() === args[0]) audit(before, args[0]);
      return result;
    });
    P.wrapped = true;
  };
  // Again for each new Module the page makes (a core restarted mid-match).
  setInterval(wrap, 50);
  // At the end: is the page's Module still the one wrapped last?
  P.stillWrapped = () => !!window.EJS_emulator?.gameManager?.Module?._kn_sync_read?.knResyncProbe;
};

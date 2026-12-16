/** Modal viewer and screenshot comparison controller (Stage 9). */
import * as io from './admin-io.ts';
import * as m from './admin-model.ts';

interface CapState {
  readonly controller: AbortController;
  readonly requested: number | undefined;
  frame?: number | null;
  previous?: number | null;
  next?: number | null;
  slots?: Set<number>;
}
interface ViewState<E extends io.AdminEl<E>> {
  readonly id: string;
  readonly controller: AbortController;
  data: m.SessionLogEntry | null;
  events: m.ClientEventEntry[];
  verdicts: m.DesyncEventEntry[];
  capture: CapState | null;
  readonly _el?: E;
}
export interface ViewerDeps<E extends io.AdminEl<E>> {
  readonly doc: io.AdminDocument<E>;
  readonly $: (id: string) => E;
  readonly fetchImpl: io.AdminFetch;
  readonly objectUrls: { createObjectURL(blob: Blob): string; revokeObjectURL(url: string): void };
  readonly getHeaders: () => Record<string, string>;
  readonly deadlineMs: number;
  readonly viewportWidth: number;
  readonly showToast: (msg: string) => void;
  readonly copyText: (text: string) => Promise<boolean>;
}

export function serializeSessionForCopy(data: m.SessionLogEntry, events: readonly m.ClientEventEntry[]): string {
  const lines = [`=== SESSION LOG #${data.id} ===`];
  for (const [k, v] of [
    ['Match', data.match_id],
    ['Room', data.room],
    ['Mode', m.sessionModeLabel(data)],
    ['Created', data.created_at],
    ['Ended by', data.ended_by],
  ] as const)
    if (v) lines.push(`${k}: ${v}`);
  if (data.player_name != null) lines.push(`Player: ${data.player_name} (slot P${data.slot ?? 0})`);
  if (data.gameplay_diagnosis) lines.push(data.gameplay_diagnosis);
  if (events.length) {
    const sorted = [...events].sort((a, b) => m.parseUtcMs(a.created_at) - m.parseUtcMs(b.created_at));
    const firstTs = m.parseUtcMs(sorted[0]?.created_at),
      sum = m.computeTimelineSummary(sorted);
    const errTxt = sum.errors.length ? sum.errors.map((e) => `${e.type}×${e.count}`).join(', ') : 'none';
    lines.push('', `Duration: ${sum.duration}, ${sum.eventCount} events`, `Errors: ${errTxt}`, '', '=== TIMELINE ===');
    for (const ev of sorted) {
      const sl = m.attributedSlot(ev),
        det = [ev.message || '', m.formatEventMeta(ev.meta)].filter(Boolean).join(' | ');
      lines.push(
        `${m.formatRelTime(m.parseUtcMs(ev.created_at) - firstTs).padEnd(10)} ${sl != null ? `[P${sl}]` : '[--]'} ${ev.type}${det ? ` — ${det}` : ''}`,
      );
    }
  }
  lines.push('', '=== SUMMARY DATA ===', JSON.stringify(data, null, 2));
  return lines.join('\n');
}

const bytesToBase64 = (bytes: Uint8Array): string => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

export function createAdminViewer<E extends io.AdminEl<E>>(deps: ViewerDeps<E>) {
  const { doc, $, fetchImpl, objectUrls, getHeaders, deadlineMs, viewportWidth, showToast, copyText } = deps;
  const h = (t: string, cls?: string, txt?: string, a?: Record<string, string>) => io.el(doc, t, cls, txt, a);
  const req = (url: string, sig: AbortSignal) => io.reqJson(fetchImpl, url, getHeaders(), deadlineMs, sig);
  const txt = (id: string, v: string) => ($(id).textContent = v),
    vis = (id: string, show: boolean) => $(id).classList.toggle('hidden', !show);
  let sessionView: ViewState<E> | null = null,
    auditReq: AbortController | null = null,
    flashTimer: ReturnType<typeof setTimeout> | null = null,
    disposed = false;
  const activeUrls = new Set<string>(),
    timers = new Set<ReturnType<typeof setTimeout>>();

  const revokeUrl = (u: string) => {
    if (activeUrls.delete(u)) objectUrls.revokeObjectURL(u);
  };
  const revokeAll = () => {
    for (const u of activeUrls) objectUrls.revokeObjectURL(u);
    activeUrls.clear();
  };
  const triggerBlobDownload = async (v: ViewState<E>, url: string, filename: string, errMsg: string) => {
    try {
      const blob = await io.requestAdminWithBody(
        fetchImpl,
        url,
        getHeaders(),
        deadlineMs,
        v.controller.signal,
        (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.blob();
        },
      );
      const objUrl = objectUrls.createObjectURL(blob);
      activeUrls.add(objUrl);
      if (disposed || sessionView !== v) {
        revokeUrl(objUrl);
        return;
      }
      h('a', undefined, undefined, { href: objUrl, download: filename }).click?.();
      const t = setTimeout(() => {
        timers.delete(t);
        revokeUrl(objUrl);
      }, 1000);
      timers.add(t);
    } catch {
      if (!disposed && sessionView === v) showToast(errMsg);
    }
  };
  const formatMetricsLine = (mm: m.MatchMetricsEntry): string => {
    const parts = [
      mm.frames != null ? `frames=${mm.frames}` : null,
      mm.mismatch_count != null ? `mismatches=${mm.mismatch_count}` : null,
      mm.rollbacks != null ? `rollbacks=${mm.rollbacks}` : null,
      mm.max_rollback_depth != null ? `maxDepth=${mm.max_rollback_depth}` : null,
      mm.failed_rollbacks != null ? `failedRb=${mm.failed_rollbacks}` : null,
    ].filter((x): x is string => x !== null);
    return parts.length ? parts.join(' · ') : 'recorded';
  };
  const resetViewer = () => {
    auditReq?.abort();
    auditReq = null;
    if (sessionView) {
      sessionView.controller.abort();
      sessionView.capture?.controller.abort();
      sessionView = null;
    }
    if (flashTimer !== null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    $('viewer-extras').replaceChildren();
    $('captures-content').replaceChildren();
    vis('viewer-captures', false);
    vis('viewer-download', false);
    txt('viewer-copy', 'Copy');
  };
  const showViewer = (title: string, text: string, meta: readonly string[] = [], smooth = false) => {
    txt('viewer-title', title);
    $('viewer-meta').replaceChildren(...meta.map((t) => h('span', 'meta-tag', t)));
    txt('viewer-content', text);
    vis('log-viewer', true);
    $('log-viewer').scrollIntoView?.(smooth ? { behavior: 'smooth', block: 'start' } : { block: 'start' });
  };
  const paintVerdict = (v: ViewState<E>) =>
    txt(
      'captures-verdict',
      v.capture ? m.computeCaptureVerdictLabel(v.verdicts, v.capture.frame, v.capture.slots) : '',
    );

  $('viewer-extras').addEventListener('click', (ev) => {
    const ts = io.closestAttr(ev.target, '.tl-marker', 'data-ts');
    const rowEl = ts && /^\d+$/.test(ts) ? $('viewer-extras').querySelector(`.tl-row[data-ts="${ts}"]`) : null;
    if (!rowEl) return;
    const box = $('viewer-extras').querySelector('#tl-scroll-container');
    box?.scrollTo?.({
      top: (rowEl.offsetTop ?? 0) - (box.clientHeight ?? 0) / 2 + (rowEl.offsetHeight ?? 0) / 2,
      behavior: 'smooth',
    });
    if (flashTimer !== null) clearTimeout(flashTimer);
    for (const prev of Array.from($('viewer-extras').querySelectorAll('.tl-flash'))) prev.classList.remove('tl-flash');
    rowEl.classList.add('tl-flash');
    flashTimer = setTimeout(() => {
      rowEl.classList.remove('tl-flash');
      flashTimer = null;
    }, 1200);
  });

  const loadCapImg = async (v: ViewState<E>, cap: CapState, shotId: number | string, body: E, slot: number) => {
    const cur = () => !disposed && sessionView === v && v.capture === cap;
    try {
      const path = `/admin/api/screenshots/img/${encodeURIComponent(String(shotId))}`;
      const dataUrl = await io.requestAdminWithBody(
        fetchImpl,
        path,
        getHeaders(),
        deadlineMs,
        cap.controller.signal,
        async (res) => {
          if (res.status === 404) return null;
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const raw = blob.type.split(';')[0]?.trim().toLowerCase() ?? '';
          return `data:${raw.startsWith('image/') ? raw : 'image/jpeg'};base64,${bytesToBase64(bytes)}`;
        },
      );
      if (!cur()) return;
      if (dataUrl === null) {
        body.textContent = 'Stored screenshot is missing.';
        return;
      }
      const img = h('img', undefined, undefined, { alt: `Player ${slot} at frame ${cap.frame}` });
      img.addEventListener('load', () => {
        if (cur()) body.replaceChildren(img);
      });
      img.addEventListener('error', () => {
        if (cur()) body.textContent = 'Could not decode the screenshot.';
      });
      img.setAttribute('src', dataUrl);
    } catch {
      if (cur()) body.textContent = 'Could not load the screenshot.';
    }
  };

  const loadCaptureFrame = async (v: ViewState<E>, frame?: number) => {
    if (disposed || sessionView !== v || !v.data?.match_id) return;
    v.capture?.controller.abort();
    const cap: CapState = { controller: new AbortController(), requested: frame };
    v.capture = cap;
    const host = $('captures-content'),
      prev = $('captures-prev'),
      next = $('captures-next');
    host.replaceChildren();
    vis('captures-show', false);
    vis('capture-controls', true);
    prev.disabled = next.disabled = true;
    txt('captures-verdict', '');
    txt('captures-status', 'Loading screenshots…');
    try {
      const q = frame == null ? '' : `?frame=${frame}`;
      const data = m.parseCaptureFrameResponse(
        await req(`/admin/api/screenshots/${encodeURIComponent(v.data.match_id)}/frame${q}`, cap.controller.signal),
      );
      if (disposed || sessionView !== v || v.capture !== cap) return;
      if (!data) throw new Error('Invalid screenshot metadata');
      cap.frame = data.frame ?? null;
      cap.previous = data.previous_frame ?? null;
      cap.next = data.next_frame ?? null;
      prev.disabled = cap.previous == null;
      next.disabled = cap.next == null;
      $('capture-seek').value = cap.frame == null ? '' : String(cap.frame);
      const slots = new Set<number>();
      for (const s of data.screenshots) if (s.frame === cap.frame) slots.add(s.slot);
      cap.slots = slots;
      paintVerdict(v);
      if (!data.slots.length) {
        txt('captures-status', 'No screenshots recorded for this match.');
        return;
      }
      const bySlot = new Map(data.screenshots.map((s) => [s.slot, s]));
      txt(
        'captures-status',
        bySlot.size
          ? `Frame ${cap.frame} · ${bySlot.size} of ${data.slots.length} captured players`
          : `No exact screenshots at frame ${cap.frame}. Use Previous or Next to see captured frames.`,
      );
      for (const slot of bySlot.size ? data.slots : []) {
        const shot = bySlot.get(slot),
          body = h('div', undefined, shot ? 'Loading image…' : 'No exact capture at this frame.'),
          panel = h('div', 'capture-player');
        panel.append(h('h5', undefined, `Player ${slot}`), body);
        host.append(panel);
        if (shot) void loadCapImg(v, cap, shot.id, body, slot);
      }
    } catch {
      if (!disposed && sessionView === v && v.capture === cap) {
        txt('captures-status', 'Could not load screenshot metadata.');
        txt('captures-show', 'Retry screenshots');
        vis('captures-show', true);
      }
    }
  };

  return {
    resetViewer,
    closeViewer: () => {
      resetViewer();
      vis('log-viewer', false);
    },
    openSimpleJson: (title: string, meta: readonly string[], payload: m.ClientEventEntry | m.FeedbackEntry) => {
      resetViewer();
      showViewer(title, JSON.stringify(payload, null, 2), meta, true);
    },
    async openInputAudit(matchId: string) {
      resetViewer();
      const ctrl = new AbortController();
      auditReq = ctrl;
      showViewer(`Input Audit — ${matchId.substring(0, 12)}`, 'Loading...');
      try {
        const d = await req(`/admin/api/input-audit/${encodeURIComponent(matchId)}`, ctrl.signal);
        if (!disposed && auditReq === ctrl) txt('viewer-content', JSON.stringify(d, null, 2));
      } catch {
        if (!disposed && auditReq === ctrl) txt('viewer-content', 'Could not load input audit.');
      }
    },
    async openSessionLog(id: string) {
      resetViewer();
      const ctrl = new AbortController(),
        v: ViewState<E> = { id, controller: ctrl, data: null, events: [], verdicts: [], capture: null };
      sessionView = v;
      showViewer(`Session Log #${id}`, 'Loading summary…');
      try {
        const data = m.parseSessionLogSummary(
          await req(`/admin/api/session-logs/${encodeURIComponent(id)}/summary`, ctrl.signal),
        );
        if (disposed || sessionView !== v) return;
        if (!data) throw new Error('Invalid session summary');
        v.data = data;
        txt('viewer-meta', [data.room, data.player_name, m.sessionModeLabel(data)].filter(Boolean).join(' · '));
        txt('viewer-content', JSON.stringify(data, null, 2));
        txt('viewer-copy', 'Copy summary');
        $('viewer-download').disabled = false;
        vis('viewer-download', true);
        if (data.match_id) {
          vis('viewer-captures', true);
          txt('captures-show', 'Compare screenshots');
          vis('captures-show', true);
          vis('capture-controls', false);
          txt('captures-verdict', '');
          txt('captures-status', '');
          $('capture-seek').value = '';
        }
        if (!data.match_id && !data.room) return;
        const extras = $('viewer-extras'),
          tlHost = h('div', undefined, 'Loading timeline…'),
          vHost = h('div', undefined, data.match_id ? 'Loading screenshot comparisons…' : ''),
          mmHost = h('div', 'krec-metrics-host'),
          krecHost = h('div', 'krec-artifacts-host');
        if (data.gameplay_diagnosis) extras.append(h('p', undefined, data.gameplay_diagnosis));
        extras.append(mmHost, krecHost, vHost, tlHost);
        const qs = new URLSearchParams();
        if (data.match_id) qs.set('match_id', data.match_id);
        if (data.room) qs.set('room', data.room);
        if (data.match_id) {
          void req(`/admin/api/matches/${encodeURIComponent(data.match_id)}`, ctrl.signal).then(
            (j) => {
              const mm = m.parseMatchMetricsResponse(j);
              if (disposed || sessionView !== v || !mm) return;
              const box = h('div', 'tl-card');
              box.append(h('div', 'tl-title', 'Match metrics'), h('div', 'dim', formatMetricsLine(mm)));
              mmHost.replaceChildren(box);
            },
            () => undefined,
          );
          void m
            .loadAllKrecArtifacts(data.match_id, (url) => req(url, ctrl.signal))
            .then(
              (arts) => {
                if (disposed || sessionView !== v || arts.length === 0) return;
                const card = h('div', 'tl-card');
                card.append(h('div', 'tl-title', `KREC artifacts (${arts.length})`));
                for (const art of arts) {
                  const rowEl = h('div', 'krec-artifact-row');
                  const metaText = `${art.lifecycle} · attempt ${art.attempt_id} · ${art.size_bytes}B · cold=${art.cold_boot ? 'yes' : 'no'} · consent=${art.all_players_consented ? 'yes' : 'no'}`;
                  const ext = art.lifecycle === 'shared' ? '.krec.gz' : '.knrec.gz';
                  const btn = h('button', 'btn-small', `Download ${ext}`, { type: 'button' });
                  btn.addEventListener('click', () => {
                    if (btn.disabled) return;
                    btn.disabled = true;
                    const dlUrl = `/admin/api/krec-artifacts/${encodeURIComponent(art.artifact_id)}/download`;
                    void triggerBlobDownload(
                      v,
                      dlUrl,
                      `${art.artifact_id}${ext}`,
                      `Could not download ${ext} artifact`,
                    ).finally(() => {
                      if (!disposed && sessionView === v) btn.disabled = false;
                    });
                  });
                  rowEl.append(h('span', undefined, `${metaText} `), btn);
                  card.append(rowEl);
                }
                krecHost.replaceChildren(card);
              },
              () => undefined,
            );
        }
        void req(`/admin/api/session-timeline?${qs}`, ctrl.signal).then(
          (j) => {
            const ev = m.parseTimelineResponse(j);
            if (disposed || sessionView !== v) return;
            if (!ev) {
              tlHost.textContent = 'Could not load the session timeline.';
              return;
            }
            v.events = ev;
            tlHost.replaceChildren(
              ...(ev.length ? io.buildTimelineNodes(doc, ev, viewportWidth) : ['No timeline events recorded.']),
            );
          },
          () => {
            if (!disposed && sessionView === v) tlHost.textContent = 'Could not load the session timeline.';
          },
        );
        if (data.match_id)
          void req(
            `/admin/api/desync-events?compact=true&match_id=${encodeURIComponent(data.match_id)}`,
            ctrl.signal,
          ).then(
            (j) => {
              const b = m.parseDesyncEventsResponse(j);
              if (disposed || sessionView !== v) return;
              if (!b) {
                vHost.textContent = 'Could not load vision verdicts.';
                return;
              }
              if (b.matchId !== data.match_id) {
                vHost.textContent = 'Verdicts returned for another match.';
                return;
              }
              v.verdicts = b.events.filter(m.hasVisionCaptureEvidence);
              vHost.textContent = v.verdicts.length
                ? 'Screenshot comparisons are available for specific frames.'
                : 'No frame-specific screenshot comparisons recorded.';
              paintVerdict(v);
            },
            () => {
              if (!disposed && sessionView === v) vHost.textContent = 'Could not load vision verdicts.';
            },
          );
      } catch {
        if (!disposed && sessionView === v) txt('viewer-content', 'Could not load the session summary.');
      }
    },
    async copyCurrent() {
      const text = sessionView?.data
        ? serializeSessionForCopy(sessionView.data, sessionView.events)
        : $('viewer-content').textContent;
      if (text && (await copyText(text))) showToast('Copied');
    },
    async downloadCurrent() {
      const v = sessionView,
        btn = $('viewer-download');
      if (!v?.data || btn.disabled) return;
      btn.disabled = true;
      try {
        await triggerBlobDownload(
          v,
          `/admin/api/session-logs/${encodeURIComponent(v.id)}/export`,
          `session-${v.id}.jsonl`,
          'Could not download the raw log',
        );
      } finally {
        if (!disposed && sessionView === v) btn.disabled = false;
      }
    },
    showCaptures: () => {
      if (sessionView) void loadCaptureFrame(sessionView, sessionView.capture?.requested);
    },
    prevCapture: () => {
      if (sessionView?.capture?.previous != null) void loadCaptureFrame(sessionView, sessionView.capture.previous);
    },
    nextCapture: () => {
      if (sessionView?.capture?.next != null) void loadCaptureFrame(sessionView, sessionView.capture.next);
    },
    seekCapture: (f: number) => {
      if (sessionView && Number.isSafeInteger(f) && f >= 0) void loadCaptureFrame(sessionView, f);
    },
    dispose: () => {
      disposed = true;
      resetViewer();
      for (const t of timers) clearTimeout(t);
      timers.clear();
      revokeAll();
    },
  };
}

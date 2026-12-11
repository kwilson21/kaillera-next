import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as am from '../../web/admin/admin-model.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const readAdmin = (name: string): string => readFileSync(`${ROOT}web/admin/${name}`, 'utf8');

describe('v2 /admin model', () => {
  it('builds auth headers, classifies status, and formats durations/issues/UA/times', () => {
    assert.deepEqual(am.buildAdminHeaders('  '), {});
    assert.deepEqual(am.buildAdminHeaders('secret'), { 'X-Admin-Key': 'secret', Authorization: 'Bearer secret' });
    assert.deepEqual(am.buildAdminHeaders('secret', false), { 'X-Admin-Key': 'secret' });
    assert.deepEqual(am.classifyAuthStatus(401, false, false), {
      authorized: false,
      showPrompt: true,
      errorText: 'Invalid key',
      showError: false,
    });
    assert.equal(am.classifyAuthStatus(401, false, true).showError, true);
    assert.equal(am.classifyAuthStatus(503, false, false).errorText, 'Server error (HTTP 503)');
    assert.equal(am.classifyAuthStatus(200, true, false).authorized, true);
    assert.equal(`${am.formatDuration(0)}|${am.formatDuration(125)}`, '-|2m5s');
    assert.deepEqual(am.formatIssuesList({ desyncs: 2, stalls: 1, reconnects: 0 }), ['2 desyncs', '1 stall']);
    assert.equal(`${am.endedToneClass('game-end')}|${am.endedToneClass('other')}`, 'tone-ok|tone-muted');
    assert.equal(
      `${am.sessionModeLabel({ mode: 'classic' })}|${am.sessionModeLabel({ reported_mode: 'rollback', mode: 'classic' })}`,
      'Classic|rollback',
    );
    assert.equal(am.formatUserAgent('Mozilla/5.0 (iPhone) Version/17.4'), 'iPhone 17.4');
    assert.equal(am.formatUserAgent('Mozilla/5.0 Chrome/124.0'), 'Chrome 124.0');
    assert.equal(am.timeAgo(1000, 1_030_000), 'just now');
    assert.equal(am.timeAgo(1000, 1_000_000 + 7_200_000), '2h ago');
    assert.equal(`${am.formatRelTime(400)}|${am.formatRelTime(125_000)}`, '+400ms|+2m 5s');
  });

  it('decodes server payloads, groups logs, validates vision evidence, and summarizes timelines', () => {
    assert.equal(
      am.parseAdminStats({ rooms: 1, max_rooms: 8, players: 2, spectators: 0, retention_days: 7 })?.rooms,
      1,
    );
    assert.equal(am.parseAdminStats('bad'), null);
    const fb = am.parseFeedbackResponse({
      entries: [
        { id: 1, category: 'bug', context: { userAgent: 123, peerCount: 'bad', page: 'play' } },
        { id: 2, category: 'general', context: 'not-an-object' },
      ],
    });
    assert.equal(fb?.length, 2);
    assert.equal(fb?.[0]?.context?.userAgent ?? null, null);
    assert.equal(fb?.[0]?.context?.page, 'play');
    assert.equal(am.formatUserAgent(fb?.[0]?.context?.userAgent), '');
    assert.equal(fb?.[1]?.context ?? null, null);
    assert.equal(am.parseDesyncEventsResponse({ match_id: 'M1', events: [] })?.matchId, 'M1');
    assert.equal(
      am.parseCaptureFrameResponse({ frame: 10, previous_frame: null, next_frame: 20, slots: [0, 1], screenshots: [] })
        ?.next_frame,
      20,
    );
    const groups = am.groupSessionLogs([
      { id: 1, match_id: 'M1', room: 'ABC', slot: 0 },
      { id: 2, match_id: 'M1', room: 'ABC', slot: 1 },
      { id: 3, match_id: null, room: 'XYZ', slot: 0 },
    ]);
    assert.equal(`${groups.length}|${groups[0]?.logs.length}|${groups[1]?.matchId}`, '2|2|unknown');
    const evOk: am.DesyncEventEntry = { frame: 100, captured_frame: 102, vision_equal: false, capture_slots: [0, 1] };
    const evBad: am.DesyncEventEntry = { frame: 100, captured_frame: 99, vision_equal: false, capture_slots: [0, 1] };
    assert.equal(`${am.hasVisionCaptureEvidence(evOk)}|${am.hasVisionCaptureEvidence(evBad)}`, 'true|false');
    assert.match(am.computeCaptureVerdictLabel([evOk], 102, new Set([0, 1])), /flagged a mismatch/);
    assert.equal(am.computeCaptureVerdictLabel([evOk], 102, new Set([0])), '');
    const events: am.ClientEventEntry[] = [
      { id: 1, type: 'room_created', room: 'ABC', slot: 0, created_at: '2026-01-01T00:00:00' },
      { id: 2, type: 'peer_left', room: 'ABC', slot: 0, meta: { peer_slot: 1 }, created_at: '2026-01-01T00:00:20' },
      { id: 3, type: 'desync', room: 'ABC', slot: 1, message: 'hash mismatch', created_at: '2026-01-01T00:00:25' },
    ];
    const summary = am.computeTimelineSummary(events);
    assert.deepEqual(summary.participants, [0, 1]);
    assert.equal(summary.errors[0]?.type, 'desync');
    assert.equal(am.attributedSlot(events[1]!), 1);
  });

  it('keeps admin-v2.html, admin-v2.css, and admin-model.ts CSP-clean and <= 500 LOC', () => {
    const html = readAdmin('admin-v2.html');
    const css = readAdmin('admin-v2.css');
    const model = readAdmin('admin-model.ts');
    assert.doesNotMatch(html, /\sstyle\s*=|<style[\s>]|\son[a-z]+\s*=|javascript:|kn-site\.js/i);
    assert.deepEqual(html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [], [
      '<script type="module" src="/static/dist/v2-admin.js"></script>',
    ]);
    assert.match(html, /href="\/static\/favicon\.svg"[\s\S]*href="\/admin\/admin-v2\.css"/);
    const ids =
      'auth-prompt admin-key-input auth-btn auth-error admin-panel refresh-btn stats-row session-search session-log-list no-session-logs error-type-filter error-list no-errors feedback-category-filter feedback-list no-feedback desync-match-id desync-load-btn desync-event-list no-desync-events log-viewer viewer-title viewer-meta viewer-copy viewer-download viewer-close viewer-content viewer-captures captures-show capture-controls captures-prev captures-next captures-seek capture-seek captures-status captures-verdict captures-content viewer-extras'.split(
        ' ',
      );
    for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), `#${id}`);
    assert.doesNotMatch(
      model.replace(/\/\*[\s\S]*?\*\//g, ''),
      /\.style\.|\.cssText|\bwindow\.|\binnerHTML\b|:\s*any\b|\bas\s+any\b|from\s+['"]\.\/admin-(io|viewer)/,
    );
    for (const [name, text] of [
      ['admin-v2.html', html],
      ['admin-v2.css', css],
      ['admin-model.ts', model],
    ] as const) {
      assert.ok(text.split('\n').length <= 500, `${name} exceeds 500 LOC (${text.split('\n').length})`);
    }
  });
});

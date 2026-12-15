/** Pure domain models, Zod v4 (jitless) decoders, and formatters for v2 `/admin` (Stage 9). */
import { z } from '../../shared/zod-jitless.ts';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export const ADMIN_STORAGE_KEY = 'kn-admin-key';
export const ADMIN_TABS = ['logs', 'errors', 'feedback', 'desync'] as const;
export type AdminTab = (typeof ADMIN_TABS)[number];

const n0 = z.number().catch(0);
const sOpt = z.string().nullable().optional();
const nOpt = z.number().nullable().optional();
const idS = z.union([z.number(), z.string()]);
const SumS = z.object({ duration_sec: nOpt, desyncs: nOpt, stalls: nOpt, reconnects: nOpt }).loose();
const StatsS = z.object({ rooms: n0, max_rooms: n0, players: n0, spectators: n0, retention_days: n0 }).loose();
const LogS = z.object({ id: idS, match_id: sOpt, room: sOpt, slot: nOpt, player_name: sOpt, mode: sOpt }).loose();
const EvtS = z.object({ id: idS, type: z.string(), message: sOpt, room: sOpt, slot: nOpt, created_at: sOpt }).loose();
const FbContextS = z
  .object({
    playerName: sOpt.catch(null),
    page: sOpt.catch(null),
    roomCode: sOpt.catch(null),
    mode: sOpt.catch(null),
    peerCount: nOpt.catch(null),
    userAgent: sOpt.catch(null),
    sessionStats: SumS.nullable().optional().catch(null),
  })
  .loose();
const FbS = z
  .object({
    id: idS,
    category: z.string(),
    message: sOpt,
    email: sOpt,
    created_at: sOpt,
    context: FbContextS.nullable().optional().catch(null),
  })
  .loose();
const DesyncS = z
  .object({ frame: nOpt, captured_frame: nOpt, vision_equal: z.boolean().nullable().optional() })
  .loose();
const ShotS = z.object({ id: idS, slot: z.number(), frame: z.number() }).loose();
const FrameS = z
  .object({
    frame: nOpt,
    previous_frame: nOpt,
    next_frame: nOpt,
    slots: z.array(z.number()).catch([]),
    screenshots: z.array(ShotS).catch([]),
  })
  .loose();
const KrecArtifactS = z
  .object({
    artifact_id: z.string(),
    match_id: z.string(),
    attempt_id: z.number(),
    lifecycle: z.string(),
    object_key: z.string(),
    session_save_key: sOpt,
    size_bytes: z.number(),
    cold_boot: z.boolean(),
    all_players_consented: z.boolean(),
    created_at: sOpt,
    expires_at: sOpt,
  })
  .loose();
const MatchMetricsS = z
  .object({
    match_id: z.string(),
    mode: sOpt,
    peer_count: nOpt,
    frames: nOpt,
    duration_sec: nOpt,
    ended_by: sOpt,
    mismatch_count: nOpt,
    first_divergence_frame: nOpt,
    last_clean_frame: nOpt,
    rollbacks: nOpt,
    predictions: nOpt,
    correct_predictions: nOpt,
    max_rollback_depth: nOpt,
    failed_rollbacks: nOpt,
    tolerance_hits: nOpt,
    pacing_throttle_count: nOpt,
    gameplay_diagnosis: sOpt,
  })
  .loose();

export type AdminStats = z.infer<typeof StatsS> & {
  readonly session_log_count?: number | null;
  readonly client_event_count?: number | null;
  readonly feedback_count?: number | null;
};
export type SessionSummary = z.infer<typeof SumS> & {
  readonly gameplayQuality?: { readonly version?: number | null; readonly score?: number | null } | null;
};
export type SessionLogEntry = z.infer<typeof LogS> & {
  readonly reported_mode?: string | null;
  readonly summary?: SessionSummary | null;
  readonly ended_by?: string | null;
  readonly gameplay_diagnosis?: string | null;
  readonly created_at?: string | null;
  readonly updated_at?: string | null;
};
export type ClientEventEntry = z.infer<typeof EvtS> & { readonly meta?: Record<string, JsonValue> | null };
export type FeedbackContext = z.infer<typeof FbContextS>;
export type FeedbackEntry = z.infer<typeof FbS>;
export type DesyncEventEntry = z.infer<typeof DesyncS> & {
  readonly vision_confidence?: number | null;
  readonly capture_slots?: readonly number[] | null;
  readonly match_id?: string | null;
};
export type CaptureFrameData = z.infer<typeof FrameS>;
export type KrecArtifactEntry = z.infer<typeof KrecArtifactS>;
export type MatchMetricsEntry = z.infer<typeof MatchMetricsS>;

const dec = <T>(schema: z.ZodType<T>, b: JsonValue): T | null => {
  const r = schema.safeParse(b);
  return r.success ? r.data : null;
};
const listOf = <T>(item: z.ZodType<T>, b: JsonValue): T[] | null =>
  dec(z.object({ entries: z.array(item) }), b)?.entries ?? null;
export const parseAdminStats = (b: JsonValue): AdminStats | null => dec(StatsS, b);
export const parseSessionLogsResponse = (b: JsonValue): SessionLogEntry[] | null => listOf(LogS, b);
export const parseSessionLogSummary = (b: JsonValue): SessionLogEntry | null => dec(LogS, b);
export const parseClientEventsResponse = (b: JsonValue): ClientEventEntry[] | null => listOf(EvtS, b);
export const parseFeedbackResponse = (b: JsonValue): FeedbackEntry[] | null => listOf(FbS, b);
export const parseTimelineResponse = (b: JsonValue): ClientEventEntry[] | null =>
  dec(z.object({ events: z.array(EvtS) }), b)?.events ?? null;
export const parseCaptureFrameResponse = (b: JsonValue): CaptureFrameData | null => dec(FrameS, b);
export const parseKrecArtifactsPage = (b: JsonValue): { total: number; entries: KrecArtifactEntry[] } | null =>
  dec(z.object({ total: z.number().int().min(0), entries: z.array(KrecArtifactS) }), b);
export const parseKrecArtifactsResponse = (b: JsonValue): KrecArtifactEntry[] | null => listOf(KrecArtifactS, b);
export const parseMatchMetricsResponse = (b: JsonValue): MatchMetricsEntry | null => dec(MatchMetricsS, b);
export const parseDesyncEventsResponse = (b: JsonValue): { matchId: string; events: DesyncEventEntry[] } | null => {
  const r = dec(z.object({ match_id: z.string(), events: z.array(DesyncS) }), b);
  return r ? { matchId: r.match_id, events: r.events } : null;
};

export const buildAdminHeaders = (adminKey: string, bearerCompat = true): Record<string, string> => {
  const key = adminKey.trim();
  return !key ? {} : bearerCompat ? { 'X-Admin-Key': key, Authorization: `Bearer ${key}` } : { 'X-Admin-Key': key };
};

export interface AuthCheckView {
  readonly authorized: boolean;
  readonly showPrompt: boolean;
  readonly errorText: string;
  readonly showError: boolean;
}
export const classifyAuthStatus = (status: number, ok: boolean, showUnauthorizedError: boolean): AuthCheckView =>
  status === 401
    ? { authorized: false, showPrompt: true, errorText: 'Invalid key', showError: showUnauthorizedError }
    : !ok
      ? { authorized: false, showPrompt: true, errorText: `Server error (HTTP ${status})`, showError: true }
      : { authorized: true, showPrompt: false, errorText: '', showError: false };

export const positiveInt = (v: number | null | undefined): number =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0;
export const nonNegInt = (v: number | null | undefined): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
export const parseUtcMs = (s: string | null | undefined): number =>
  !s ? Number.NaN : new Date(s.endsWith('Z') ? s : `${s}Z`).getTime();
export const timeAgo = (tsSec: number, nowMs = Date.now()): string => {
  if (!Number.isFinite(tsSec)) return '-';
  const d = nowMs / 1000 - tsSec;
  return d < 60
    ? 'just now'
    : d < 3600
      ? `${Math.floor(d / 60)}m ago`
      : d < 86400
        ? `${Math.floor(d / 3600)}h ago`
        : `${Math.floor(d / 86400)}d ago`;
};
export const formatRelTime = (ms: number | null | undefined): string => {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `+${ms}ms`;
  if (ms < 60000) return `+${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return s === 0 ? `+${m}m` : `+${m}m ${s}s`;
};
export const sessionModeLabel = (s: {
  readonly reported_mode?: string | null | undefined;
  readonly mode?: string | null | undefined;
}): string => ((s.reported_mode ?? s.mode ?? '') === 'classic' ? 'Classic' : (s.reported_mode ?? s.mode ?? ''));
export const formatIssuesList = (s: SessionSummary | null | undefined): string[] => {
  if (!s) return [];
  const entries: readonly (readonly [number, string])[] = [
    [positiveInt(s.desyncs), 'desync'],
    [positiveInt(s.stalls), 'stall'],
    [positiveInt(s.reconnects), 'reconnect'],
  ];
  const out: string[] = [];
  for (const [n, label] of entries) if (n) out.push(`${n} ${label}${n > 1 ? 's' : ''}`);
  return out;
};
export const formatDuration = (sec: number | null | undefined): string =>
  typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0
    ? '-'
    : `${Math.floor(sec / 60)}m${Math.floor(sec) % 60}s`;
export const endedToneClass = (endedBy: string | null | undefined): string =>
  endedBy === 'game-end'
    ? 'tone-ok'
    : endedBy === 'disconnect'
      ? 'tone-err'
      : endedBy === 'leave'
        ? 'tone-warn'
        : 'tone-muted';
const TONE_MAP = new Map<string, string>(
  'webrtc-fail=err,wasm-fail=err,unhandled=err,desync=warn,stall=warn,reconnect=info,audio-fail=orange,compat=purple,session-end=ok'
    .split(',')
    .map((p) => {
      const [k, v] = p.split('=');
      return [k!, `tone-${v}`] as const;
    }),
);
export const clientEventToneClass = (type: string): string => TONE_MAP.get(type) ?? 'tone-muted';
export interface FeedbackCategoryBadge {
  readonly toneClass: string;
  readonly emoji: string;
}
const FEEDBACK_BADGES = new Map<string, FeedbackCategoryBadge>([
  ['bug', { toneClass: 'tone-err', emoji: '\u{1F41B}' }],
  ['feature', { toneClass: 'tone-info', emoji: '\u{1F4A1}' }],
  ['general', { toneClass: 'tone-ok', emoji: '\u{1F4AC}' }],
]);
const DEFAULT_FB_BADGE: FeedbackCategoryBadge = { toneClass: 'tone-muted', emoji: '' };
export const feedbackCategoryStyle = (cat: string): FeedbackCategoryBadge =>
  FEEDBACK_BADGES.get(cat) ?? DEFAULT_FB_BADGE;

const UA_RULES: readonly (readonly [string, RegExp, string])[] = [
  ['iPhone', /Version\/([\d.]+)/, 'Safari'],
  ['iPad', /Version\/([\d.]+)/, 'Safari'],
  ['Android', /Chrome\/([\d.]+)/, ''],
  ['Chrome', /Chrome\/([\d.]+)/, ''],
  ['Firefox', /Firefox\/([\d.]+)/, ''],
  ['Safari', /Version\/([\d.]+)/, ''],
];
export function formatUserAgent(ua: string | null | undefined): string {
  if (!ua) return '';
  for (const [needle, re, fallback] of UA_RULES)
    if (ua.includes(needle)) return `${needle} ${ua.match(re)?.[1] || fallback}`;
  return ua.substring(0, 40);
}

export interface SessionLogGroup {
  readonly matchId: string;
  readonly room: string;
  readonly logs: SessionLogEntry[];
}
export function groupSessionLogs(entries: readonly SessionLogEntry[]): SessionLogGroup[] {
  const map = new Map<string, SessionLogGroup>();
  for (const log of entries) {
    const matchId = log.match_id || 'unknown';
    let g = map.get(matchId);
    if (!g) map.set(matchId, (g = { matchId, room: log.room || '', logs: [] }));
    g.logs.push(log);
  }
  return [...map.values()];
}

export const hasVisionCaptureEvidence = (ev: DesyncEventEntry): boolean =>
  typeof ev.vision_equal === 'boolean' &&
  typeof ev.captured_frame === 'number' &&
  Number.isSafeInteger(ev.captured_frame) &&
  typeof ev.frame === 'number' &&
  Number.isSafeInteger(ev.frame) &&
  ev.captured_frame >= ev.frame &&
  Array.isArray(ev.capture_slots) &&
  ev.capture_slots.length === 2 &&
  ev.capture_slots[0] !== ev.capture_slots[1] &&
  ev.capture_slots.every((s) => Number.isInteger(s) && s >= 0 && s < 4);

export function computeCaptureVerdictLabel(
  verdicts: readonly DesyncEventEntry[],
  frame: number | null | undefined,
  slots: ReadonlySet<number> | null | undefined,
): string {
  if (frame == null || !slots) return '';
  const rows = verdicts.filter(
    (ev) => ev.captured_frame === frame && (ev.capture_slots ?? []).every((s) => slots.has(s)),
  );
  if (rows.some((ev) => ev.vision_equal === false))
    return `A separate vision comparison flagged a mismatch in captures tagged frame ${frame}.`;
  if (rows.some((ev) => ev.vision_equal === true))
    return `A separate vision comparison found no mismatch in captures tagged frame ${frame}.`;
  return '';
}

const STAGE_EVENTS = new Set(
  'room_created peer_joined webrtc_connected rom_loaded emulator_booted first_frame_rendered milestone_reached'.split(
    ' ',
  ),
);
const LIFECYCLE_EVENTS = new Set(['peer_left', 'peer_reconnected']);
export const ERROR_EVENT_TYPES = new Set(
  'webrtc-fail wasm-fail stall desync audio-fail unhandled compat reconnect'.split(' '),
);
export type EventCategory = 'stage' | 'lifecycle' | 'error' | 'other';
export const eventCategory = (type: string): EventCategory =>
  STAGE_EVENTS.has(type)
    ? 'stage'
    : LIFECYCLE_EVENTS.has(type)
      ? 'lifecycle'
      : ERROR_EVENT_TYPES.has(type)
        ? 'error'
        : 'other';
export const categoryToneClass = (cat: EventCategory): string =>
  cat === 'stage' ? 'tone-ok' : cat === 'lifecycle' ? 'tone-life' : cat === 'error' ? 'tone-err' : 'tone-muted';
export const slotClass = (slot: number | null): string => (slot != null && slot >= 0 && slot < 4 ? `tl-s${slot}` : '');
export const attributedSlot = (ev: ClientEventEntry): number | null =>
  LIFECYCLE_EVENTS.has(ev.type)
    ? typeof ev.meta?.peer_slot === 'number'
      ? nonNegInt(ev.meta.peer_slot)
      : null
    : nonNegInt(ev.slot);

export function formatEventMeta(meta: Record<string, JsonValue> | null | undefined): string {
  if (!meta) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(meta)) if (k !== 'match_id') parts.push(`${k}=${String(v)}`);
  return parts.join(' ');
}

export interface TimelineSummary {
  readonly duration: string;
  readonly eventCount: number;
  readonly participants: number[];
  readonly errors: { readonly type: string; readonly count: number }[];
}
export function computeTimelineSummary(events: readonly ClientEventEntry[]): TimelineSummary {
  const sorted = [...events].sort((a, b) => parseUtcMs(a.created_at) - parseUtcMs(b.created_at));
  const firstTs = sorted.length ? parseUtcMs(sorted[0]?.created_at) : Number.NaN;
  const lastTs = sorted.length ? parseUtcMs(sorted[sorted.length - 1]?.created_at) : Number.NaN;
  const participants = new Set<number>();
  const errMap = new Map<string, number>();
  for (const ev of sorted) {
    const s = attributedSlot(ev);
    if (s != null) participants.add(s);
    if (ev.type === 'room_created') participants.add(0);
    if (ERROR_EVENT_TYPES.has(ev.type)) errMap.set(ev.type, (errMap.get(ev.type) ?? 0) + 1);
  }
  return {
    duration: formatRelTime(lastTs - firstTs) || '—',
    eventCount: sorted.length,
    participants: [...participants].sort((a, b) => a - b),
    errors: [...errMap.entries()].sort((a, b) => b[1] - a[1]).map(([type, count]) => ({ type, count })),
  };
}

export async function loadAllKrecArtifacts(
  matchId: string,
  fetchJson: (url: string) => Promise<JsonValue>,
): Promise<KrecArtifactEntry[]> {
  const collected: KrecArtifactEntry[] = [];
  const baseUrl = `/admin/api/krec-artifacts?match_id=${encodeURIComponent(matchId)}`;
  for (let offset = 0; ;) {
    const j = await fetchJson(offset === 0 ? baseUrl : `${baseUrl}&limit=200&offset=${offset}`);
    const page = parseKrecArtifactsPage(j);
    const batch = page ? page.entries : (parseKrecArtifactsResponse(j) ?? []);
    if (batch.length === 0) break;
    collected.push(...batch);
    if (!page || collected.length >= page.total) break;
    offset += batch.length;
  }
  return collected;
}

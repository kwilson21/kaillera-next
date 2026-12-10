/**
 * Pure feedback form, bounded context, validation, and prompt-visibility model.
 *
 * Zero DOM, zero `window.*`, zero explicit `any`.
 */

export type Category = 'bug' | 'feature' | 'general';

export interface FeedbackCategorySpec {
  readonly key: Category;
  readonly emoji: string;
  readonly label: string;
  readonly placeholder: string;
}

export const FEEDBACK_CATEGORIES: readonly FeedbackCategorySpec[] = [
  { key: 'bug', emoji: '🐛', label: 'Bug Report', placeholder: 'What happened? Steps to reproduce if possible...' },
  { key: 'feature', emoji: '💡', label: 'Feature', placeholder: 'What would you like to see?' },
  { key: 'general', emoji: '💬', label: 'General', placeholder: "What's on your mind?" },
] as const;

export const FEEDBACK_MESSAGE_MAX = 2000;
export const FEEDBACK_EMAIL_MAX = 254;
export const FEEDBACK_CONTEXT_MAX_CHARS = 4096;
export const FEEDBACK_PROMPT_KEY = 'kn-feedback-prompt';
export const FEEDBACK_SEEN_KEY = 'kn-feedback-seen';
export const PLAYER_NAME_KEY = 'kaillera-name';

export function categoryOf(value: string | null | undefined): Category | null {
  return value === 'bug' || value === 'feature' || value === 'general' ? value : null;
}

export function placeholderFor(category: Category | null): string {
  const target = category ?? 'general';
  return FEEDBACK_CATEGORIES.find((c) => c.key === target)?.placeholder ?? '';
}

export type FeedbackPage = 'game' | 'lobby' | 'home';

export function isGamePage(pathname = ''): boolean {
  return pathname.includes('/play') || pathname.includes('play.html');
}

export function detectPage(pathname = '', search = ''): FeedbackPage {
  if (isGamePage(pathname)) return 'game';
  return new URLSearchParams(search).get('room') ? 'lobby' : 'home';
}

export type FeedbackJsonScalar = string | number | boolean | null;
export type FeedbackJsonValue =
  | FeedbackJsonScalar
  | readonly FeedbackJsonValue[]
  | { readonly [key: string]: FeedbackJsonValue };

export interface SessionReportView {
  readonly roomCode?: string | null | undefined;
  readonly matchId?: string | null | undefined;
  readonly playerSlot?: number | null | undefined;
  readonly peerCount?: number | null | undefined;
  readonly peerStates?: Readonly<Record<string, string>> | null | undefined;
  readonly sessionStats?: Readonly<Record<string, FeedbackJsonScalar>> | null | undefined;
}

export interface FeedbackContext {
  readonly url: string;
  readonly page: FeedbackPage;
  readonly userAgent: string;
  readonly timestamp: number;
  readonly playerName?: string;
  readonly roomCode?: string;
  readonly matchId?: string;
  readonly playerSlot?: number;
  readonly peerCount?: number;
  readonly peerStates?: Readonly<Record<string, string>>;
  readonly sessionStats?: Readonly<Record<string, FeedbackJsonScalar>>;
  readonly mode?: string;
}

export interface ContextSource {
  readonly href: string;
  readonly pathname: string;
  readonly search: string;
  readonly userAgent: string;
  readonly now: number;
  readonly playerName: string | null;
  readonly session: SessionReportView | null | undefined;
}

function boundText(value: string, maxLen: number): string {
  return value.length <= maxLen ? value : value.slice(0, maxLen);
}

function serializeContext(ctx: FeedbackContext): number {
  return JSON.stringify(ctx).length;
}

interface MutableFeedbackContext {
  url: string;
  page: FeedbackPage;
  userAgent: string;
  timestamp: number;
  playerName?: string;
  roomCode?: string;
  matchId?: string;
  playerSlot?: number;
  peerCount?: number;
  peerStates?: Readonly<Record<string, string>>;
  sessionStats?: Readonly<Record<string, FeedbackJsonScalar>>;
  mode?: string;
}

/** Builds a bounded session context without touching `window.*` and staying within server limits. */
export function gatherContext(source: ContextSource): FeedbackContext {
  const page = detectPage(source.pathname, source.search);
  const modeRaw = new URLSearchParams(source.search).get('mode');
  const s = source.session;

  const base: MutableFeedbackContext = {
    url: boundText(source.href, 512),
    page,
    userAgent: boundText(source.userAgent, 256),
    timestamp: source.now,
  };

  if (source.playerName) base.playerName = boundText(source.playerName.trim(), 64);
  if (modeRaw) base.mode = boundText(modeRaw, 32);
  if (s) {
    if (s.roomCode) base.roomCode = boundText(s.roomCode, 16);
    if (s.matchId) base.matchId = boundText(s.matchId, 128);
    if (s.playerSlot !== null && s.playerSlot !== undefined) base.playerSlot = s.playerSlot;
    if (s.peerCount !== null && s.peerCount !== undefined) base.peerCount = s.peerCount;
    if (s.peerStates) {
      const boundedPeers = new Map<string, string>();
      for (const [k, v] of Object.entries(s.peerStates)) {
        if (boundedPeers.size >= 8) break;
        boundedPeers.set(boundText(k, 32), boundText(v, 32));
      }
      if (boundedPeers.size > 0) base.peerStates = Object.fromEntries(boundedPeers);
    }
    if (s.sessionStats) {
      const boundedStats = new Map<string, FeedbackJsonScalar>();
      for (const [k, v] of Object.entries(s.sessionStats)) {
        if (boundedStats.size >= 16) break;
        boundedStats.set(boundText(k, 32), typeof v === 'string' ? boundText(v, 64) : v);
      }
      if (boundedStats.size > 0) base.sessionStats = Object.fromEntries(boundedStats);
    }
  }

  if (serializeContext(base) > FEEDBACK_CONTEXT_MAX_CHARS) delete base.sessionStats;
  if (serializeContext(base) > FEEDBACK_CONTEXT_MAX_CHARS) delete base.peerStates;
  if (serializeContext(base) > FEEDBACK_CONTEXT_MAX_CHARS) base.url = boundText(base.url, 128);
  return base;
}

export interface FormValues {
  readonly category: Category | null;
  readonly message: string;
  readonly email: string;
  readonly trap: string;
}

export interface FeedbackValidation {
  readonly valid: boolean;
  readonly honeypotTriggered: boolean;
  readonly reason: 'empty-message' | 'message-too-long' | 'email-too-long' | null;
}

export function validateFeedbackForm(form: FormValues): FeedbackValidation {
  const trimmedMsg = form.message.trim();
  const honeypotTriggered = form.trap.trim().length > 0;
  if (trimmedMsg.length === 0) return { valid: false, honeypotTriggered, reason: 'empty-message' };
  if (trimmedMsg.length > FEEDBACK_MESSAGE_MAX) return { valid: false, honeypotTriggered, reason: 'message-too-long' };
  if (form.email.trim().length > FEEDBACK_EMAIL_MAX)
    return { valid: false, honeypotTriggered, reason: 'email-too-long' };
  return { valid: true, honeypotTriggered, reason: null };
}

export interface FeedbackPayload {
  readonly category: Category;
  readonly message: string;
  readonly email: string | null;
  readonly company_fax: string;
  readonly page: FeedbackPage;
  readonly context: FeedbackContext;
}

export function feedbackPayload(form: FormValues, context: FeedbackContext): FeedbackPayload {
  return {
    category: form.category ?? 'general',
    message: form.message.trim().slice(0, FEEDBACK_MESSAGE_MAX),
    email: form.email.trim().slice(0, FEEDBACK_EMAIL_MAX) || null,
    company_fax: form.trap,
    page: context.page,
    context,
  };
}

export function submitToast(status: number | null, ok: boolean): string {
  if (ok) return 'Thanks for your feedback!';
  return status === 429 ? 'Please wait before submitting again' : 'Submission failed, please try again';
}

export function fabHidden(gameActive: boolean, setupActive: boolean, narrow: boolean): boolean {
  return gameActive || (setupActive && narrow);
}

export function promptInLobby(gamePage: boolean, setupActive: boolean): boolean {
  return gamePage && setupActive;
}

export function shouldShowIntroCallout(gamePage: boolean, seenFlag: string | null): boolean {
  return !gamePage && !seenFlag;
}

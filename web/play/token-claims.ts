export interface TokenClaims {
  readonly k: string;
  readonly room: string;
  readonly exp: number;
  readonly pid?: string;
}

const TOKEN_FORMAT_RE = /^([A-Za-z0-9_-]+)\.(?:[A-Za-z0-9_-]+|[a-f0-9]{64})$/;

/**
 * Unverified claims for display and expiry checks (supports both v2 base64url and legacy hex tokens).
 * Only the server authenticates the token.
 */
export function tokenClaims(token: string | null): TokenClaims | null {
  const body = token ? TOKEN_FORMAT_RE.exec(token)?.[1] : undefined;
  if (!body) return null;
  try {
    const padded = body.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (body.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof payload !== 'object' || payload === null) return null;
    const k =
      'k' in payload && typeof payload.k === 'string'
        ? payload.k
        : 'kind' in payload && typeof payload.kind === 'string'
          ? payload.kind
          : null;
    const room =
      'room' in payload && typeof payload.room === 'string'
        ? payload.room
        : 'roomId' in payload && typeof payload.roomId === 'string'
          ? payload.roomId
          : null;
    const exp =
      'exp' in payload && typeof payload.exp === 'number' && Number.isSafeInteger(payload.exp) ? payload.exp : null;
    if (!k || !room || exp === null) return null;
    const base: TokenClaims = { k, room, exp };
    return 'pid' in payload && typeof payload.pid === 'string' && payload.pid.length > 0
      ? { ...base, pid: payload.pid }
      : base;
  } catch {
    return null;
  }
}

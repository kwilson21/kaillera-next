export const ROOM_PASSWORD_PBKDF2_ITERATIONS = 60_000;
const SALT_BYTES = 16;
const DERIVED_BITS = 256;

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.byteLength; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export interface RoomPasswordDigest {
  readonly hashHex: string;
  readonly saltHex: string;
}

/** Hashes a room password with PBKDF2-SHA256 (`60_000` rounds) and a 16-byte random salt. */
export async function hashRoomPassword(password: string, explicitSaltHex?: string): Promise<RoomPasswordDigest> {
  const saltBytes = explicitSaltHex ? fromHex(explicitSaltHex) : null;
  const salt = saltBytes ?? crypto.getRandomValues(new Uint8Array(new ArrayBuffer(SALT_BYTES)));
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ROOM_PASSWORD_PBKDF2_ITERATIONS },
    keyMaterial,
    DERIVED_BITS,
  );
  return {
    hashHex: toHex(new Uint8Array(derived)),
    saltHex: toHex(salt),
  };
}

/** Constant-time password verification against a stored PBKDF2-SHA256 digest & salt. */
export async function verifyRoomPassword(password: string, expectedHashHex: string, saltHex: string): Promise<boolean> {
  const expected = fromHex(expectedHashHex);
  const salt = fromHex(saltHex);
  if (!expected || !salt || expected.byteLength !== DERIVED_BITS / 8) return false;
  const computed = await hashRoomPassword(password, saltHex);
  const actual = fromHex(computed.hashHex);
  if (!actual || actual.byteLength !== expected.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < expected.byteLength; i += 1) {
    diff |= actual[i]! ^ expected[i]!;
  }
  return diff === 0;
}

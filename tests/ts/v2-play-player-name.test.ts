import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { ClientWsMessageSchema, PlayerNameSchema } from '../../shared/protocol/room-schemas.ts';
import { sanitizeUserText } from '../../worker/src/auth/admin.ts';
import {
  DEFAULT_PLAYER_NAME,
  normalizePlayerName,
  PLAYER_NAME_MAX_LENGTH,
  shouldShowNameHint,
  validatePlayerName,
} from '../../web/play/player-name.ts';

const ADVERSARIAL_INPUTS: readonly (string | null | undefined)[] = [
  undefined,
  null,
  '',
  ' ',
  '\t\n\r   ',
  '\u0000\u0007\u001f\u007f\u009f',
  '\u061c\u200b\u200c\u200d\u200e\u200f\u202a\u202e\u2066\u2069\ufeff',
  '<><<>>',
  '  <script>Fox</script>  ',
  '  \uff1cscript\uff1eFox\uff1c/script\uff1e  ',
  'e\u200b\u0301',
  '  e\u200b\u0301\u200c\u0327  ',
  '  Ｆｏｘ\u061c\u202e\u0007  ',
  '  Player   One   Two  ',
  `${'a'.repeat(23)} b`,
  `${'a'.repeat(23)}   `,
  `${'a'.repeat(23)}😀`,
  `${'a'.repeat(22)}😀z`,
  `${'a'.repeat(23)}\ud83d`,
  '   \u200bPlayer\u202e   ',
  '🎮'.repeat(20),
  '   kazon   wilson   long   name   exceeding   24   chars   ',
];

function buildAdversarialPool(): string[] {
  const pool: string[] = [];
  for (const item of ADVERSARIAL_INPUTS) {
    if (typeof item === 'string') pool.push(item);
  }
  const alphabet = ['a', ' ', '\t', '\u200b', '\u202e', '<', '>', 'Ｆ', '😀', '1'];
  let state = 0x13579bdf;
  for (let i = 0; i < 200; i += 1) {
    const len = i % 40;
    let s = '';
    for (let j = 0; j < len; j += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      s += alphabet[state % alphabet.length]!;
    }
    pool.push(s);
  }
  return pool;
}

test('normalizePlayerName satisfies idempotence, non-empty fallback, max-length, and safety properties', () => {
  assert.equal(normalizePlayerName(null), DEFAULT_PLAYER_NAME);
  assert.equal(normalizePlayerName(undefined), DEFAULT_PLAYER_NAME);

  for (const input of buildAdversarialPool()) {
    const out = normalizePlayerName(input);
    // Property 1: never empty.
    assert.ok(out.length >= 1, `empty output for ${JSON.stringify(input)}`);
    // Property 2: respects PlayerNameSchema max length (24).
    assert.ok(out.length <= PLAYER_NAME_MAX_LENGTH, `length ${out.length} > 24 for ${JSON.stringify(out)}`);
    // Property 3: strictly idempotent even when whitespace/surrogates sit at index 23/24.
    assert.equal(
      normalizePlayerName(out),
      out,
      `not idempotent for ${JSON.stringify(input)} -> ${JSON.stringify(out)}`,
    );
    // Property 4: no leading/trailing spaces, no repeated whitespace, no angle brackets, no Cc/Cf/Cs chars.
    assert.equal(out, out.trim());
    assert.doesNotMatch(out, /\s{2,}/);
    assert.doesNotMatch(out, /[<>]/);
    assert.doesNotMatch(out, /[\p{Cc}\p{Cf}\p{Cs}]/u);
  }
});

test('normalizePlayerName matches worker sanitizeUserText on standard NFKC/bidi/control inputs', () => {
  const standardInputs = [
    '',
    '   ',
    'Player',
    '  Ｆｏｘ\u061c\u202e\u0007  ',
    'Agent 21',
    'abcdefghij1234567890wxyzEXTRA',
    '  Kazon\u0007  ',
  ];
  for (const s of standardInputs) {
    const expected = sanitizeUserText(s, PLAYER_NAME_MAX_LENGTH) || DEFAULT_PLAYER_NAME;
    assert.equal(normalizePlayerName(s), expected, `mismatch for ${JSON.stringify(s)}`);
  }
});

test('validatePlayerName and shouldShowNameHint match prod rules', () => {
  assert.deepEqual(validatePlayerName('   \u200b<>  '), { valid: false, normalized: 'Player', isDefault: true });
  assert.deepEqual(validatePlayerName('  player  '), { valid: true, normalized: 'player', isDefault: true });
  assert.deepEqual(validatePlayerName('  Kazon  '), { valid: true, normalized: 'Kazon', isDefault: false });

  assert.equal(shouldShowNameHint('Player'), true);
  assert.equal(shouldShowNameHint('  pLaYeR '), true);
  assert.equal(shouldShowNameHint('Kazon'), false);
  assert.equal(shouldShowNameHint(''), false);
  assert.equal(shouldShowNameHint(null), false);
});

test('player-name.ts is pure (zero DOM references, zero web/src imports)', () => {
  const src = readFileSync(new URL('../../web/play/player-name.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /web\/src\//);
  assert.doesNotMatch(src, /\b(document|window|navigator|HTMLElement)\b/);
});

test('normalizePlayerName outputs always satisfy shared worker PlayerNameSchema and join ClientWsMessageSchema', () => {
  for (const input of [null, undefined, ...buildAdversarialPool()]) {
    const out = normalizePlayerName(input);
    assert.equal(PlayerNameSchema.safeParse(out).success, true, `PlayerNameSchema rejected ${JSON.stringify(out)}`);
    const joinMsg = {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'pid-schema-check',
      name: out,
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
    };
    assert.equal(
      ClientWsMessageSchema.safeParse(joinMsg).success,
      true,
      `ClientWsMessageSchema rejected ${JSON.stringify(out)}`,
    );
  }
});

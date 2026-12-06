import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { spectatorLine } from '../../web/src/play/room-view.ts';
import {
  buildRosterView,
  formatSpectatorLine,
  MAX_ROSTER_SLOTS,
  type RosterPlayerInput,
  type RosterSpectatorInput,
} from '../../web/play/roster-view.ts';

function nextRand(state: { seed: number }): number {
  let x = state.seed | 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  state.seed = x;
  return (x >>> 0) / 0x1_0000_0000;
}

function randInt(state: { seed: number }, maxExclusive: number): number {
  return Math.floor(nextRand(state) * maxExclusive);
}

test('roster-view properties hold across randomized, overlapping, and out-of-range inputs', () => {
  const rng = { seed: 0x20261206 };
  const candidateIds = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'spec1', 'spec2', ''];

  for (let trial = 0; trial < 250; trial += 1) {
    const playerCount = randInt(rng, 7);
    const players: RosterPlayerInput[] = [];
    for (let i = 0; i < playerCount; i += 1) {
      const id = candidateIds[randInt(rng, candidateIds.length)]!;
      const slot = randInt(rng, 7) - 1; // intentionally includes -1, 4, 5 and collisions
      players.push({
        id,
        slot,
        name: id === '' ? 'Anon' : `User-${id}`,
        romReady: randInt(rng, 2) === 1,
        connected: randInt(rng, 2) === 1,
        inputType: randInt(rng, 2) === 1 ? 'gamepad' : 'keyboard',
        deviceType: randInt(rng, 2) === 1 ? 'mobile' : 'desktop',
      });
    }

    const specCount = randInt(rng, 6);
    const spectators: RosterSpectatorInput[] = [];
    for (let i = 0; i < specCount; i += 1) {
      const id = candidateIds[randInt(rng, candidateIds.length)]!;
      spectators.push({ id, name: id === '' ? 'AnonSpec' : `Spec-${id}` });
    }

    const ownerChoice = randInt(rng, candidateIds.length);
    const selfChoice = randInt(rng, candidateIds.length);
    const ownerId = ownerChoice === candidateIds.length - 1 ? null : candidateIds[ownerChoice]!;
    const selfId = selfChoice === candidateIds.length - 1 ? null : candidateIds[selfChoice]!;

    const view = buildRosterView({ players, spectators, ownerId, selfId });

    // Property 1: always 4 slots in order 0..3.
    assert.equal(view.slots.length, MAX_ROSTER_SLOTS);
    for (let i = 0; i < MAX_ROSTER_SLOTS; i += 1) {
      assert.equal(view.slots[i]?.slot, i);
    }

    // Property 2: each person appears at most once across slots + spectators.
    const seen = new Set<string>();
    let selfCount = 0;
    let hostCount = 0;
    let occupied = 0;
    let ready = 0;
    for (const slot of view.slots) {
      if (slot.occupied) {
        assert.ok(slot.id !== null && slot.id !== '');
        assert.equal(seen.has(slot.id), false, `duplicate person in slot: ${slot.id}`);
        seen.add(slot.id);
        occupied += 1;
        if (slot.romReady) ready += 1;
        if (slot.isSelf) selfCount += 1;
        if (slot.isHost) hostCount += 1;
      } else {
        assert.equal(slot.id, null);
        assert.equal(slot.isSelf, false);
        assert.equal(slot.isHost, false);
        assert.equal(slot.romReady, false);
      }
    }
    for (const spec of view.spectators) {
      assert.ok(spec.id !== '');
      assert.equal(seen.has(spec.id), false, `person duplicated across slot/spectator: ${spec.id}`);
      seen.add(spec.id);
      if (spec.isSelf) selfCount += 1;
      if (spec.isHost) hostCount += 1;
    }

    // Property 3: self marker appears at most once across slots + spectators.
    assert.ok(selfCount <= 1, `selfCount=${selfCount}`);
    if (selfId !== null && seen.has(selfId)) assert.equal(selfCount, 1);

    // Property 4: host badge appears exact once when owner is present (slot OR spectator), else 0.
    const ownerPresent = ownerId !== null && ownerId !== '' && seen.has(ownerId);
    assert.equal(hostCount, ownerPresent ? 1 : 0);

    // Property 5: counts match unique rendered entries.
    assert.equal(view.occupiedCount, occupied);
    assert.equal(view.readyCount, ready);
    assert.equal(view.spectatorCount, view.spectators.length);
    assert.equal(occupied + view.spectatorCount, seen.size);
  }
});

test('host badge moves cleanly to spectator list when owner releases slot and matches spectatorLine oracle', () => {
  const view = buildRosterView({
    players: [{ id: 'guest1', slot: 1, name: 'Agent 21', romReady: true }],
    spectators: [
      { id: 'owner1', name: 'Kazon' },
      { id: 'spec2', name: 'Watcher' },
    ],
    ownerId: 'owner1',
    selfId: 'owner1',
  });

  assert.equal(view.slots[0]?.occupied, false);
  assert.equal(view.slots[1]?.occupied, true);
  assert.equal(view.slots[1]?.isHost, false);
  assert.equal(view.slots[1]?.flair, true);
  assert.equal(view.spectators[0]?.isHost, true);
  assert.equal(view.spectators[0]?.isSelf, true);
  assert.equal(view.spectators[0]?.displayName, 'Kazon (host)');
  assert.equal(formatSpectatorLine(view.spectators), spectatorLine(['Kazon (host)', 'Watcher']));
  assert.equal(formatSpectatorLine([]), spectatorLine([]));
});

test('roster-view.ts is pure (zero DOM references, zero web/src imports)', () => {
  const src = readFileSync(new URL('../../web/play/roster-view.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /web\/src\//);
  assert.doesNotMatch(src, /\b(document|window|navigator|HTMLElement)\b/);
});

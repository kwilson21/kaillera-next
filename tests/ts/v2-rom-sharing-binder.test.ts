import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { bindRomSharingDom } from '../../web/play/rom-sharing-binder.ts';
import { IDLE } from '../../web/play/rom-transfer.ts';

class FakeElement extends EventTarget {
  hidden = false;
  disabled = false;
  checked = false;
  textContent: string | null = '';
  readonly classes = new Set<string>();
  readonly attrs = new Map<string, string>();
  readonly classList = {
    toggle: (token: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
  };
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
}

let savedInputDesc: PropertyDescriptor | undefined;
let patched = false;

afterEach(() => {
  if (!patched) return;
  if (savedInputDesc) Object.defineProperty(globalThis, 'HTMLInputElement', savedInputDesc);
  else Reflect.deleteProperty(globalThis, 'HTMLInputElement');
  patched = false;
});

function makeHarness() {
  if (!patched) {
    savedInputDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement');
    Object.defineProperty(globalThis, 'HTMLInputElement', { value: FakeElement, configurable: true, writable: true });
    patched = true;
  }
  const map = new Map<string, FakeElement>();
  for (const id of [
    PLAY_IDS.optRomSharing,
    PLAY_IDS.romSharingDisclaimer,
    PLAY_IDS.romSharingPrompt,
    PLAY_IDS.romAcceptBtn,
    PLAY_IDS.romTransferProgress,
    PLAY_IDS.romProgressBar,
    PLAY_IDS.romProgressText,
    PLAY_IDS.romTransferRetry,
    PLAY_IDS.romTransferCancel,
  ]) {
    map.set(id, new FakeElement());
  }
  // SAFETY: test double Document supplies getElementById only.
  const doc = Object.assign(Object.create(null), {
    getElementById: (id: string) => map.get(id) ?? null,
  }) satisfies object as Document;
  return { doc, map };
}

describe('Stage 7 rom-sharing-binder DOM contract', () => {
  it('binds controls via PLAY_IDS, enforces host/guest/spectator visibility, and uses CSS progress classes (zero style.*)', () => {
    const { doc, map } = makeHarness();
    const actions: string[] = [];
    const binder = bindRomSharingDom({
      doc,
      onSharingToggle: (en) => actions.push(`toggle:${en}`),
      onAccept: () => actions.push('accept'),
      onCancel: () => actions.push('cancel'),
      onRetry: () => actions.push('retry'),
    });

    // Host without ROM: sharing checkbox disabled and disclaimer hidden
    binder.render({
      isHost: true,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: false,
      sharingEnabled: false,
      receiver: IDLE,
    });
    assert.equal(map.get(PLAY_IDS.optRomSharing)?.disabled, true);
    assert.equal(map.get(PLAY_IDS.romSharingDisclaimer)?.hidden, true);

    // Spectator: prompt and progress remain hidden even when sharingEnabled is true
    binder.render({
      isHost: false,
      isSpectator: true,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: IDLE,
    });
    assert.equal(map.get(PLAY_IDS.romSharingPrompt)?.hidden, true);
    assert.equal(map.get(PLAY_IDS.romTransferProgress)?.hidden, true);

    // Guest needing ROM: sees prompt
    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: IDLE,
    });
    assert.equal(map.get(PLAY_IDS.romSharingPrompt)?.hidden, false);
    assert.equal(map.get(PLAY_IDS.romTransferProgress)?.hidden, true);
    map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));

    // Resuming with no header yet
    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: { phase: 'resuming', retries: 0, received: 0, header: null },
    });
    assert.equal(map.get(PLAY_IDS.romTransferProgress)?.hidden, false);
    assert.equal(map.get(PLAY_IDS.romProgressText)?.textContent, 'Waiting for ROM from host...');
    assert.equal(map.get(PLAY_IDS.romTransferRetry)?.hidden, true);

    // Mid-transfer receiving 50%
    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: {
        phase: 'receiving',
        retries: 0,
        received: 524_288,
        header: { size: 1_048_576, hash: 'a'.repeat(64), name: 'smash.z64' },
      },
    });
    assert.equal(map.get(PLAY_IDS.romProgressBar)?.classes.has('rom-progress-pct-50'), true);
    assert.equal(map.get(PLAY_IDS.romProgressBar)?.getAttribute('aria-valuenow'), '50');

    // Paused when host disables sharing: preserves progress visibility & paused message (not retrying)
    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: false,
      receiver: {
        phase: 'paused',
        retries: 1,
        received: 524_288,
        header: { size: 1_048_576, hash: 'a'.repeat(64), name: 'smash.z64' },
      },
    });
    assert.equal(map.get(PLAY_IDS.romSharingPrompt)?.hidden, true);
    assert.equal(map.get(PLAY_IDS.romTransferProgress)?.hidden, false);
    assert.equal(map.get(PLAY_IDS.romProgressBar)?.classes.has('rom-progress-pct-50'), true);
    assert.equal(map.get(PLAY_IDS.romProgressText)?.textContent, 'ROM transfer paused — 50% received');
    assert.equal(map.get(PLAY_IDS.romTransferRetry)?.hidden, true);

    // Paused while sharing active & retrying <= 3: shows retrying notice and keeps Retry hidden
    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: {
        phase: 'paused',
        retries: 2,
        received: 524_288,
        header: { size: 1_048_576, hash: 'a'.repeat(64), name: 'smash.z64' },
      },
    });
    assert.equal(map.get(PLAY_IDS.romTransferRetry)?.hidden, true);
    assert.match(map.get(PLAY_IDS.romProgressText)?.textContent ?? '', /retrying \(2\/3\)/);

    // Paused & stalledForUser shows Retry button
    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      stalledForUser: true,
      receiver: {
        phase: 'paused',
        retries: 4,
        received: 524_288,
        header: { size: 1_048_576, hash: 'a'.repeat(64), name: 'smash.z64' },
      },
    });
    assert.equal(map.get(PLAY_IDS.romTransferRetry)?.hidden, false);
    assert.match(map.get(PLAY_IDS.romProgressText)?.textContent ?? '', /50% received/);

    // statusOverride + NaN / overflow percent safely clamps bar classes and aria-valuenow to [0, 100]
    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      statusOverride: 'Custom ROM transfer status',
      receiver: {
        phase: 'receiving',
        retries: 0,
        received: Number.NaN,
        header: { size: 1_048_576, hash: 'a'.repeat(64), name: 'smash.z64' },
      },
    });
    assert.equal(map.get(PLAY_IDS.romProgressText)?.textContent, 'Custom ROM transfer status');
    assert.equal(map.get(PLAY_IDS.romProgressBar)?.classes.has('rom-progress-pct-0'), true);
    assert.equal(map.get(PLAY_IDS.romProgressBar)?.classes.has('rom-progress-pct-NaN'), false);
    assert.equal(map.get(PLAY_IDS.romProgressBar)?.getAttribute('aria-valuenow'), '0');

    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: {
        phase: 'receiving',
        retries: 0,
        received: 2_097_152,
        header: { size: 1_048_576, hash: 'a'.repeat(64), name: 'smash.z64' },
      },
    });
    assert.equal(map.get(PLAY_IDS.romProgressBar)?.classes.has('rom-progress-pct-100'), true);
    assert.equal(map.get(PLAY_IDS.romProgressBar)?.getAttribute('aria-valuenow'), '100');

    // Guest already has matching ROM: hides prompt and progress
    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: true,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: IDLE,
    });
    assert.equal(map.get(PLAY_IDS.romSharingPrompt)?.hidden, true);
    assert.equal(map.get(PLAY_IDS.romTransferProgress)?.hidden, true);

    // Host with ROM & sharing enabled
    binder.render({
      isHost: true,
      isSpectator: false,
      hasMatchingRom: true,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: IDLE,
    });
    assert.equal(map.get(PLAY_IDS.optRomSharing)?.disabled, false);
    assert.equal(map.get(PLAY_IDS.romSharingDisclaimer)?.hidden, false);

    // Streaming mode auto-disables #opt-rom-sharing even when host has ROM
    binder.render({
      isHost: true,
      isSpectator: false,
      hasMatchingRom: true,
      hostHasRom: true,
      sharingEnabled: true,
      isStreaming: true,
      receiver: IDLE,
    });
    assert.equal(map.get(PLAY_IDS.optRomSharing)?.disabled, true);
    assert.equal(map.get(PLAY_IDS.optRomSharing)?.checked, false);
    assert.equal(map.get(PLAY_IDS.romSharingDisclaimer)?.hidden, true);

    const opt = map.get(PLAY_IDS.optRomSharing)!;
    opt.checked = false;
    opt.dispatchEvent(new Event('change'));
    map.get(PLAY_IDS.romTransferCancel)?.dispatchEvent(new Event('click'));
    map.get(PLAY_IDS.romTransferRetry)?.dispatchEvent(new Event('click'));
    assert.deepEqual(actions, ['accept', 'toggle:false', 'cancel', 'retry']);

    // dispose detaches all listeners and makes subsequent render() a no-op
    binder.dispose();
    map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));
    map.get(PLAY_IDS.romTransferCancel)?.dispatchEvent(new Event('click'));
    map.get(PLAY_IDS.romTransferRetry)?.dispatchEvent(new Event('click'));
    opt.checked = true;
    opt.dispatchEvent(new Event('change'));
    binder.render({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: IDLE,
    });
    assert.equal(actions.length, 4);
    assert.equal(map.get(PLAY_IDS.romSharingPrompt)?.hidden, true);
  });
});

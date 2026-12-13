import { PLAY_IDS } from './play-ids.ts';
import {
  buildRosterView,
  formatSpectatorLine,
  MAX_ROSTER_SLOTS,
  type BuildRosterViewInput,
  type RosterView,
} from './roster-view.ts';
import { setShown, type VisibilityTarget } from './shell-binder.ts';

function isVisibilityEl(el: Element | null): el is Element & VisibilityTarget {
  return el !== null && 'hidden' in el;
}

export interface RosterBinderOptions {
  readonly doc: Document;
  readonly onClaimSlot?: ((slot: number) => void) | undefined;
}

export interface RosterBinderHandle {
  render(input: BuildRosterViewInput): RosterView;
  dispose(): void;
}

/** Binds `buildRosterView` output onto prod's 4 `.player-slot[data-slot="0..3"]` elements and `#spectator-list`. */
export function bindRosterDom(opts: RosterBinderOptions): RosterBinderHandle {
  const { doc, onClaimSlot } = opts;
  const playerList = doc.getElementById(PLAY_IDS.playerList);
  const spectatorList = doc.getElementById(PLAY_IDS.spectatorList);

  const slotEls: Array<Element | null> = [];
  const detach: Array<() => void> = [];
  for (let slot = 0; slot < MAX_ROSTER_SLOTS; slot += 1) {
    const slotEl = playerList?.querySelector(`.player-slot[data-slot="${slot}"]`) ?? null;
    slotEls.push(slotEl);
    const claimBtn = slotEl?.querySelector('.claim-slot-btn') ?? null;
    if (claimBtn && onClaimSlot) {
      const handleClaim = (): void => {
        onClaimSlot(slot);
      };
      claimBtn.addEventListener('click', handleClaim);
      detach.push(() => claimBtn.removeEventListener('click', handleClaim));
    }
  }

  return {
    render(input: BuildRosterViewInput): RosterView {
      const view = buildRosterView(input);
      for (const slotView of view.slots) {
        const slotEl = slotEls[slotView.slot] ?? null;
        if (!slotEl) continue;

        slotEl.classList?.toggle('occupied', slotView.occupied);
        slotEl.classList?.toggle('self', slotView.isSelf);
        slotEl.classList?.toggle('host', slotView.isHost);
        slotEl.classList?.toggle('flair', slotView.flair);

        const nameEl = slotEl.querySelector('.name');
        if (nameEl) {
          nameEl.textContent = slotView.displayName;
          nameEl.classList?.toggle('empty', !slotView.occupied);
          nameEl.classList?.toggle('self', slotView.isSelf);
          nameEl.classList?.toggle('host', slotView.isHost);
          nameEl.classList?.toggle('flair', slotView.flair);
        }

        const romEl = slotEl.querySelector('.rom-status');
        if (romEl) {
          romEl.classList?.toggle('ready', slotView.occupied && slotView.romReady);
          romEl.classList?.toggle('not-ready', slotView.occupied && !slotView.romReady);
          romEl.textContent = !slotView.occupied ? '' : slotView.romReady ? 'Ready' : 'No ROM';
        }

        const gamepadEl = slotEl.querySelector('.gamepad');
        if (gamepadEl) {
          gamepadEl.textContent = slotView.occupied ? (slotView.inputType === 'gamepad' ? 'GP' : 'KB') : '';
          gamepadEl.setAttribute?.('data-input', slotView.occupied ? slotView.inputType : '');
        }

        const deviceEl = slotEl.querySelector('.device');
        if (deviceEl) {
          deviceEl.textContent = slotView.occupied ? (slotView.deviceType === 'mobile' ? 'Mob' : 'Desk') : '';
          deviceEl.setAttribute?.('data-device', slotView.occupied ? slotView.deviceType : '');
        }

        const claimBtn = slotEl.querySelector('.claim-slot-btn');
        if (isVisibilityEl(claimBtn)) {
          setShown(claimBtn, Boolean(onClaimSlot) && (input.canClaim ?? true) && !slotView.occupied);
        }
      }

      if (spectatorList) {
        const line =
          view.spectators.length > 0
            ? formatSpectatorLine(view.spectators)
            : view.spectatorCount > 0
              ? `Watching: ${view.spectatorCount}`
              : '';
        spectatorList.textContent = line;
        setShown(spectatorList, view.spectators.length > 0 || view.spectatorCount > 0);
      }

      return view;
    },
    dispose(): void {
      for (const off of detach.splice(0)) off();
    },
  };
}

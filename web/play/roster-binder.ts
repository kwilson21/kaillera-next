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
  readonly onKick?: ((pid: string) => void) | undefined;
  readonly onBan?: ((pid: string) => void) | undefined;
}

export interface RosterBinderHandle {
  render(input: BuildRosterViewInput): RosterView;
  dispose(): void;
}

function makeModBtn(doc: Document, className: 'kick-btn' | 'ban-btn', label: string, onClick: () => void): HTMLElement {
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

/** Binds `buildRosterView` output onto prod's 4 `.player-slot[data-slot="0..3"]` elements and `#spectator-list`. */
export function bindRosterDom(opts: RosterBinderOptions): RosterBinderHandle {
  const { doc, onClaimSlot, onKick, onBan } = opts;
  const playerList = doc.getElementById(PLAY_IDS.playerList);
  const spectatorList = doc.getElementById(PLAY_IDS.spectatorList);
  const canModerate = Boolean(onKick || onBan) && typeof doc.createElement === 'function';

  const slotEls: Array<Element | null> = [];
  const modActionsEls: Array<HTMLElement | null> = [];
  const slotTargets: Array<string | null> = [];
  let lastSpecKey = '';
  const detach: Array<() => void> = [];
  for (let slot = 0; slot < MAX_ROSTER_SLOTS; slot += 1) {
    const slotEl = playerList?.querySelector(`.player-slot[data-slot="${slot}"]`) ?? null;
    slotEls.push(slotEl);
    slotTargets.push(null);
    const claimBtn = slotEl?.querySelector('.claim-slot-btn') ?? null;
    if (claimBtn && onClaimSlot) {
      const handleClaim = (): void => {
        onClaimSlot(slot);
      };
      claimBtn.addEventListener('click', handleClaim);
      detach.push(() => claimBtn.removeEventListener('click', handleClaim));
    }
    let actionsEl: HTMLElement | null = null;
    if (slotEl && canModerate && typeof slotEl.append === 'function') {
      actionsEl = doc.createElement('span');
      actionsEl.className = 'slot-mod-actions';
      setShown(actionsEl, false);
      if (onKick) {
        const kickBtn = makeModBtn(doc, 'kick-btn', 'Kick', () => {
          const pid = slotTargets[slot];
          if (pid) onKick(pid);
        });
        actionsEl.append(kickBtn);
      }
      if (onBan) {
        const banBtn = makeModBtn(doc, 'ban-btn', 'Ban', () => {
          const pid = slotTargets[slot];
          if (pid) onBan(pid);
        });
        actionsEl.append(banBtn);
      }
      slotEl.append(actionsEl);
      const removed = actionsEl;
      detach.push(() => removed.remove());
    }
    modActionsEls.push(actionsEl);
  }

  return {
    render(input: BuildRosterViewInput): RosterView {
      const view = buildRosterView(input);
      const isLocalHost = Boolean(input.ownerId && input.selfId && input.ownerId === input.selfId);
      for (const slotView of view.slots) {
        slotTargets[slotView.slot] = slotView.id;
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
          const isPad = slotView.inputType === 'gamepad';
          const label = slotView.occupied ? (isPad ? 'Gamepad' : 'Keyboard') : '';
          gamepadEl.textContent = slotView.occupied ? (isPad ? '\uD83C\uDFAE' : '\u2328\uFE0F') : '';
          gamepadEl.setAttribute?.('data-input', slotView.occupied ? slotView.inputType : '');
          gamepadEl.setAttribute?.('title', label);
          gamepadEl.setAttribute?.('aria-label', label);
          if (slotView.occupied) gamepadEl.removeAttribute?.('aria-hidden');
          else gamepadEl.setAttribute?.('aria-hidden', 'true');
        }

        const deviceEl = slotEl.querySelector('.device');
        if (deviceEl) {
          const isMob = slotView.deviceType === 'mobile';
          const label = slotView.occupied ? (isMob ? 'Mobile' : 'Desktop') : '';
          deviceEl.textContent = slotView.occupied ? (isMob ? '\uD83D\uDCF1' : '\uD83D\uDDA5\uFE0F') : '';
          deviceEl.setAttribute?.('data-device', slotView.occupied ? slotView.deviceType : '');
          deviceEl.setAttribute?.('title', label);
          deviceEl.setAttribute?.('aria-label', label);
          if (slotView.occupied) deviceEl.removeAttribute?.('aria-hidden');
          else deviceEl.setAttribute?.('aria-hidden', 'true');
        }

        const claimBtn = slotEl.querySelector('.claim-slot-btn');
        if (isVisibilityEl(claimBtn)) {
          setShown(claimBtn, Boolean(onClaimSlot) && (input.canClaim ?? true) && !slotView.occupied);
        }
        const actionsEl = modActionsEls[slotView.slot];
        if (actionsEl) {
          const showMod = isLocalHost && slotView.occupied && !slotView.isSelf && slotView.id !== null;
          setShown(actionsEl, showMod);
          if (showMod) {
            actionsEl.querySelector('.kick-btn')?.setAttribute('aria-label', `Kick ${slotView.displayName}`);
            actionsEl.querySelector('.ban-btn')?.setAttribute('aria-label', `Ban ${slotView.displayName}`);
          }
        }
      }

      if (spectatorList) {
        if (
          isLocalHost &&
          canModerate &&
          view.spectators.length > 0 &&
          typeof spectatorList.replaceChildren === 'function'
        ) {
          const nextKey = view.spectators.map((s) => `${s.id}:${s.displayName}:${s.isSelf ? 1 : 0}`).join('\u0000');
          if (nextKey !== lastSpecKey) {
            lastSpecKey = nextKey;
            const prefix = doc.createElement('span');
            prefix.textContent = 'Watching: ';
            const nodes: Array<HTMLElement> = [prefix];
            for (let idx = 0; idx < view.spectators.length; idx += 1) {
              const spec = view.spectators[idx]!;
              const item = doc.createElement('span');
              item.className = 'spectator-item';
              const label = doc.createElement('span');
              label.className = 'spectator-name';
              label.textContent = idx < view.spectators.length - 1 ? `${spec.displayName}, ` : spec.displayName;
              item.append(label);
              if (!spec.isSelf) {
                if (onKick) {
                  const btn = makeModBtn(doc, 'kick-btn', 'Kick', () => onKick(spec.id));
                  btn.setAttribute('aria-label', `Kick ${spec.displayName}`);
                  item.append(btn);
                }
                if (onBan) {
                  const btn = makeModBtn(doc, 'ban-btn', 'Ban', () => onBan(spec.id));
                  btn.setAttribute('aria-label', `Ban ${spec.displayName}`);
                  item.append(btn);
                }
              }
              nodes.push(item);
            }
            spectatorList.replaceChildren(...nodes);
          }
          setShown(spectatorList, true);
        } else {
          lastSpecKey = '';
          const line =
            view.spectators.length > 0
              ? formatSpectatorLine(view.spectators)
              : view.spectatorCount > 0
                ? `Watching: ${view.spectatorCount}`
                : '';
          spectatorList.textContent = line;
          setShown(spectatorList, view.spectators.length > 0 || view.spectatorCount > 0);
        }
      }

      return view;
    },
    dispose(): void {
      for (const off of detach.splice(0)) off();
    },
  };
}

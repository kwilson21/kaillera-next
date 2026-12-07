import { PLAY_IDS } from './play-ids.ts';
import { normalizePlayerName, shouldShowNameHint, validatePlayerName } from './player-name.ts';
import { setShown, type VisibilityTarget } from './shell-binder.ts';

interface ValueElement extends Element {
  value: string;
  readOnly?: boolean;
}

function isValueElement(el: Element | null): el is ValueElement {
  if (el === null) return false;
  if (typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement) return true;
  return 'value' in el && typeof el.value === 'string';
}

function isVisibilityTarget(el: Element | null): el is Element & VisibilityTarget {
  return el !== null && 'hidden' in el;
}

export interface PlayerNameBinderOptions {
  readonly doc: Document;
  readonly initialName?: string | null | undefined;
  readonly onNameCommit?: ((normalizedName: string) => void) | undefined;
}

export interface PlayerNameBinderHandle {
  getNormalizedName(): string;
  commitName(): string;
  dispose(): void;
}

/** Binds `#player-name-input` normalization (`normalizePlayerName`) and `#name-hint` visibility via `setShown`. */
export function bindPlayerNameDom(opts: PlayerNameBinderOptions): PlayerNameBinderHandle {
  const { doc, initialName, onNameCommit } = opts;
  const rawInput = doc.getElementById(PLAY_IDS.playerNameInput);
  const input = isValueElement(rawInput) ? rawInput : null;
  const rawHint = doc.getElementById(PLAY_IDS.nameHint);
  const nameHint = isVisibilityTarget(rawHint) ? rawHint : null;

  let currentNormalized = normalizePlayerName(initialName ?? input?.value);
  const syncHint = (valueForHint: string): void => {
    setShown(nameHint, shouldShowNameHint(valueForHint));
  };

  if (input) {
    input.value = currentNormalized;
    input.readOnly = !onNameCommit;
  }
  syncHint(currentNormalized);

  const onInput = (): void => {
    const validation = validatePlayerName(input?.value ?? '');
    syncHint(validation.normalized);
  };

  const commitName = (): string => {
    const normalized = normalizePlayerName(input?.value ?? currentNormalized);
    currentNormalized = normalized;
    if (input) input.value = normalized;
    syncHint(normalized);
    onNameCommit?.(normalized);
    return normalized;
  };

  const onKeyDown = (ev: Event): void => {
    if ('key' in ev && ev.key === 'Enter') commitName();
  };

  if (onNameCommit) {
    input?.addEventListener('input', onInput);
    input?.addEventListener('change', commitName);
    input?.addEventListener('blur', commitName);
    input?.addEventListener('keydown', onKeyDown);
  }

  return {
    getNormalizedName: () => normalizePlayerName(input?.value ?? currentNormalized),
    commitName,
    dispose(): void {
      input?.removeEventListener('input', onInput);
      input?.removeEventListener('change', commitName);
      input?.removeEventListener('blur', commitName);
      input?.removeEventListener('keydown', onKeyDown);
    },
  };
}

import { PLAY_IDS } from './play-ids.ts';
import { setShown } from './shell-binder.ts';

const pwKey = (roomId: string): string => `kn-room-pw:${roomId}`;

export function readRoomPassword(roomId: string): string | undefined {
  if (!roomId) return undefined;
  try {
    const val = globalThis.sessionStorage?.getItem(pwKey(roomId));
    return val && val.length > 0 ? val : undefined;
  } catch {
    return undefined;
  }
}

export function writeRoomPassword(roomId: string, password: string | undefined): void {
  if (!roomId) return;
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return;
    if (password && password.length > 0) storage.setItem(pwKey(roomId), password);
    else storage.removeItem(pwKey(roomId));
  } catch {
    // Storage blocked
  }
}

/**
 * Prompts the player for a room password using a native `<dialog>` created via DOM APIs (zero `innerHTML`,
 * zero `window.*`) and falls back gracefully in non-browser/mock DOM environments.
 */
export function promptRoomPassword(
  doc: Document,
  message: string,
  onSubmit: (password: string) => void,
  onCancel: () => void,
): void {
  const host = doc.body ?? doc.documentElement;
  if (!host || typeof doc.createElement !== 'function') {
    onCancel();
    return;
  }
  const existing = doc.getElementById('kn-password-dialog');
  if (existing) existing.remove();

  const dlg = doc.createElement('dialog');
  dlg.id = 'kn-password-dialog';
  dlg.className = 'kn-password-dialog';
  dlg.setAttribute('aria-label', 'Room password required');

  const form = doc.createElement('form');
  form.method = 'dialog';
  const title = doc.createElement('h2');
  title.textContent = 'Password Required';
  const hint = doc.createElement('p');
  hint.textContent = message;
  const input = doc.createElement('input');
  input.type = 'password';
  input.maxLength = 128;
  input.autocomplete = 'current-password';
  input.placeholder = 'Enter room password';
  input.required = true;
  const actions = doc.createElement('div');
  const submitBtn = doc.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.textContent = 'Join Room';
  const cancelBtn = doc.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Back to Lobby';
  actions.append(cancelBtn, submitBtn);
  form.append(title, hint, input, actions);
  dlg.append(form);
  host.append(dlg);

  const finish = (pw: string | null): void => {
    dlg.remove();
    if (pw) onSubmit(pw);
    else onCancel();
  };
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const val = input.value;
    if (val.length === 0 || val.length > 128) {
      hint.textContent = 'Password must be between 1 and 128 characters.';
      return;
    }
    finish(val);
  });
  cancelBtn.addEventListener('click', () => finish(null));
  dlg.addEventListener('cancel', (ev) => {
    ev.preventDefault();
    finish(null);
  });
  if ('showModal' in dlg && typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', 'true');
  if (typeof input.focus === 'function') input.focus();
}

export interface HostPasswordControlOptions {
  readonly doc: Document;
  readonly onSetPassword: (password: string) => void;
  readonly onClearPassword: () => void;
}

export interface HostPasswordControlHandle {
  sync(hasPassword: boolean): void;
  dispose(): void;
}

/** Mounts host live room-password controls dynamically inside `#host-controls` (no HTML edits, zero `innerHTML`). */
export function mountHostPasswordControl(opts: HostPasswordControlOptions): HostPasswordControlHandle {
  const { doc, onSetPassword, onClearPassword } = opts;
  const hostControls = doc.getElementById(PLAY_IDS.hostControls);
  if (!hostControls || typeof doc.createElement !== 'function') {
    return { sync() {}, dispose() {} };
  }
  doc.getElementById('kn-host-password-row')?.remove();

  const row = doc.createElement('div');
  row.id = 'kn-host-password-row';
  row.className = 'host-options-row kn-host-password-row';

  const status = doc.createElement('span');
  status.id = 'kn-host-password-status';
  status.textContent = 'No room password';

  const input = doc.createElement('input');
  input.id = 'kn-host-password-input';
  input.className = 'kn-host-password-input';
  input.type = 'password';
  input.maxLength = 128;
  input.autocomplete = 'new-password';
  input.placeholder = 'Set room password';
  input.setAttribute('aria-label', 'Room password');

  const setBtn = doc.createElement('button');
  setBtn.id = 'kn-host-password-set';
  setBtn.className = 'kn-host-password-btn';
  setBtn.type = 'button';
  setBtn.textContent = 'Set password';

  const clearBtn = doc.createElement('button');
  clearBtn.id = 'kn-host-password-clear';
  clearBtn.className = 'kn-host-password-btn';
  clearBtn.type = 'button';
  clearBtn.textContent = 'Remove';
  setShown(clearBtn, false);

  row.append(status, input, setBtn, clearBtn);
  let anchor: Element | null = doc.getElementById(PLAY_IDS.optListed);
  while (anchor && anchor.parentElement !== hostControls) anchor = anchor.parentElement;
  if (anchor && anchor.parentElement === hostControls && typeof hostControls.insertBefore === 'function') {
    hostControls.insertBefore(row, anchor.nextSibling);
  } else {
    hostControls.append(row);
  }

  const submit = (): void => {
    const val = input.value;
    if (val.length === 0 || val.length > 128) return;
    onSetPassword(val);
    input.value = '';
  };
  const onClear = (): void => {
    onClearPassword();
    input.value = '';
  };
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submit();
    }
  };
  setBtn.addEventListener('click', submit);
  clearBtn.addEventListener('click', onClear);
  input.addEventListener('keydown', onKeyDown);

  return {
    sync(hasPassword: boolean): void {
      status.textContent = hasPassword ? 'Password protected (room unlisted)' : 'No room password';
      setBtn.textContent = hasPassword ? 'Update password' : 'Set password';
      setShown(clearBtn, hasPassword);
    },
    dispose(): void {
      setBtn.removeEventListener('click', submit);
      clearBtn.removeEventListener('click', onClear);
      input.removeEventListener('keydown', onKeyDown);
      row.remove();
    },
  };
}

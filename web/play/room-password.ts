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

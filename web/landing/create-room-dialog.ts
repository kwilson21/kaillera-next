import type { LandingDocument, LandingEl } from './landing-io.ts';

export interface CreateRoomChoice {
  readonly password?: string | undefined;
  readonly listed: boolean;
}

export interface CreateRoomDialogOptions {
  readonly onSubmit: (choice: CreateRoomChoice) => void;
  readonly onCancel: () => void;
}

const DIALOG_ID = 'kn-create-room-dialog';

/**
 * Opens a CSP-clean `<dialog>` asking for an optional room password and front-page listing choice
 * before creating a room (zero `innerHTML`, zero `.style.`, zero `window.*`).
 */
export function openCreateRoomDialog(doc: LandingDocument, opts: CreateRoomDialogOptions): () => void {
  const host = doc.body;
  if (!host) {
    opts.onCancel();
    return () => {};
  }
  doc.getElementById(DIALOG_ID)?.remove();

  const dlg = doc.createElement('dialog');
  dlg.setAttribute('id', DIALOG_ID);
  dlg.className = 'kn-create-room-dialog';
  dlg.setAttribute('aria-label', 'Create a room');

  const form = doc.createElement('form');
  form.setAttribute('method', 'dialog');

  const title = doc.createElement('h2');
  title.textContent = 'Create a Room';

  const hint = doc.createElement('p');
  hint.textContent = 'Leave blank for an open room. Adding a password automatically unlists the room.';

  const pwLabel = doc.createElement('label');
  pwLabel.className = 'kn-cr-field';
  const pwLabelText = doc.createElement('span');
  pwLabelText.textContent = 'Room password (optional)';
  const pwInput = doc.createElement('input');
  pwInput.type = 'password';
  pwInput.maxLength = 128;
  pwInput.autocomplete = 'new-password';
  pwInput.placeholder = 'Optional room password';
  pwInput.setAttribute('aria-label', 'Room password');
  pwLabel.append(pwLabelText, pwInput);

  const listedLabel = doc.createElement('label');
  listedLabel.className = 'kn-cr-check';
  const listedInput = doc.createElement('input');
  listedInput.type = 'checkbox';
  listedInput.checked = true;
  listedInput.setAttribute('aria-label', 'List this room on the front page');
  const listedText = doc.createElement('span');
  listedText.textContent = 'List this room on the front page';
  listedLabel.append(listedInput, listedText);

  const actions = doc.createElement('div');
  actions.className = 'kn-cr-actions';
  const cancelBtn = doc.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'kn-cr-cancel';
  cancelBtn.textContent = 'Cancel';
  const submitBtn = doc.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'kn-cr-submit';
  submitBtn.textContent = 'Create Room';
  actions.append(cancelBtn, submitBtn);

  form.append(title, hint, pwLabel, listedLabel, actions);
  dlg.append(form);
  host.append(dlg);

  let closed = false;
  let prevListed = true;
  const syncListing = (): void => {
    const hasPw = (pwInput.value ?? '').length > 0;
    if (hasPw) {
      if (!listedInput.disabled) prevListed = Boolean(listedInput.checked);
      listedInput.checked = false;
      listedInput.disabled = true;
    } else {
      if (listedInput.disabled) listedInput.checked = prevListed;
      listedInput.disabled = false;
    }
  };

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    dlg.close?.();
    dlg.remove();
  };

  const cancel = (): void => {
    if (closed) return;
    cleanup();
    opts.onCancel();
  };

  const submit = (): void => {
    if (closed) return;
    const rawPw = pwInput.value ?? '';
    if (rawPw.length > 128) {
      hint.textContent = 'Password must be 128 characters or fewer.';
      return;
    }
    const password = rawPw.length > 0 ? rawPw : undefined;
    const listed = password !== undefined ? false : Boolean(listedInput.checked);
    cleanup();
    opts.onSubmit(password !== undefined ? { password, listed } : { listed });
  };

  pwInput.addEventListener('input', syncListing);
  listedInput.addEventListener('change', () => {
    if (!listedInput.disabled) prevListed = Boolean(listedInput.checked);
  });
  form.addEventListener('submit', (ev) => {
    ev.preventDefault?.();
    submit();
  });
  cancelBtn.addEventListener('click', cancel);
  dlg.addEventListener('cancel', (ev) => {
    ev.preventDefault?.();
    cancel();
  });

  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', 'true');
  pwInput.focus?.();

  return cleanup;
}

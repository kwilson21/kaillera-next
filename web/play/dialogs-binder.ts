import { PLAY_IDS } from './play-ids.ts';
import type { ShellDialog } from './shell-machine.ts';

export type HostLeaveChoice = 'stay' | 'leave';
export type HostReturnChoice = 'host' | 'guest' | 'back';
export type TrainingConsentChoice = 'share' | 'decline';

export interface DialogsBinderOptions {
  readonly doc: Document;
  readonly onCloseDialog?: () => void;
  readonly onHostLeaveChoice?: (choice: HostLeaveChoice) => void;
  readonly onHostReturnChoice?: (choice: HostReturnChoice) => void;
  readonly onTrainingConsentChoice?: (choice: TrainingConsentChoice) => void;
}

export interface DialogsBinderHandle {
  syncFromShell(dialog: ShellDialog): void;
  openDialog(dialog: Exclude<ShellDialog, 'none'>): void;
  closeAll(): void;
  dispose(): void;
}

/** Binds native `<dialog>` modals strictly via `.showModal()`, Escape (`cancel`), and form/action close events (no backdrop dismiss). */
export function createDialogsBinder(opts: DialogsBinderOptions): DialogsBinderHandle {
  const { doc } = opts;
  let disposed = false;
  const pendingSilentCloses = new Set<HTMLDialogElement>();
  const resolveDialog = (id: string): HTMLDialogElement | null => {
    const el = doc.getElementById(id);
    return el && typeof HTMLDialogElement !== 'undefined' && el instanceof HTMLDialogElement ? el : null;
  };
  const dialogByKey = new Map<Exclude<ShellDialog, 'none'>, HTMLDialogElement | null>([
    [PLAY_IDS.hostLeaveDialog, resolveDialog(PLAY_IDS.hostLeaveDialog)],
    [PLAY_IDS.hostReturnDialog, resolveDialog(PLAY_IDS.hostReturnDialog)],
    [PLAY_IDS.trainingConsentDialog, resolveDialog(PLAY_IDS.trainingConsentDialog)],
  ]);
  const cleanups: Array<() => void> = [];

  for (const [key, dialog] of dialogByKey) {
    if (!dialog) continue;
    if (!dialog.getAttribute('aria-labelledby')) {
      const heading = dialog.querySelector('h1, h2, h3');
      if (heading?.id) dialog.setAttribute('aria-labelledby', heading.id);
    }
    const onCancel = (): void => {
      if (!disposed) dialog.returnValue = '';
    };
    const onClose = (): void => {
      if (disposed || pendingSilentCloses.delete(dialog)) return;
      const result = dialog.returnValue;
      dialog.returnValue = '';
      opts.onCloseDialog?.();
      if (key === PLAY_IDS.hostLeaveDialog) opts.onHostLeaveChoice?.(result === 'leave' ? 'leave' : 'stay');
      else if (key === PLAY_IDS.hostReturnDialog) {
        opts.onHostReturnChoice?.(result === 'host' ? 'host' : result === 'guest' ? 'guest' : 'back');
      } else opts.onTrainingConsentChoice?.(result === 'share' ? 'share' : 'decline');
    };
    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('close', onClose);
    cleanups.push(() => {
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onClose);
    });
  }

  const confirmLeaveBtn = doc.getElementById(PLAY_IDS.confirmHostLeave);
  const hostLeaveDialog = dialogByKey.get(PLAY_IDS.hostLeaveDialog) ?? null;
  if (confirmLeaveBtn && hostLeaveDialog) {
    const onConfirmLeave = (): void => {
      if (!disposed && hostLeaveDialog.open) hostLeaveDialog.close('leave');
    };
    confirmLeaveBtn.addEventListener('click', onConfirmLeave);
    cleanups.push(() => confirmLeaveBtn.removeEventListener('click', onConfirmLeave));
  }

  const silentClose = (dialog: HTMLDialogElement): void => {
    if (!dialog.open) return;
    dialog.returnValue = '';
    pendingSilentCloses.add(dialog);
    dialog.close();
  };
  const closeAll = (): void => {
    for (const dialog of dialogByKey.values()) if (dialog?.open) silentClose(dialog);
  };
  const openDialog = (target: Exclude<ShellDialog, 'none'>): void => {
    if (disposed) return;
    for (const [key, dialog] of dialogByKey) if (key !== target && dialog?.open) silentClose(dialog);
    const next = dialogByKey.get(target);
    if (next && !next.open) {
      next.returnValue = '';
      next.showModal();
    }
  };

  return {
    syncFromShell: (dialog: ShellDialog): void => (dialog === 'none' ? closeAll() : openDialog(dialog)),
    openDialog,
    closeAll,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      closeAll();
      pendingSilentCloses.clear();
      for (const cleanup of cleanups) cleanup();
    },
  };
}

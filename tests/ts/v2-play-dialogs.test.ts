import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import {
  createDialogsBinder,
  type HostLeaveChoice,
  type HostReturnChoice,
  type TrainingConsentChoice,
} from '../../web/play/dialogs-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';

class CountedTarget extends EventTarget {
  listenerCount = 0;
  override addEventListener(type: string, fn: EventListenerOrEventListenerObject | null): void {
    this.listenerCount += 1;
    super.addEventListener(type, fn);
  }
  override removeEventListener(type: string, fn: EventListenerOrEventListenerObject | null): void {
    this.listenerCount -= 1;
    super.removeEventListener(type, fn);
  }
}

class FakeDialogElement extends CountedTarget {
  id = '';
  returnValue = '';
  showModalCalls = 0;
  showCalls = 0;
  directOpenAssigns = 0;
  headingId: string | null = null;
  asyncClose = false;
  private isOpen = false;
  private readonly attrs = new Map<string, string>();
  get open(): boolean {
    return this.isOpen;
  }
  set open(val: boolean) {
    this.directOpenAssigns += 1;
    this.isOpen = val;
  }
  getAttribute = (name: string): string | null => this.attrs.get(name) ?? null;
  setAttribute = (name: string, value: string): void => {
    this.attrs.set(name, value);
  };
  querySelector = (): { id: string } | null => (this.headingId ? { id: this.headingId } : null);
  show(): void {
    this.showCalls += 1;
    this.isOpen = true;
  }
  showModal(): void {
    this.showModalCalls += 1;
    this.isOpen = true;
  }
  close(returnVal?: string): void {
    if (!this.isOpen) return;
    if (returnVal !== undefined) this.returnValue = returnVal;
    this.isOpen = false;
    const fire = (): void => {
      this.dispatchEvent(new Event('close'));
    };
    if (this.asyncClose) queueMicrotask(fire);
    else fire();
  }
}

class FakeMouseEvent extends Event {
  readonly clientX: number;
  readonly clientY: number;
  constructor(type: string, x: number, y: number) {
    super(type, { bubbles: true, cancelable: true });
    this.clientX = x;
    this.clientY = y;
  }
}

let savedDialogDesc: PropertyDescriptor | undefined;
let savedMouseDesc: PropertyDescriptor | undefined;
let installed = false;
afterEach(() => {
  if (!installed) return;
  if (savedDialogDesc) Object.defineProperty(globalThis, 'HTMLDialogElement', savedDialogDesc);
  else Reflect.deleteProperty(globalThis, 'HTMLDialogElement');
  if (savedMouseDesc) Object.defineProperty(globalThis, 'MouseEvent', savedMouseDesc);
  else Reflect.deleteProperty(globalThis, 'MouseEvent');
  installed = false;
});

interface DialogsHarness {
  readonly doc: Document;
  readonly hostLeave: FakeDialogElement;
  readonly hostReturn: FakeDialogElement;
  readonly trainingConsent: FakeDialogElement;
  readonly confirmHostLeaveBtn: CountedTarget;
}

function makeHarness(): DialogsHarness {
  if (!installed) {
    savedDialogDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLDialogElement');
    savedMouseDesc = Object.getOwnPropertyDescriptor(globalThis, 'MouseEvent');
    Object.defineProperty(globalThis, 'HTMLDialogElement', {
      value: FakeDialogElement,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'MouseEvent', { value: FakeMouseEvent, configurable: true, writable: true });
    installed = true;
  }
  const hostLeave = Object.assign(new FakeDialogElement(), { id: PLAY_IDS.hostLeaveDialog, headingId: 'leave-title' });
  const hostReturn = Object.assign(new FakeDialogElement(), { id: PLAY_IDS.hostReturnDialog });
  hostReturn.setAttribute('aria-labelledby', 'return-title');
  const trainingConsent = Object.assign(new FakeDialogElement(), { id: PLAY_IDS.trainingConsentDialog });
  trainingConsent.setAttribute('aria-labelledby', 'consent-title');
  const confirmHostLeaveBtn = new CountedTarget();
  const map = new Map<string, CountedTarget>([
    [PLAY_IDS.hostLeaveDialog, hostLeave],
    [PLAY_IDS.hostReturnDialog, hostReturn],
    [PLAY_IDS.trainingConsentDialog, trainingConsent],
    [PLAY_IDS.confirmHostLeave, confirmHostLeaveBtn],
  ]);
  // SAFETY: fake Document provides getElementById for native HTMLDialogElement binder tests.
  const doc = Object.assign(Object.create(null), {
    getElementById: (id: string) => map.get(id) ?? null,
  }) satisfies object as Document;
  return { doc, hostLeave, hostReturn, trainingConsent, confirmHostLeaveBtn };
}

test('DialogsBinder opens strictly via showModal(), handles Escape/backdrop/actions, and cleans up on dispose()', () => {
  const h = makeHarness();
  let closeEvents = 0;
  const leaveChoices: HostLeaveChoice[] = [];
  const returnChoices: HostReturnChoice[] = [];
  const consentChoices: TrainingConsentChoice[] = [];
  const binder = createDialogsBinder({
    doc: h.doc,
    onCloseDialog: () => {
      closeEvents += 1;
    },
    onHostLeaveChoice: (c) => leaveChoices.push(c),
    onHostReturnChoice: (c) => returnChoices.push(c),
    onTrainingConsentChoice: (c) => consentChoices.push(c),
  });

  assert.equal(h.hostLeave.getAttribute('aria-labelledby'), 'leave-title');
  assert.deepEqual([h.hostLeave.getAttribute('role'), h.hostLeave.getAttribute('aria-modal')], [null, null]);

  binder.syncFromShell(PLAY_IDS.hostLeaveDialog);
  assert.deepEqual(
    [h.hostLeave.open, h.hostLeave.showModalCalls, h.hostLeave.showCalls, h.hostLeave.directOpenAssigns],
    [true, 1, 0, 0],
  );
  h.confirmHostLeaveBtn.dispatchEvent(new FakeMouseEvent('click', 150, 150));
  assert.deepEqual([h.hostLeave.open, closeEvents, leaveChoices], [false, 1, ['leave']]);

  binder.syncFromShell(PLAY_IDS.trainingConsentDialog);
  assert.deepEqual([h.trainingConsent.showModalCalls, h.trainingConsent.showCalls], [1, 0]);
  h.trainingConsent.close('share');
  assert.deepEqual([closeEvents, consentChoices], [2, ['share']]);

  const expectedEscapes = [
    [PLAY_IDS.hostLeaveDialog, h.hostLeave, 'stay', leaveChoices],
    [PLAY_IDS.hostReturnDialog, h.hostReturn, 'back', returnChoices],
    [PLAY_IDS.trainingConsentDialog, h.trainingConsent, 'decline', consentChoices],
  ] as const;
  for (const [id, dialog, expectedChoice, log] of expectedEscapes) {
    binder.openDialog(id);
    // Backdrop outside-click must NOT close any of the 3 dialogs (matches prod native showModal parity).
    const outsideClick = new FakeMouseEvent('click', 50, 50);
    Object.defineProperty(outsideClick, 'target', { value: dialog });
    dialog.dispatchEvent(outsideClick);
    assert.equal(dialog.open, true, `${id} stays open on backdrop outside-click`);

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    dialog.close();
    assert.equal(dialog.open, false);
    assert.equal(log.at(-1), expectedChoice);
  }
  assert.deepEqual(
    [closeEvents, leaveChoices, returnChoices, consentChoices],
    [5, ['leave', 'stay'], ['back'], ['share', 'decline']],
  );

  binder.openDialog(PLAY_IDS.trainingConsentDialog);
  binder.dispose();
  assert.equal(h.trainingConsent.open, false);
  assert.equal(closeEvents, 5);
  assert.deepEqual([h.hostLeave.listenerCount, h.confirmHostLeaveBtn.listenerCount], [0, 0]);
});

test('DialogsBinder suppresses async microtask close events during syncFromShell("none") and switching', async () => {
  const h = makeHarness();
  h.hostLeave.asyncClose = h.trainingConsent.asyncClose = true;
  let closeEvents = 0;
  const leaveChoices: HostLeaveChoice[] = [];
  const consentChoices: TrainingConsentChoice[] = [];
  const binder = createDialogsBinder({
    doc: h.doc,
    onCloseDialog: () => {
      closeEvents += 1;
    },
    onHostLeaveChoice: (c) => leaveChoices.push(c),
    onTrainingConsentChoice: (c) => consentChoices.push(c),
  });
  binder.syncFromShell(PLAY_IDS.hostLeaveDialog);
  binder.syncFromShell(PLAY_IDS.trainingConsentDialog);
  const flush = (): Promise<void> => new Promise((r) => queueMicrotask(r));
  await flush();
  binder.syncFromShell('none');
  await flush();
  assert.deepEqual([closeEvents, leaveChoices, consentChoices], [0, [], []]);
  binder.syncFromShell(PLAY_IDS.trainingConsentDialog);
  h.trainingConsent.close('share');
  await flush();
  assert.deepEqual([closeEvents, consentChoices], [1, ['share']]);
  binder.dispose();
});

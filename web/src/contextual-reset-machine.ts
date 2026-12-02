/** Implements specs/contextual_reset.qnt. Scope includes match, owner and 12CB phase. */

export type ContextualResetState = 'hidden' | 'pending' | 'ready' | 'holding';

export interface ContextualResetSnapshot {
  readonly value: ContextualResetState;
  readonly context: { readonly scope: string };
}

export type ContextualResetEvent =
  | { readonly type: 'observe'; readonly scope: string }
  | { readonly type: 'elapsed'; readonly scope: string }
  | { readonly type: 'press' }
  | { readonly type: 'release' }
  | { readonly type: 'cancel' };

export const initialContextualReset = (): ContextualResetSnapshot => ({
  value: 'hidden',
  context: { scope: '' },
});

export const transitionContextualReset = (
  snapshot: ContextualResetSnapshot,
  event: ContextualResetEvent,
): ContextualResetSnapshot => {
  if (event.type === 'cancel') {
    return { value: 'hidden', context: { scope: '' } };
  }
  if (event.type === 'observe') {
    if (event.scope === snapshot.context.scope) return snapshot;
    return {
      value: event.scope ? 'pending' : 'hidden',
      context: { scope: event.scope },
    };
  }
  switch (snapshot.value) {
    case 'pending':
      if (event.type === 'elapsed' && event.scope === snapshot.context.scope) {
        return { value: 'ready', context: snapshot.context };
      }
      return snapshot;
    case 'ready':
      if (event.type === 'press') return { value: 'holding', context: snapshot.context };
      return snapshot;
    case 'holding':
      if (event.type === 'release') return { value: 'ready', context: snapshot.context };
      return snapshot;
    case 'hidden':
      return snapshot;
  }
};

export type CheckpointPhase =
  | 'playing'
  | 'approaching'
  | 'frozen'
  | 'replaying'
  | 'installed'
  | 'committed'
  | 'unresolved';

export type CheckpointEvent = 'FREEZE' | 'STOP' | 'INSTALL' | 'VERIFY' | 'COMMIT' | 'RUN' | 'FAIL';

export const transitionCheckpoint = (phase: CheckpointPhase, event: CheckpointEvent): CheckpointPhase => {
  switch (phase) {
    case 'playing':
      return event === 'FREEZE' ? 'approaching' : phase;
    case 'approaching':
      if (event === 'STOP') return 'frozen';
      return event === 'FAIL' ? 'unresolved' : phase;
    case 'frozen':
      if (event === 'INSTALL') return 'replaying';
      return event === 'FAIL' ? 'unresolved' : phase;
    case 'replaying':
      if (event === 'VERIFY') return 'installed';
      return event === 'FAIL' ? 'unresolved' : phase;
    case 'installed':
      if (event === 'COMMIT') return 'committed';
      return event === 'FAIL' ? 'unresolved' : phase;
    case 'committed':
      return event === 'RUN' ? 'playing' : phase;
    case 'unresolved':
      return phase;
  }
};

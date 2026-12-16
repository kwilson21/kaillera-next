import type { N64Input } from '../../shared/protocol/wire-codec.ts';

export interface StickAxisState {
  readonly held: number;
  readonly cand: number;
  readonly count: number;
}

export interface StickDeadbandOptions {
  readonly band?: number | undefined;
  readonly settleFrames?: number | undefined;
}

export interface StickDeadband {
  (input: N64Input): N64Input;
  reset(): void;
}

const restingAxis = (): StickAxisState => ({ held: 0, cand: 0, count: 0 });

/**
 * Pure per-axis deadband filter preventing +/-1..2 held-stick jitter from triggering
 * rollback mispredictions under exact stick matching, while passing deliberate 1-unit
 * settlements after `settleFrames` and zeroing immediately on release.
 */
export function stepStickAxis(state: StickAxisState, raw: number, band: number, settleFrames: number): StickAxisState {
  if (raw === state.held) {
    return { held: state.held, cand: state.cand, count: 0 };
  }
  if (raw === 0 || raw - state.held >= band || state.held - raw >= band) {
    return { held: raw, cand: state.cand, count: 0 };
  }
  const count = raw === state.cand ? state.count + 1 : 1;
  if (count >= settleFrames) {
    return { held: raw, cand: raw, count: 0 };
  }
  return { held: state.held, cand: raw, count };
}

export function createStickDeadband(options: StickDeadbandOptions = {}): StickDeadband {
  const band = options.band ?? 2;
  const settleFrames = options.settleFrames ?? 4;
  let lx = restingAxis();
  let ly = restingAxis();
  let cx = restingAxis();
  let cy = restingAxis();

  const filter: StickDeadband = Object.assign(
    (input: N64Input): N64Input => {
      lx = stepStickAxis(lx, input.lx | 0, band, settleFrames);
      ly = stepStickAxis(ly, input.ly | 0, band, settleFrames);
      cx = stepStickAxis(cx, input.cx | 0, band, settleFrames);
      cy = stepStickAxis(cy, input.cy | 0, band, settleFrames);
      return {
        buttons: input.buttons,
        lx: lx.held,
        ly: ly.held,
        cx: cx.held,
        cy: cy.held,
      };
    },
    {
      reset(): void {
        lx = restingAxis();
        ly = restingAxis();
        cx = restingAxis();
        cy = restingAxis();
      },
    },
  );
  return filter;
}

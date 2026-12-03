import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';

/**
 * N64 button bitmasks matching wire-codec uint16 layout.
 */
const BTN_A = 0x8000;
const BTN_START = 0x1000;

export type AutopilotPhase = 'idle' | 'title' | 'mode_select' | 'css' | 'stage_select' | 'in_match' | 'timed_out';

export interface AutopilotSceneIds {
  readonly title: number;
  readonly modeSelect: number;
  readonly css: number;
  readonly stageSelect: number;
  readonly vsMatch: number;
}

export const SMASH64_SCENES: AutopilotSceneIds = {
  title: 0x01,
  modeSelect: 0x07,
  css: 0x10,
  stageSelect: 0x15,
  vsMatch: 0x16,
};

export interface AutopilotConfig {
  readonly scenes?: AutopilotSceneIds;
  /** Maximum frames allowed to reach `in_match` before failing closed to `timed_out`. */
  readonly deadlineFrames?: number;
  /** Toggle press cadence (frames between button pulses). */
  readonly pulseIntervalFrames?: number;
}

export interface AutopilotStepOutput {
  readonly phase: AutopilotPhase;
  readonly input: N64Input;
  readonly elapsedFrames: number;
}

/**
 * Pure-ESM deterministic menu autopilot for `/demo.html` and automated harness runs.
 * Driven exclusively by confirmed `scene_curr` telemetry + explicit frame deadline
 * (zero wall-clock sleeps, zero globals).
 */
export class MenuAutopilot {
  private readonly scenes: AutopilotSceneIds;
  private readonly deadlineFrames: number;
  private readonly pulseIntervalFrames: number;
  private phase: AutopilotPhase = 'idle';
  private startFrame: number | null = null;

  constructor(config: AutopilotConfig = {}) {
    this.scenes = config.scenes ?? SMASH64_SCENES;
    this.deadlineFrames = Math.max(60, config.deadlineFrames ?? 1800);
    this.pulseIntervalFrames = Math.max(4, config.pulseIntervalFrames ?? 12);
  }

  start(currentFrame: number): void {
    this.phase = 'title';
    this.startFrame = currentFrame;
  }

  stop(): void {
    this.phase = 'idle';
    this.startFrame = null;
  }

  getPhase(): AutopilotPhase {
    return this.phase;
  }

  step(frame: number, confirmedScene: number): AutopilotStepOutput {
    if (this.phase === 'idle' || this.phase === 'timed_out' || this.phase === 'in_match') {
      const elapsed = this.startFrame === null ? 0 : Math.max(0, frame - this.startFrame);
      return { phase: this.phase, input: NEUTRAL_INPUT, elapsedFrames: elapsed };
    }

    const origin = this.startFrame ?? frame;
    const elapsed = Math.max(0, frame - origin);

    if (confirmedScene === this.scenes.vsMatch) {
      this.phase = 'in_match';
      return { phase: this.phase, input: NEUTRAL_INPUT, elapsedFrames: elapsed };
    }

    if (elapsed >= this.deadlineFrames) {
      this.phase = 'timed_out';
      return { phase: this.phase, input: NEUTRAL_INPUT, elapsedFrames: elapsed };
    }

    const pulseOn = elapsed % this.pulseIntervalFrames < 2;

    if (confirmedScene === this.scenes.title) {
      this.phase = 'title';
      return {
        phase: this.phase,
        input: pulseOn ? { ...NEUTRAL_INPUT, buttons: BTN_START } : NEUTRAL_INPUT,
        elapsedFrames: elapsed,
      };
    }

    if (confirmedScene === this.scenes.modeSelect) {
      this.phase = 'mode_select';
      return {
        phase: this.phase,
        input: pulseOn ? { ...NEUTRAL_INPUT, buttons: BTN_A } : NEUTRAL_INPUT,
        elapsedFrames: elapsed,
      };
    }

    if (confirmedScene === this.scenes.css) {
      this.phase = 'css';
      return {
        phase: this.phase,
        input: pulseOn ? { ...NEUTRAL_INPUT, buttons: BTN_START } : NEUTRAL_INPUT,
        elapsedFrames: elapsed,
      };
    }

    if (confirmedScene === this.scenes.stageSelect) {
      this.phase = 'stage_select';
      return {
        phase: this.phase,
        input: pulseOn ? { ...NEUTRAL_INPUT, buttons: BTN_A } : NEUTRAL_INPUT,
        elapsedFrames: elapsed,
      };
    }

    // Unknown/transition scene: emit neutral input while counting toward deadline.
    return { phase: this.phase, input: NEUTRAL_INPUT, elapsedFrames: elapsed };
  }
}

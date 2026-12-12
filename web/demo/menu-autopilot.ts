import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';

/**
 * Libretro N64 Joypad bitmasks matching `kn_write_controller` (`core/kn_host.c`).
 */
const BTN_A = 1 << 0;
const BTN_START = 1 << 3;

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
  /** Maximum wall-clock duration (ms) allowed even if emulated frames stall. */
  readonly deadlineWallMs?: number;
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
 * Driven by confirmed `scene_curr` telemetry + BOTH frame cadence AND wall-clock deadline.
 */
export class MenuAutopilot {
  private readonly scenes: AutopilotSceneIds;
  private readonly deadlineFrames: number;
  private readonly deadlineWallMs: number;
  private readonly pulseIntervalFrames: number;
  private phase: AutopilotPhase = 'idle';
  private startFrame: number | null = null;
  private startWallMs: number | null = null;

  constructor(config: AutopilotConfig = {}) {
    this.scenes = config.scenes ?? SMASH64_SCENES;
    this.deadlineFrames = Math.max(60, config.deadlineFrames ?? 1800);
    this.deadlineWallMs = Math.max(1000, config.deadlineWallMs ?? 30_000);
    this.pulseIntervalFrames = Math.max(4, config.pulseIntervalFrames ?? 12);
  }

  start(currentFrame: number, nowMs: number = Date.now()): void {
    this.phase = 'title';
    this.startFrame = currentFrame;
    this.startWallMs = nowMs;
  }

  stop(): void {
    this.phase = 'idle';
    this.startFrame = null;
    this.startWallMs = null;
  }

  getPhase(): AutopilotPhase {
    return this.phase;
  }

  step(frame: number, confirmedScene: number, nowMs: number = Date.now()): AutopilotStepOutput {
    if (this.phase === 'idle' || this.phase === 'timed_out' || this.phase === 'in_match') {
      const elapsed = this.startFrame === null ? 0 : Math.max(0, frame - this.startFrame);
      return { phase: this.phase, input: NEUTRAL_INPUT, elapsedFrames: elapsed };
    }

    const origin = this.startFrame ?? frame;
    const elapsed = Math.max(0, frame - origin);
    const wallElapsed = this.startWallMs === null ? 0 : Math.max(0, nowMs - this.startWallMs);

    if (confirmedScene === this.scenes.vsMatch) {
      this.phase = 'in_match';
      return { phase: this.phase, input: NEUTRAL_INPUT, elapsedFrames: elapsed };
    }

    if (elapsed >= this.deadlineFrames || wallElapsed >= this.deadlineWallMs) {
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

import { SabAudioConsumer } from './sab-audio-worklet.ts';

interface WorkletProcessorInit {
  readonly processorOptions?: {
    readonly sab?: SharedArrayBuffer;
    readonly targetFillFrames?: number;
  };
}

declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: WorkletProcessorInit);
  abstract process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: WorkletProcessorInit) => AudioWorkletProcessor,
): void;

class KnSabAudioProcessor extends AudioWorkletProcessor {
  private readonly consumer: SabAudioConsumer | null;

  constructor(options?: WorkletProcessorInit) {
    super(options);
    const sab = options?.processorOptions?.sab;
    const targetFillFrames = options?.processorOptions?.targetFillFrames ?? 2048;
    this.consumer =
      sab instanceof SharedArrayBuffer ? new SabAudioConsumer(sab, { targetFillFrames, adaptiveEnabled: true }) : null;
  }

  override process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const left = out[0];
    if (!left) return true;
    const right = out[1] ?? left;
    if (!this.consumer) {
      left.fill(0);
      if (right !== left) right.fill(0);
      return true;
    }
    this.consumer.renderQuantum(left, right);
    return true;
  }
}

registerProcessor('kn-sab-audio-processor', KnSabAudioProcessor);

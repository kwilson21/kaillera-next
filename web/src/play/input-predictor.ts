export interface PredictorCore {
  HEAP32?: Int32Array;
  _kn_neural_predictor_buffer?: () => number;
  _kn_configure_neural_predictor?: (words: number) => number;
}

const weightCount = 692;
const weightBytes = weightCount * Int32Array.BYTES_PER_ELEMENT;
const encodedLength = 4 * Math.ceil(weightBytes / 3);

export function configureNeuralPredictor(core: PredictorCore, model: string | undefined): boolean {
  if (!core._kn_configure_neural_predictor) return false;
  if (typeof model === 'string' && model.length === encodedLength && core._kn_neural_predictor_buffer && core.HEAP32) {
    try {
      const bytes = Uint8Array.from(atob(model), (char) => char.charCodeAt(0));
      const start = core._kn_neural_predictor_buffer() / Int32Array.BYTES_PER_ELEMENT;
      if (
        bytes.length === weightBytes &&
        Number.isInteger(start) &&
        start > 0 &&
        start + weightCount <= core.HEAP32.length
      ) {
        const data = new DataView(bytes.buffer);
        for (let i = 0; i < weightCount; ++i)
          core.HEAP32[start + i] = data.getInt32(i * Int32Array.BYTES_PER_ELEMENT, true);
        return core._kn_configure_neural_predictor(weightCount) === 1;
      }
    } catch {
      // Fall back to the stock predictor if the model payload cannot be decoded.
    }
  }
  core._kn_configure_neural_predictor(0);
  return false;
}

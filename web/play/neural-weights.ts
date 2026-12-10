import { startShellWait } from './shell-waits.ts';

export const NEURAL_PREDICTION_STORAGE_KEY = 'kn-neural-prediction';
export const DEFAULT_NEURAL_WEIGHTS_FETCH_TIMEOUT_MS = 3_000;
export const NEURAL_WEIGHTS_URL = '/static/neural_predictor_model.json';

const NEURAL_WEIGHT_WORDS = 692;
const NEURAL_MODEL_B64_LEN = 4 * Math.ceil((NEURAL_WEIGHT_WORDS * Int32Array.BYTES_PER_ELEMENT) / 3);

export interface NeuralStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface NeuralPredictorPayload {
  readonly weights_count?: number | string | boolean | null;
  readonly model_b64?: number | string | boolean | null;
}

function defaultStorage(): NeuralStorageLike | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

/** Reads the user's neural prediction toggle preference (defaults to `true` per ADR D15). */
export function loadNeuralPredictionEnabled(storage?: Pick<NeuralStorageLike, 'getItem'> | null): boolean {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return true;
  try {
    return store.getItem(NEURAL_PREDICTION_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

/** Persists the user's neural prediction toggle preference safely. */
export function saveNeuralPredictionEnabled(
  enabled: boolean,
  storage?: Pick<NeuralStorageLike, 'setItem'> | null,
): boolean {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  try {
    store.setItem(NEURAL_PREDICTION_STORAGE_KEY, enabled ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}

/** Validates the committed model JSON and extracts `model_b64` (692 int32 words). */
export function parseNeuralModelJson(rawJson: string): string | null {
  try {
    // SAFETY: JSON.parse output is immediately checked for object layout, weights_count === 692, and exact base64 length.
    const parsed = JSON.parse(rawJson) as NeuralPredictorPayload | null;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    if (parsed.weights_count !== NEURAL_WEIGHT_WORDS) return null;
    if (typeof parsed.model_b64 !== 'string' || parsed.model_b64.length !== NEURAL_MODEL_B64_LEN) return null;
    return parsed.model_b64;
  } catch {
    return null;
  }
}

/** Fetches `/static/neural_predictor_model.json` with a bounded timeout; returns `null` on failure (non-fatal). */
export async function fetchNeuralWeightsB64(
  fetchImpl?: typeof fetch,
  timeoutMs = DEFAULT_NEURAL_WEIGHTS_FETCH_TIMEOUT_MS,
): Promise<string | null> {
  const fetcher = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetcher || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let rejectAbort: ((reason?: Error) => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const wait = startShellWait(
    'site-meta-fetch',
    () => {
      controller?.abort();
      rejectAbort?.(new Error('Neural weights fetch timed out'));
    },
    timeoutMs,
  );
  try {
    const res = await Promise.race([
      fetcher(NEURAL_WEIGHTS_URL, controller ? { signal: controller.signal } : undefined),
      aborted,
    ]);
    if (!res.ok) return null;
    return parseNeuralModelJson(await Promise.race([res.text(), aborted]));
  } catch {
    return null;
  } finally {
    wait.cancel();
  }
}

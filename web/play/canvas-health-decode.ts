import { measureCanvasHealth, type CanvasHealth } from './diagnostics-model.ts';

/** Decodes a base64 string into bytes. */
export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Decodes compressed worker frame bytes (JPEG/PNG) onto a 32x24 offscreen surface
 * and evaluates `measureCanvasHealth` without main-thread WebGL readback.
 */
export async function decodeJpegCanvasHealth(bytes: Uint8Array): Promise<CanvasHealth | null> {
  if (bytes.byteLength === 0) return null;
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return null;
  let bitmap: ImageBitmap | null = null;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    bitmap = await createImageBitmap(new Blob([copy], { type: 'image/jpeg' }));
    const surface = new OffscreenCanvas(32, 24);
    const ctx = surface.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, 32, 24);
    return measureCanvasHealth(ctx.getImageData(0, 0, 32, 24).data);
  } catch {
    return null;
  } finally {
    bitmap?.close?.();
  }
}

/** Lazy 2D downsampler (`32x24`) for canvas health checks with `OffscreenCanvas` fallback. */
export function createCanvasHealthReader(doc: Document, getCanvas: () => HTMLCanvasElement | null) {
  let healthCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  let healthCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

  const init2d = (
    c: HTMLCanvasElement | OffscreenCanvas,
    w: number,
    h: number,
  ): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null => {
    [c.width, c.height] = [w, h];
    const c2d = c.getContext('2d', { willReadFrequently: true });
    if (c2d) [healthCanvas, healthCtx] = [c, c2d];
    return c2d;
  };

  const ensureCtx = (w: number, h: number): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null => {
    if (!healthCanvas) {
      if (typeof doc.createElement === 'function') {
        try {
          const el = doc.createElement('canvas');
          if (el && typeof el.getContext === 'function') init2d(el, w, h);
        } catch {
          [healthCanvas, healthCtx] = [null, null];
        }
      }
      if (!healthCtx && typeof OffscreenCanvas === 'function') {
        try {
          init2d(new OffscreenCanvas(w, h), w, h);
        } catch {
          [healthCanvas, healthCtx] = [null, null];
        }
      }
    }
    if (healthCanvas && (healthCanvas.width !== w || healthCanvas.height !== h)) {
      [healthCanvas.width, healthCanvas.height] = [w, h];
    }
    return healthCtx;
  };

  return {
    ensureCtx,
    sample(): CanvasHealth | null {
      const canvas = getCanvas();
      if (!canvas || !canvas.width || !canvas.height) return null;
      try {
        const ctx = ensureCtx(32, 24);
        if (!ctx) return null;
        ctx.drawImage(canvas, 0, 0, 32, 24);
        return measureCanvasHealth(ctx.getImageData(0, 0, 32, 24).data);
      } catch {
        return null;
      }
    },
    reset(): void {
      healthCanvas = null;
      healthCtx = null;
    },
  };
}

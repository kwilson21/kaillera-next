/**
 * Pure browser-capability evaluation for v2 Play (Stage 1 Slice 3).
 *
 * Reads only the injected `BrowserCapabilities` record (zero `window`/`navigator` probing)
 * against the closed-world `REQUIRED_CAPABILITIES` table.
 */

export interface BrowserCapabilities {
  readonly rtcPeerConnection: boolean;
  readonly webAssembly: boolean;
  readonly crossOriginIsolated: boolean;
  readonly sharedArrayBuffer: boolean;
  readonly offscreenCanvasWebgl2: boolean;
}

export type RequiredCapabilityKey = keyof BrowserCapabilities;

export interface RequiredCapabilitySpec {
  readonly key: RequiredCapabilityKey;
  readonly name: string;
  readonly label: string;
}

/** Ordered closed-world table of browser capabilities required to run the v2 emulator & netplay. */
export const REQUIRED_CAPABILITIES: readonly RequiredCapabilitySpec[] = [
  {
    key: 'rtcPeerConnection',
    name: 'RTCPeerConnection',
    label: 'peer-to-peer connections (WebRTC)',
  },
  {
    key: 'webAssembly',
    name: 'WebAssembly',
    label: 'WebAssembly, needed to run the emulator',
  },
  {
    key: 'crossOriginIsolated',
    name: 'crossOriginIsolated',
    label: 'a security feature (SharedArrayBuffer) that in-app browsers and some privacy modes turn off',
  },
  {
    key: 'sharedArrayBuffer',
    name: 'SharedArrayBuffer',
    label: 'SharedArrayBuffer for low-latency audio and input rings',
  },
  {
    key: 'offscreenCanvasWebgl2',
    name: 'OffscreenCanvas WebGL2',
    label: 'OffscreenCanvas WebGL2 in a Worker',
  },
] as const;

export interface BrowserSupportVerdict {
  readonly supported: boolean;
  readonly missing: readonly RequiredCapabilityKey[];
  readonly reasons: readonly RequiredCapabilitySpec[];
  readonly detail: string;
  readonly canWatchInstead: boolean;
}

/** Evaluates injected browser capabilities against `REQUIRED_CAPABILITIES` in exact table order. */
export function evaluateBrowserSupport(caps: BrowserCapabilities): BrowserSupportVerdict {
  const missing: RequiredCapabilityKey[] = [];
  const reasons: RequiredCapabilitySpec[] = [];

  for (const spec of REQUIRED_CAPABILITIES) {
    if (!caps[spec.key]) {
      missing.push(spec.key);
      reasons.push(spec);
    }
  }

  let detail = '';
  if (reasons.length === 1) {
    detail = `This browser can't run the game. It needs ${reasons[0]!.label}.`;
  } else if (reasons.length > 1) {
    const labels: string[] = [];
    for (const r of reasons) labels.push(r.label);
    detail = `This browser can't run the game. It's missing: ${labels.join('; ')}.`;
  }

  return {
    supported: missing.length === 0,
    missing,
    reasons,
    detail,
    canWatchInstead: caps.rtcPeerConnection,
  };
}

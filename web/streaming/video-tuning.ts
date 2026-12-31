export interface VideoRtpEncodingParameters {
  maxBitrate?: number | undefined;
  maxFramerate?: number | undefined;
  networkPriority?: 'very-low' | 'low' | 'medium' | 'high' | undefined;
  scaleResolutionDownBy?: number | undefined;
}

export interface VideoRtpSendParameters {
  encodings?: VideoRtpEncodingParameters[] | undefined;
  degradationPreference?: 'maintain-framerate' | 'maintain-resolution' | 'balanced' | undefined;
}

export interface VideoMediaSenderLike {
  getParameters?(): VideoRtpSendParameters;
  setParameters?(params: VideoRtpSendParameters): Promise<void>;
}

export const VIDEO_MAX_BITRATE_BPS = 2_500_000;
export const VIDEO_MAX_FRAMERATE = 60;
export const VIDEO_BITRATE_CAP_KBPS = 3000;
export const DEFAULT_VIDEO_CODEC_ORDER = ['H264', 'VP9', 'VP8'] as const;

function mapActiveVideoSections(sdp: string, transform: (chunk: string[]) => string[]): string {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  let cur: string[] = [];
  const chunks: string[][] = [cur];
  for (const line of lines) {
    if (line.startsWith('m=') && cur.length > 0) {
      cur = [line];
      chunks.push(cur);
    } else {
      cur.push(line);
    }
  }
  let changed = false;
  const out = chunks.flatMap((chunk) => {
    const mParts = chunk[0]?.trim().split(/\s+/) ?? [];
    const inactive = chunk.some((l) => l.trim().toLowerCase() === 'a=inactive');
    if (mParts[0] !== 'm=video' || mParts[1] === '0' || inactive) return chunk;
    const next = transform(chunk);
    if (next !== chunk) changed = true;
    return next;
  });
  return changed ? out.join(eol) : sdp;
}

/**
 * Reorders `m=video` payload types in an SDP offer/answer so preferred codecs
 * (`H264 > VP9 > VP8`) appear first while keeping RTX `apt=<pt>` payload types
 * paired immediately after their primary payload type across all active video sections.
 */
export function preferVideoCodecsSdp(sdp: string, preferred: readonly string[] = DEFAULT_VIDEO_CODEC_ORDER): string {
  return mapActiveVideoSections(sdp, (chunk) => {
    const mParts = chunk[0]!.trim().split(/\s+/);
    if (mParts.length <= 4) return chunk;
    const header = mParts.slice(0, 3);
    const pts = mParts.slice(3);

    const ptCodec = new Map<string, string>();
    const rtxByApt = new Map<string, string[]>();
    const allRtxPts = new Set<string>();

    for (let i = 1; i < chunk.length; i += 1) {
      const line = chunk[i]!;
      const rtpmap = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(line);
      if (rtpmap) {
        ptCodec.set(rtpmap[1]!, rtpmap[2]!.toUpperCase());
        continue;
      }
      const fmtp = /^a=fmtp:(\d+)\s+.*\bapt=(\d+)/i.exec(line);
      if (fmtp) {
        const rtxPt = fmtp[1]!;
        const primaryPt = fmtp[2]!;
        allRtxPts.add(rtxPt);
        const list = rtxByApt.get(primaryPt) ?? [];
        list.push(rtxPt);
        rtxByApt.set(primaryPt, list);
      }
    }

    const reordered: string[] = [];
    const used = new Set<string>();
    const pushWithRtx = (pt: string): void => {
      if (used.has(pt)) return;
      used.add(pt);
      reordered.push(pt);
      for (const rtx of rtxByApt.get(pt) ?? []) {
        if (!used.has(rtx) && pts.includes(rtx)) {
          used.add(rtx);
          reordered.push(rtx);
        }
      }
    };

    for (const codec of preferred) {
      const upper = codec.toUpperCase();
      for (const pt of pts) {
        if (ptCodec.get(pt) === upper && !allRtxPts.has(pt)) pushWithRtx(pt);
      }
    }
    for (const pt of pts) pushWithRtx(pt);

    return [`${header.join(' ')} ${reordered.join(' ')}`, ...chunk.slice(1)];
  });
}

/**
 * Adds or updates `b=AS:<kbps>` inside every active `m=video` media section (after `c=` when present).
 */
export function addVideoBitrateCapSdp(sdp: string, kbps: number = VIDEO_BITRATE_CAP_KBPS): string {
  return mapActiveVideoSections(sdp, (chunk) => {
    const out: string[] = [];
    let inserted = false;
    for (let i = 0; i < chunk.length; i += 1) {
      const line = chunk[i]!;
      if (i > 0 && line.startsWith('b=AS:')) continue;
      if (i > 0 && !inserted && line.startsWith('c=')) {
        out.push(line, `b=AS:${kbps}`);
        inserted = true;
        continue;
      }
      if (i > 0 && !inserted && (line.startsWith('a=') || line.startsWith('k='))) {
        out.push(`b=AS:${kbps}`);
        inserted = true;
      }
      out.push(line);
    }
    if (!inserted) out.push(`b=AS:${kbps}`);
    return out;
  });
}

/** Applies H264>VP9>VP8 preference and `b=AS:3000` cap to a streaming SDP description. */
export function tuneVideoOfferSdp(sdp: string, kbps: number = VIDEO_BITRATE_CAP_KBPS): string {
  return addVideoBitrateCapSdp(preferVideoCodecsSdp(sdp), kbps);
}

/** Applies 2.5 Mbps / 60 fps / high-priority / maintain-framerate sender parameters. */
export async function tuneVideoSenderParameters(sender: VideoMediaSenderLike, scaleDownBy = 1): Promise<boolean> {
  if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return false;
  try {
    const params = sender.getParameters();
    const existing = params.encodings && params.encodings.length > 0 ? params.encodings : [{}];
    const [head, ...rest] = existing;
    const nextHead = {
      ...(head ?? {}),
      maxBitrate: VIDEO_MAX_BITRATE_BPS,
      maxFramerate: VIDEO_MAX_FRAMERATE,
      networkPriority: 'high' as const,
    };
    if (scaleDownBy > 1.001) nextHead.scaleResolutionDownBy = scaleDownBy;
    await sender.setParameters({
      ...params,
      encodings: [nextHead, ...rest],
      degradationPreference: 'maintain-framerate',
    });
    return true;
  } catch {
    return false;
  }
}

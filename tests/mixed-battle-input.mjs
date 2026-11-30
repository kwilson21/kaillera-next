// Deterministic local benchmark controls. Addressing each segment by battle
// frame also reproduces it when the emulator requests the same input again.
export function installMixedBattleInput({ seed, rampsOnly = false }) {
  const frames = 600;
  const sampled = new Uint8Array(frames);
  const tape = new Uint8Array(frames * 5);
  window.__knMixedBattleInput = (frame) => {
    const segment = Math.floor(frame / 40);
    let word = Math.imul(seed ^ segment, 0x45d9f3b) >>> 0;
    word = Math.imul(word ^ (word >>> 16), 0x45d9f3b) >>> 0;
    const direction = word & 1 ? 1 : -1;
    const phase = frame % 40;
    const type = (word >>> 1) % (rampsOnly ? 2 : 5);
    const magnitude = direction * 4 * Math.min(phase, 40 - phase);
    const lx = type === 0 ? magnitude : type === 2 ? 64 * direction : 0;
    const ly = type === 1 ? magnitude : 0;
    const buttons = type === 3 && phase < 3 ? 1 : type === 2 && phase >= 20 ? 2 : 0;
    if (frame >= 0 && frame < frames) {
      sampled[frame] = 1;
      tape.set([buttons, lx, ly, 0, 0], frame * 5);
    }
    return { buttons, lx, ly, cx: 0, cy: 0 };
  };
  window.__knMixedBattleReport = async () => {
    const observed = sampled.reduce((sum, n) => sum + n, 0);
    const sha = await crypto.subtle.digest('SHA-256', tape);
    return {
      frames,
      observed,
      sha256: Array.from(new Uint8Array(sha), (n) => n.toString(16).padStart(2, '0')).join(''),
    };
  };
}

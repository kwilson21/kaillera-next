const SOFTWARE_RENDERER = /swiftshader|software|llvmpipe|softpipe|basic render driver|\bwarp\b/i;
const HARDWARE_RENDERER =
  /ANGLE Metal Renderer: Apple|\b(?:GeForce|Quadro|Radeon|Adreno|Mali)\b|\bIntel(?:\(R\))?\s+(?:Arc|Iris|UHD|HD)\b/i;

export function chromiumRendererMode(gpu) {
  const renderer = gpu?.auxAttributes?.glRenderer;
  if (typeof renderer !== 'string') return 'unknown';
  if (SOFTWARE_RENDERER.test(renderer)) return 'software';
  // CDP also reports WebGL as enabled when SwiftShader implements it.
  if (gpu.featureStatus?.webgl === 'enabled' && HARDWARE_RENDERER.test(renderer)) return 'native';
  return 'unknown';
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { chromiumRendererMode } from './chromium-renderer.mjs';

const gpu = (glRenderer, webgl = 'enabled') => ({ auxAttributes: { glRenderer }, featureStatus: { webgl } });

test('native-only measurements require enabled WebGL and a recognized hardware renderer', () => {
  const apple = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro, Version 15.7.2)';
  const intel = 'ANGLE (Intel, Intel(R) Iris Xe Graphics Direct3D11, D3D11)';
  assert.equal(chromiumRendererMode(gpu(apple)), 'native');
  assert.equal(chromiumRendererMode(gpu(intel)), 'native');
  assert.equal(chromiumRendererMode(gpu(apple, 'unavailable_software')), 'unknown');
  assert.equal(chromiumRendererMode(gpu('Unrecognized renderer')), 'unknown');
  assert.equal(chromiumRendererMode({}), 'unknown');
});

test('software renderers remain software when Chromium lists WebGL as enabled', () => {
  for (const name of [
    'Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0))',
    'Mesa softpipe',
    'llvmpipe (LLVM 16.0.6, 256 bits)',
    'Microsoft Basic Render Driver',
    'ANGLE (NVIDIA, NVIDIA GeForce emulated through WARP)',
  ]) {
    assert.equal(chromiumRendererMode(gpu(name)), 'software');
  }
});

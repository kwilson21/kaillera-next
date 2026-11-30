import assert from 'node:assert/strict';

export function coldImports(wasm) {
  const imports = {};
  for (const { module, name, kind } of WebAssembly.Module.imports(wasm)) {
    assert.equal(kind, 'function');
    if (!imports[module]) imports[module] = {};
    imports[module][name] = () => {
      throw Error(`unexpected cold-core runtime import ${module}.${name}`);
    };
  }

  return imports;
}

export function coldCore(wasm, imports, glue, names) {
  const { exports } = new WebAssembly.Instance(wasm, imports);
  const memory = Object.values(exports).find((x) => x instanceof WebAssembly.Memory);
  assert.ok(memory, 'core memory');
  const mod = { HEAPU8: new Uint8Array(memory.buffer), HEAPU32: new Uint32Array(memory.buffer) };
  for (const name of names) {
    const match = glue.match(new RegExp(`Module\\["${name}"\\]=wasmExports\\["([^"]+)"\\]`));
    assert.ok(match, name);
    assert.equal(typeof exports[match[1]], 'function', name);
    mod[name] = exports[match[1]];
  }
  return mod;
}

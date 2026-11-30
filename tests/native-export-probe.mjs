// Emscripten replaces a lazy Module export during its first invocation. Keep
// the outermost observer installed while subsequent calls use the resolved export.
export function wrapNativeExport(module, name, observe) {
  let inner = module[name];
  const wrapper = function (...args) {
    const installed = module[name];
    try {
      return observe((...values) => inner.apply(this, values), args);
    } finally {
      if (module[name] !== installed) {
        inner = module[name];
        module[name] = installed;
      }
    }
  };
  module[name] = wrapper;
  return wrapper;
}

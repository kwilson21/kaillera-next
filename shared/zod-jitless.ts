import { z } from 'zod';

// Disable Zod v4's `new Function` JIT probe before any module defines `z.object(...)` schemas under strict CSP.
z.config({ jitless: true });

export { z };

/** Returns true when Zod v4 JIT codegen is disabled for CSP-compliant environments. */
export function isZodJitless(): boolean {
  return Boolean(z.config().jitless);
}

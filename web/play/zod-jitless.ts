import { z } from 'zod';

// Disable Zod v4's `new Function` JIT probe before any module defines `z.object(...)` schemas under strict CSP.
z.config({ jitless: true });

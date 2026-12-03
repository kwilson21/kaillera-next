import type { ZodType } from 'zod';

export interface ValidationFailure {
  readonly ok: false;
  readonly status: 400;
  readonly error: string;
  readonly issues: readonly string[];
}

export interface ValidationSuccess<T> {
  readonly ok: true;
  readonly data: T;
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

/**
 * Typed Zod v4 `.strict()` JSON request body parser (framework-agnostic;
 * mounts cleanly into Hono route handlers with zero external middleware dep).
 */
export async function parseStrictJson<T>(request: Request, schema: ZodType<T>): Promise<ValidationResult<T>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON body', issues: ['body: invalid JSON'] };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
    return { ok: false, status: 400, error: 'Schema validation failed', issues };
  }
  return { ok: true, data: parsed.data };
}

export function parseStrictQuery<T>(url: URL, schema: ZodType<T>): ValidationResult<T> {
  const obj: Record<string, string> = {};
  for (const [k, v] of url.searchParams.entries()) {
    obj[k] = v;
  }
  const parsed = schema.safeParse(obj);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
    return { ok: false, status: 400, error: 'Query validation failed', issues };
  }
  return { ok: true, data: parsed.data };
}

export function validationErrorResponse(failure: ValidationFailure): Response {
  return new Response(JSON.stringify({ error: failure.error, issues: failure.issues }), {
    status: failure.status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/**
 * Zero-dependency wire payload validators, replacing Effect Schema.
 *
 * Every decode failure reports only what was expected and a redacted path:
 * struct field names stay (`["hostRom"]["game_id"]`), while record keys
 * (`["*"]`) and array indices (`[*]`) are always starred out and raw values
 * are never echoed.
 */

/** Anything a Socket.IO or DataChannel JSON message can carry. */
export type WirePayload =
  | null
  | undefined
  | boolean
  | number
  | string
  | readonly WirePayload[]
  | { readonly [key: string]: WirePayload };

/** Outcome of validating a wire value. */
export type DecodeResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly issue: string };

/** A runtime validator that decodes a wire value into `T`. */
export interface Validator<out T> {
  readonly parse: (input: WirePayload, path: string) => DecodeResult<T>;
}

/** Marker wrapper for optional struct fields (absent or `undefined` allowed). */
export interface OptionalValidator<out T> {
  readonly optional: true;
  readonly inner: Validator<T>;
}

export type FieldValidator = Validator<WirePayload> | OptionalValidator<WirePayload>;

/** Extract the decoded TypeScript type from a `Validator`. */
export type Infer<V> = V extends Validator<infer T> ? T : never;

type RequiredKeys<F> = {
  [K in keyof F]: F[K] extends OptionalValidator<infer _T> ? never : K;
}[keyof F];

type OptionalKeys<F> = {
  [K in keyof F]: F[K] extends OptionalValidator<infer _T> ? K : never;
}[keyof F];

type FieldValue<V> = V extends OptionalValidator<infer T> ? T | undefined : V extends Validator<infer T> ? T : never;

type Prettify<T> = { [K in keyof T]: T[K] } & {};

export type StructValue<F> = Prettify<
  {
    readonly [K in RequiredKeys<F>]: FieldValue<F[K]>;
  } & {
    readonly [K in OptionalKeys<F>]?: FieldValue<F[K]>;
  }
>;

export interface StructValidator<F extends Readonly<Record<string, FieldValidator>>> extends Validator<StructValue<F>> {
  readonly fields: F;
  readonly mapFields: <G extends Readonly<Record<string, FieldValidator>>>(fn: (fields: F) => G) => StructValidator<G>;
}

const ISSUE_MAX = 240;

const ok = <T>(value: T): DecodeResult<T> => ({ ok: true, value });

const fail = (expected: string, path: string): DecodeResult<never> => ({
  ok: false,
  issue: path ? `Expected ${expected} at ${path}` : `Expected ${expected}`,
});

export const isPlainRecord = (input: WirePayload): input is { readonly [key: string]: WirePayload } =>
  typeof input === 'object' && input !== null && !Array.isArray(input);

const isPlainObject = isPlainRecord;

const isOptionalValidator = (field: FieldValidator): field is OptionalValidator<WirePayload> =>
  'optional' in field && field.optional === true;

const codePointLength = (str: string): number => {
  let count = 0;
  for (const _cp of str) count += 1;
  return count;
};

export interface StringOptions {
  readonly minCodePoints?: number;
  readonly maxCodePoints?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
}

export interface NumberOptions {
  readonly int?: boolean;
  readonly finite?: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly gt?: number;
}

export interface ArrayOptions<T> {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly filter?: (items: readonly T[]) => boolean;
}

export interface RecordOptions<T> {
  readonly filter?: (record: { readonly [key: string]: T }) => boolean;
}

const stringValidator = (opts?: StringOptions): Validator<string> => ({
  parse: (input, path) => {
    if (typeof input !== 'string') return fail('string', path);
    if (opts) {
      if (opts.minLength !== undefined && input.length < opts.minLength) {
        return fail(`string of length >= ${opts.minLength}`, path);
      }
      if (opts.maxLength !== undefined && input.length > opts.maxLength) {
        return fail(`string of length <= ${opts.maxLength}`, path);
      }
      if (opts.minCodePoints !== undefined || opts.maxCodePoints !== undefined) {
        const len = codePointLength(input);
        if (opts.minCodePoints !== undefined && len < opts.minCodePoints) {
          return fail(`string with at least ${opts.minCodePoints} code points`, path);
        }
        if (opts.maxCodePoints !== undefined && len > opts.maxCodePoints) {
          return fail(`string with at most ${opts.maxCodePoints} code points`, path);
        }
      }
      if (opts.pattern !== undefined && !opts.pattern.test(input)) {
        return fail('matching string', path);
      }
    }
    return ok(input);
  },
});

const numberValidator = (opts?: NumberOptions): Validator<number> => ({
  parse: (input, path) => {
    if (typeof input !== 'number') return fail(opts?.int ? 'integer' : 'number', path);
    if (opts?.int && !Number.isInteger(input)) return fail('integer', path);
    if (opts?.finite && !Number.isFinite(input)) return fail('finite number', path);
    if (opts?.min !== undefined && input < opts.min) return fail(`number >= ${opts.min}`, path);
    if (opts?.max !== undefined && input > opts.max) return fail(`number <= ${opts.max}`, path);
    if (opts?.gt !== undefined && input <= opts.gt) return fail(`number > ${opts.gt}`, path);
    return ok(input);
  },
});

const booleanValidator: Validator<boolean> = {
  parse: (input, path) => (typeof input === 'boolean' ? ok(input) : fail('boolean', path)),
};

const unknownValidator: Validator<WirePayload> = {
  parse: (input) => ok(input),
};

const literalValidator = <const V extends readonly (string | number | boolean)[]>(
  ...values: V
): Validator<V[number]> & { readonly literals: V } => {
  const allowed = new Set<string | number | boolean>(values);
  const label = values.map((v) => JSON.stringify(v)).join(' | ');
  return {
    literals: values,
    parse: (input, path) => {
      if (
        (typeof input === 'string' || typeof input === 'number' || typeof input === 'boolean') &&
        allowed.has(input)
      ) {
        // SAFETY: `allowed` contains only elements of `V`, and `allowed.has(input)` succeeded.
        return ok(input as V[number]);
      }
      return fail(label, path);
    },
  };
};

const nullOrValidator = <T>(inner: Validator<T>): Validator<T | null> => ({
  parse: (input, path) => (input === null ? ok(null) : inner.parse(input, path)),
});

const optionalValidator = <T>(inner: Validator<T>): OptionalValidator<T> => ({
  optional: true,
  inner,
});

const arrayValidator = <T>(item: Validator<T>, opts?: ArrayOptions<T>): Validator<readonly T[]> => ({
  parse: (input, path) => {
    if (!Array.isArray(input)) return fail('array', path);
    if (opts?.minLength !== undefined && input.length < opts.minLength) {
      return fail(`array of length >= ${opts.minLength}`, path);
    }
    if (opts?.maxLength !== undefined && input.length > opts.maxLength) {
      return fail(`array of length <= ${opts.maxLength}`, path);
    }
    const itemPath = `${path}[*]`;
    const out: T[] = [];
    for (let i = 0; i < input.length; i += 1) {
      const res = item.parse(input[i], itemPath);
      if (!res.ok) return res;
      out.push(res.value);
    }
    if (opts?.filter && !opts.filter(out)) return fail('valid array', path);
    return ok(out);
  },
});

const recordValidator = <T>(
  value: Validator<T>,
  opts?: RecordOptions<T>,
): Validator<{ readonly [key: string]: T }> => ({
  parse: (input, path) => {
    if (!isPlainObject(input)) return fail('object', path);
    const entryPath = `${path}["*"]`;
    const out: Record<string, T> = {};
    for (const [k, v] of Object.entries(input)) {
      const res = value.parse(v, entryPath);
      if (!res.ok) return res;
      Object.defineProperty(out, k, {
        value: res.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    if (opts?.filter && !opts.filter(out)) return fail('valid record', path);
    return ok(out);
  },
});

const structValidator = <F extends Readonly<Record<string, FieldValidator>>>(fields: F): StructValidator<F> => {
  const entries = Object.entries(fields);
  const parse = (input: WirePayload, path: string): DecodeResult<StructValue<F>> => {
    if (!isPlainObject(input)) return fail('object', path);
    const out: Record<string, WirePayload> = {};
    for (const [key, field] of entries) {
      const hasOwn = Object.hasOwn(input, key);
      const raw = hasOwn ? input[key] : undefined;
      if (isOptionalValidator(field)) {
        if (!hasOwn || raw === undefined) continue;
        const res = field.inner.parse(raw, `${path}[${JSON.stringify(key)}]`);
        if (!res.ok) return res;
        out[key] = res.value;
      } else {
        if (!hasOwn) return fail('value', `${path}[${JSON.stringify(key)}]`);
        const res = field.parse(raw, `${path}[${JSON.stringify(key)}]`);
        if (!res.ok) return res;
        out[key] = res.value;
      }
    }
    // SAFETY: Every required field was validated against `fields[K]` and every present optional field against `fields[K].inner`.
    return ok(out as StructValue<F>);
  };
  return {
    fields,
    parse,
    mapFields: (fn) => structValidator(fn(fields)),
  };
};

type TupleValues<T extends readonly Validator<WirePayload>[]> = {
  readonly [K in keyof T]: Infer<T[K]>;
} & readonly WirePayload[];

const tupleValidator = <const T extends readonly Validator<WirePayload>[]>(items: T): Validator<TupleValues<T>> => ({
  parse: (input, path) => {
    if (!Array.isArray(input) || input.length !== items.length) {
      return fail(`tuple of length ${items.length}`, path);
    }
    const out: WirePayload[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const res = items[i]!.parse(input[i], `${path}[*]`);
      if (!res.ok) return res;
      out.push(res.value);
    }
    // SAFETY: Every element at index `i` was validated against `items[i]`.
    return ok(out as TupleValues<T>);
  },
});

const unionValidator = <const V extends readonly Validator<WirePayload>[]>(
  variants: V,
): Validator<Infer<V[number]>> => ({
  parse: (input, path) => {
    let firstIssue = 'Expected matching variant';
    for (let i = 0; i < variants.length; i += 1) {
      const res = variants[i]!.parse(input, path);
      if (res.ok) {
        // SAFETY: `variants[i]` is a member of `V`, so its decoded value is `Infer<V[number]>`.
        return res as DecodeResult<Infer<V[number]>>;
      }
      if (i === 0) firstIssue = res.issue;
    }
    return { ok: false, issue: firstIssue };
  },
});

/** Zero-dependency wire schema constructors. */
export const s = {
  string: stringValidator,
  number: numberValidator,
  int: (opts?: Omit<NumberOptions, 'int'>): Validator<number> => numberValidator({ ...opts, int: true }),
  finite: (opts?: Omit<NumberOptions, 'finite'>): Validator<number> => numberValidator({ ...opts, finite: true }),
  boolean: booleanValidator,
  unknown: unknownValidator,
  literal: literalValidator,
  nullOr: nullOrValidator,
  optional: optionalValidator,
  array: arrayValidator,
  tuple: tupleValidator,
  record: recordValidator,
  struct: structValidator,
  union: unionValidator,
} as const;

/** Build a reusable decoder function from a validator. */
export const makeDecoder =
  <T>(validator: Validator<T>) =>
  (data: WirePayload): DecodeResult<T> =>
    validator.parse(data, '');

/** Build a nullable decoder (returns decoded value or `null`). */
export const makeOptionDecoder =
  <T>(validator: Validator<T>) =>
  (data: WirePayload): T | null => {
    const res = validator.parse(data, '');
    return res.ok ? res.value : null;
  };

/** For one validator: what is wrong with a payload, or null. Names a redacted path, never a value. */
export const issueFinder =
  (validator: Validator<WirePayload>) =>
  (data: WirePayload): string | null => {
    const result = validator.parse(data, '');
    return result.ok ? null : result.issue.slice(0, ISSUE_MAX);
  };

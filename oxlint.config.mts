import { defineConfig } from 'oxlint';

export default defineConfig({
  ignorePatterns: [
    'web/static/ejs/**',
    'web/static/dist/**',
    '**/*.min.js',
    'build/**',
    'tools/oxlint/anti-slop/**',
    'node_modules/**',
  ],
  jsPlugins: [{ name: 'anti-slop', specifier: './tools/oxlint/anti-slop/index.ts' }],
  rules: {
    // Existing code has findings for the rules set to 'warn'; they are a
    // backlog, not a gate. Rules at 'error' are clean today and stay clean.
    'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
    'oxc/no-accumulating-spread': 'error',
    'anti-slop/no-array-filter-map': 'warn',
    'anti-slop/no-reduce-accumulator-copy': 'error',
    'anti-slop/no-chained-type-assertions': 'error',
    'anti-slop/no-conditional-empty-object-spread': 'warn',
    'anti-slop/no-known-value-widening': 'error',
    'anti-slop/no-module-mocking': 'error',
    'anti-slop/no-object-parameters': 'error',
    'anti-slop/no-reflect-apply': 'error',
    'anti-slop/no-reflect-get': 'error',
    'anti-slop/no-shape-in-symbol-names': 'error',
    'anti-slop/no-unknown-parameters': 'error',
    'anti-slop/no-unknown-returns': 'error',
    'anti-slop/no-unknown-type-aliases': 'error',
    'anti-slop/no-unsafe-dictionary-type': 'error',
    'anti-slop/no-widen-then-assert': 'error',
    'anti-slop/require-safety-comment-for-type-assertion': 'error',
  },
  overrides: [
    {
      // ADR v3.1 D20: tighten vendored anti-slop rules to 'error' across all v2 and governance scripts.
      files: [
        'scripts/**/*.ts',
        'shared/**/*.ts',
        'worker/**/*.ts',
        'web/netcode/**/*.ts',
        'web/transport/**/*.ts',
        'web/workers/**/*.ts',
        'web/audio/**/*.ts',
        'web/input/**/*.ts',
        'web/demo/**/*.ts',
        'web/join/**/*.ts',
        'web/landing/**/*.ts',
        'web/play/**/*.ts',
        'web/site/**/*.ts',
        'web/streaming/**/*.ts',
        'web/ui/**/*.ts',
        'web/admin/**/*.ts',
        'web/lobby/**/*.ts',
      ],
      rules: {
        'no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
        'anti-slop/no-array-filter-map': 'error',
        'anti-slop/no-conditional-empty-object-spread': 'error',
      },
    },
  ],
});

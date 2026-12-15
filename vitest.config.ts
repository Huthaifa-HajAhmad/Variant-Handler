import { defineConfig } from 'vitest/config';

/**
 * Default to lightweight `node` environment so pure-TS parser/library suites
 * avoid ~1.6 s per-file JSDOM bootstrap overhead. DOM/React suites opt into
 * JSDOM explicitly with a `// @vitest-environment jsdom` header.
 * (`environmentMatchGlobs` is deprecated in Vitest 3, so per-file headers are used.)
 */
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/**/*.spec.ts'],
  },
});

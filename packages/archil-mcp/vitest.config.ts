import { loadCacheContract, withTestOutput } from '@goodfoot/vitest-cache/policy';
import { defineConfig } from 'vitest/config';

export default withTestOutput(
  defineConfig({
    test: {
      name: 'archil-mcp',
      environment: 'node',
      reporters: 'verbose',
      testTimeout: 30_000,
      include: ['tests/**/*.test.ts'],
      // Live Archil suites run only through vitest.live.config.ts.
      exclude: ['**/node_modules/**', '**/dist/**', '**/build/**', 'tests/live/**'],
    },
  }),
  loadCacheContract(new URL('./vitest.cache.json', import.meta.url)),
);

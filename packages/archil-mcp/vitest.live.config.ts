import { withTestOutput } from '@goodfoot/vitest-cache/policy';
import { defineConfig } from 'vitest/config';

// Live suites create and delete real Archil disks and compute. They read
// ARCHIL_API_KEY and ARCHIL_REGION from the environment (packages/archil-mcp/.env
// is loaded by the suite itself) and fail, rather than skip, without them.
export default withTestOutput(
  defineConfig({
    test: {
      name: 'archil-mcp-live',
      environment: 'node',
      reporters: 'verbose',
      include: ['tests/live/**/*.test.ts'],
      testTimeout: 600_000,
      hookTimeout: 300_000,
      fileParallelism: false,
    },
  }),
  { uncached: 'Creates and deletes live Archil disks, serverless executions and sandboxes.' },
);

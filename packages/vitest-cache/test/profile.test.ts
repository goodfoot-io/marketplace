/**
 * Verify opt-in profiling: captured once per run, outside result keys, aggregate-only output.
 *
 * @summary Verify enabled, disabled and cleared-mid-run profiling without key or content leaks.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { profileSettings } from '../src/profile.ts';
import { integrationChildTimeout, runProcess } from './child-process.ts';

test('profile settings are off by default and require absolute paths', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    expect(profileSettings({})).toBeNull();
    expect(profileSettings({ GOODFOOT_VITEST_PROFILE: '' })).toBeNull();
    expect(profileSettings({ GOODFOOT_VITEST_PROFILE: 'relative.jsonl' })).toBeNull();
    expect(profileSettings({ GOODFOOT_VITEST_PROFILE: '/tmp/profile.jsonl' })).toEqual({
      output: '/tmp/profile.jsonl',
      cpuDirectory: null
    });
    expect(
      profileSettings({ GOODFOOT_VITEST_PROFILE: '/tmp/profile.jsonl', GOODFOOT_VITEST_PROFILE_CPU: 'relative' })
    ).toEqual({ output: '/tmp/profile.jsonl', cpuDirectory: null });
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
  }
});

test('profiling is captured once per run, survives clearing, and never changes keys', {
  timeout: integrationChildTimeout * 3 + 15000
}, async () => {
  const root = mkdtempSync(fileURLToPath(new URL('../.profile-fixture-', import.meta.url)));
  try {
    const results = path.join(root, 'results');
    const output = path.join(root, 'profile.jsonl');
    const secret = `profile-leak-${randomUUID()}`;
    const content = `profile-content-${randomUUID()}`;
    mkdirSync(results);
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), path.join(root, 'node_modules'), 'dir');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'profile-fixture', type: 'module' }));
    // Global setup runs after the pre-setup pass and before the sequencer pass, so it clears the variable mid-run.
    writeFileSync(
      path.join(root, 'clear-profile.ts'),
      'export default function () {\n  delete process.env.GOODFOOT_VITEST_PROFILE;\n}\n'
    );
    writeFileSync(
      path.join(root, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';
import { withTestOutput } from '@goodfoot/vitest-cache/policy';
export default withTestOutput(defineConfig({ test: { include: ['probe.test.ts'], globalSetup: ['clear-profile.ts'], maxWorkers: 1 } }), { fallback: [] });\n`
    );
    writeFileSync(
      path.join(root, 'probe.test.ts'),
      `import { expect, test } from 'vitest';
test('reads fixture content', () => {
  expect(${JSON.stringify(content)}).toHaveLength(${content.length});
});\n`
    );
    const base: NodeJS.ProcessEnv = {
      ...process.env,
      GOODFOOT_VITEST_CACHE_DIR: results,
      // An unprefixed, keyed value that must never appear in profile output.
      PROFILE_FIXTURE_SECRET: secret,
      GOODFOOT_TEST_VERBOSE: '0',
      GOODFOOT_VITEST_FORCE: '',
      DISABLE_TEST_CACHE: 'false'
    };
    delete base.GOODFOOT_VITEST_PROFILE;
    delete base.GOODFOOT_VITEST_PROFILE_CPU;
    const run = async (label: string, profile: boolean) => {
      const result = await runProcess(
        process.execPath,
        [
          fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url)),
          'run',
          '--root',
          root,
          '--config',
          path.join(root, 'vitest.config.ts')
        ],
        {
          environment: profile ? { ...base, GOODFOOT_VITEST_PROFILE: output } : base,
          label: `profile ${label}`
        }
      );
      return result.stdout + result.stderr;
    };
    const lines = () =>
      existsSync(output)
        ? readFileSync(output, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];

    // Enabled and cleared mid-run on the cold run: the captured path still receives the profile.
    expect(await run('cold enabled', true)).toContain('1 file(s) executed');
    const [cold] = lines();
    expect(lines()).toHaveLength(1);
    expect(cold.outcome).toMatchObject({ executedFiles: 1, cachedFiles: 0 });
    expect(cold.spans['pass.pre-setup'].count).toBe(1);
    expect(cold.spans['pass.post-setup'].count).toBe(1);
    expect(cold.spans['pre-setup.closure'].count).toBeGreaterThan(0);
    expect(cold.spans['closure.tree'].count).toBeGreaterThan(0);
    expect(cold.counters['subprocesses.git']).toBeGreaterThan(0);
    expect(cold.marks['callback.first']).toBeGreaterThan(0);

    // Disabled: same keys (the result is reused) and nothing written.
    expect(await run('warm disabled', false)).toContain('1 passing test(s) reused');
    expect(lines()).toHaveLength(1);

    // Enabled again: same keys, a second aggregate line.
    expect(await run('warm enabled', true)).toContain('1 passing test(s) reused');
    const records = lines();
    expect(records).toHaveLength(2);
    expect(records[1].outcome).toMatchObject({ cachedFiles: 1, executedFiles: 0 });

    const text = readFileSync(output, 'utf8');
    expect(text).not.toContain(secret);
    expect(text).not.toContain(content);
    expect(text).not.toContain(root);
    expect(text).not.toContain('probe.test.ts');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

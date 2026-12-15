/**
 * Verify a file created by global setup that takes over an import changes the post-setup key.
 *
 * @summary Verify a file created by global setup that takes over an import changes the post-setup key.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { integrationTestTimeout, runScript } from './child-process.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Run Vitest twice in one process with the cache controller and record each pass's result key.
 *
 * @param root - Fixture root.
 * @returns Result keys in pass order: pre-setup, post-setup, post-run per run, and the files the final run's test loaded.
 */
async function runTwice(root: string) {
  const controller = new URL('../dist/index.js', import.meta.url).href;
  const runtime = new URL('../dist/fingerprint-runtime.js', import.meta.url).href;
  const consumer = new URL('../node_modules/vitest/dist/node.js', import.meta.url).href;
  const output = await runScript(`
    import { createVitest } from ${JSON.stringify(consumer)};
    import { ContentCacheReporter, ContentCacheSequencer } from ${JSON.stringify(controller)};
    import { FingerprintRuntime } from ${JSON.stringify(runtime)};
    import path from 'node:path';
    const root=${JSON.stringify(root)};
    process.env.GOODFOOT_VITEST_CACHE_DIR=path.join(root,'cache');
    delete process.env.DISABLE_TEST_CACHE;
    delete process.env.GOODFOOT_VITEST_FORCE;
    const keys=[];
    const original=FingerprintRuntime.prototype.digestJson;
    FingerprintRuntime.prototype.digestJson=function(value) {
      const digest=original.call(this,value);
      if(Array.isArray(value) && value.length===5) keys.push(digest);
      return digest;
    };
    const ctx=await createVitest('test',{root,config:path.join(root,'vitest.config.mjs'),watch:false});
    const reporter=new ContentCacheReporter();
    ctx.config.reporters=[reporter]; ctx.reporters=[reporter];
    ctx.config.sequence.sequencer=ContentCacheSequencer;
    for(const project of ctx.projects) project.config.sequence.sequencer=ContentCacheSequencer;
    try {
      smokeCheckpoint('run');await ctx.start();smokeCheckpoint('run complete');
    } finally {
      FingerprintRuntime.prototype.digestJson=original;
      await ctx.close();
    }
    console.log(JSON.stringify(keys));
  `);
  return JSON.parse(output.trim().split('\n').pop() ?? '[]') as string[];
}

test('global setup creating a file that takes over an import changes the post-setup key', {
  timeout: integrationTestTimeout
}, async () => {
  const root = mkdtempSync(fileURLToPath(new URL('../.setup-takeover-', import.meta.url)));
  roots.push(root);
  writeFileSync(path.join(root, 'package.json'), '{"name":"setup-takeover-fixture","type":"module"}');
  writeFileSync(
    path.join(root, 'example.test.ts'),
    "import { test, expect } from 'vitest';\nimport { d } from './dep';\ntest('loads the setup output', () => expect(d).toBe('js'));\n"
  );
  writeFileSync(path.join(root, 'dep.ts'), "export const d = 'ts';\n");
  // Setup writes a higher-priority candidate for './dep' (Vite tries .js before .ts).
  writeFileSync(
    path.join(root, 'setup.mjs'),
    "import { writeFileSync } from 'node:fs';\nexport default () => { writeFileSync(new URL('./dep.js', import.meta.url), \"export const d = 'js';\"); };\n"
  );
  writeFileSync(
    path.join(root, 'vitest.config.mjs'),
    "import { withTestOutput } from '../dist/test-output-policy.mjs'; export default withTestOutput({test:{include:['example.test.ts'],globalSetup:['./setup.mjs']}},{fallback:[]});\n"
  );
  const [preSetup, postSetup, postRun] = await runTwice(root);
  // The pre-setup key saw dep.ts; after setup the test loads dep.js, so the post-setup key must differ.
  expect(preSetup).toBeDefined();
  expect(postSetup).not.toBe(preSetup);
  expect(postRun).toBe(postSetup);
  // A new process, where dep.js already exists before setup, keys the same graph: the record is reused.
  const second = await runTwice(root);
  expect(second[0]).toBe(postSetup);
  expect(second[1]).toBe(postSetup);
  expect(second).toHaveLength(2);
});

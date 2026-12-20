/**
 * Verify files loaded through `createRequire` in Vite-transformed modules are inputs.
 *
 * @summary Verify files loaded through `createRequire` in Vite-transformed modules are inputs.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { createViteServer } from 'vitest/node';
import { moduleEdges } from '../src/host-graph.ts';
import { collectInputGraph } from '../src/input-graph.ts';
import { integrationTestTimeout, runScript } from './child-process.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) await cleanup();
});

test('SSR-rewritten createRequire calls are edges', async () => {
  const { parseAst } = await import('vite');
  const code = [
    'const __vite_ssr_import_0__ = await __vite_ssr_import__("node:module", {"importedNames":["createRequire"]});',
    'const req = (0,__vite_ssr_import_0__.createRequire)(__vite_ssr_import_meta__.url);',
    'export const x = (0,__vite_ssr_import_0__.createRequire)(__vite_ssr_import_meta__.url)("./direct.json");',
    'export const y = req("./bound.cjs");'
  ].join('\n');
  const { imports, unresolved } = moduleEdges(parseAst(code));
  expect(imports).toEqual(expect.arrayContaining(['./direct.json', './bound.cjs']));
  expect(unresolved).toBe(false);
});

test('the Vite graph reaches files a module loads through createRequire, including a native addon', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'vitest-cache-create-require-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'app', 'build'), { recursive: true });
  writeFileSync(
    path.join(root, 'app/entry.test.ts'),
    [
      "import { createRequire } from 'node:module';",
      'const require = createRequire(import.meta.url);',
      "export const data = createRequire(import.meta.url)('./data.json');",
      "export const addon = () => require('./build/addon.node');",
      ''
    ].join('\n')
  );
  writeFileSync(path.join(root, 'app/data.json'), '{"value":1}');
  writeFileSync(path.join(root, 'app/build/addon.node'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2]));
  const server = await createViteServer({
    root: path.join(root, 'app'),
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, watch: null, hmr: false }
  });
  cleanups.push(() => server.close());
  const graph = await collectInputGraph(
    { moduleId: path.join(root, 'app/entry.test.ts'), project: { vite: server } },
    root
  );
  expect(graph.files).toEqual(['app/build/addon.node', 'app/data.json', 'app/entry.test.ts']);
});

test('editing a file loaded through createRequire changes the test file key', {
  timeout: integrationTestTimeout
}, async () => {
  const root = mkdtempSync(fileURLToPath(new URL('../.create-require-', import.meta.url)));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'package.json'), '{"name":"create-require-fixture","type":"module"}');
  writeFileSync(
    path.join(root, 'example.test.ts'),
    [
      "import { createRequire } from 'node:module';",
      "import { expect, test } from 'vitest';",
      "const data = createRequire(import.meta.url)('./data.json');",
      "test('reads required data', () => expect(typeof data.value).toBe('number'));",
      ''
    ].join('\n')
  );
  writeFileSync(path.join(root, 'data.json'), '{"value":1}');
  writeFileSync(
    path.join(root, 'vitest.config.mjs'),
    "import { withTestOutput } from '../dist/test-output-policy.mjs'; export default withTestOutput({test:{include:['example.test.ts']}},{fallback:[]});\n"
  );
  const controller = new URL('../dist/index.js', import.meta.url).href;
  const runtime = new URL('../dist/fingerprint-runtime.js', import.meta.url).href;
  const consumer = new URL('../node_modules/vitest/dist/node.js', import.meta.url).href;
  const run = async () => {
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
  };
  const first = await run();
  // Without globalSetup, pre-setup is skipped: post-setup and post-run keys only.
  expect(first).toHaveLength(2);
  const unchanged = await run();
  // An unchanged run reuses the record: post-setup key only.
  expect(unchanged).toEqual([first[0]]);
  writeFileSync(path.join(root, 'data.json'), '{"value":2}');
  const edited = await run();
  expect(edited[0]).not.toBe(first[0]);
  expect(edited).toHaveLength(2);
});

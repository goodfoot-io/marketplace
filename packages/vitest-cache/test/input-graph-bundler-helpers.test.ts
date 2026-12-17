/**
 * Verify that oxc runtime helpers embedded in Rolldown count as toolchain inputs, not untracked virtual modules.
 *
 * @summary Verify embedded oxc runtime helpers are toolchain inputs of the input graph.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createViteServer } from 'vitest/node';
import { bundlerHelperModule, collectInputGraph } from '../src/input-graph.ts';

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) await cleanup();
});

test('a test that lowers a using declaration walks without an untracked helper and lists only its own files', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'vitest-cache-helper-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'app'), { recursive: true });
  writeFileSync(
    path.join(root, 'app/entry.test.ts'),
    "import { open } from './resource.ts';\nexport function run() {\n  using handle = open();\n  return handle.value;\n}\n"
  );
  writeFileSync(
    path.join(root, 'app/resource.ts'),
    'export const open = () => ({ value: 1, [Symbol.dispose]() {} });\n'
  );
  const server = await createViteServer({
    root: path.join(root, 'app'),
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    oxc: { target: 'es2022' },
    server: { middlewareMode: true, watch: null, hmr: false }
  });
  cleanups.push(() => server.close());
  const transformed = await server.environments.ssr.transformRequest(path.join(root, 'app/entry.test.ts'));
  // The fixture only proves something if the transform really injects the embedded helper.
  expect(transformed?.code).toMatch(/@oxc-project\+runtime@[^/]+\/helpers\//);

  const { files } = await collectInputGraph(
    { moduleId: path.join(root, 'app/entry.test.ts'), project: { vite: server } },
    root
  );
  expect(files).toEqual(['app/entry.test.ts', 'app/resource.ts']);
});

test('only oxc runtime helper ids are recognized as embedded toolchain modules', () => {
  expect(bundlerHelperModule('\0@oxc-project+runtime@0.156.0/helpers/esm/usingCtx.js')).toBe(true);
  expect(bundlerHelperModule('/@id/__x00__@oxc-project+runtime@0.156.0/helpers/esm/usingCtx.js')).toBe(true);
  expect(bundlerHelperModule('\0virtual:other')).toBe(false);
  expect(bundlerHelperModule('\0@oxc-project+runtime@0.156.0/other/thing.js')).toBe(false);
  expect(bundlerHelperModule('/repo/node_modules/@oxc-project/runtime/src/helpers/esm/usingCtx.js')).toBe(false);
});

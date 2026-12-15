/**
 * Verify packed import specifiers: reused across processes only for unchanged, settled modules under the same transform environment, while resolution is always redone.
 *
 * @summary Verify cross-process specifier packs are reused only when provably current.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createViteServer } from 'vitest/node';
import { collectInputGraph, createWalkCache, newResolution, type WalkCache } from '../src/input-graph.ts';
import { SpecifierPacks } from '../src/specifier-pack.ts';

const cleanups: (() => unknown)[] = [];
const racyWindowMs = 2_000;

afterEach(async () => {
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) await cleanup();
});

/**
 * A repository whose files have settled past the racy window, with a fresh Vite server and specifier packs per call, as a new process has, so no in-memory edge cache is shared.
 *
 * @param files - Relative fixture path/source map.
 * @returns Temporary root, specifier folder and a graph reader that counts transforms.
 */
async function fixture(files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'vitest-cache-persist-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const write = (source: Record<string, string>) => {
    for (const [relative, content] of Object.entries(source)) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      writeFileSync(path.join(root, relative), content);
    }
  };
  write(files);
  const folder = path.join(root, '.edges');
  const graph = async (entry: string, environmentKey = 'environment-a') => {
    const server = await createViteServer({
      root: path.join(root, 'app'),
      configFile: false,
      logLevel: 'silent',
      appType: 'custom',
      server: { middlewareMode: true, watch: null, hmr: false }
    });
    cleanups.push(() => server.close());
    const environment = server.environments.ssr;
    const transform = environment.transformRequest.bind(environment);
    let transforms = 0;
    environment.transformRequest = (async (...args: Parameters<typeof transform>) => {
      transforms++;
      return transform(...args);
    }) as typeof environment.transformRequest;
    const packs = new SpecifierPacks(folder);
    const result = await collectInputGraph({ moduleId: path.join(root, entry), project: { vite: server } }, root, {
      persist: { packs, environmentKey }
    });
    await packs.flush();
    return { result, transforms: () => transforms };
  };
  return { root, folder, write, graph };
}

/**
 * Wait out the racy window: ctime cannot be backdated, so freshly written files need real elapsed time.
 *
 * @returns Promise resolved once recent writes are old enough to trust.
 */
const settle = () => new Promise((resolve) => setTimeout(resolve, racyWindowMs + 200));

const files = {
  'app/entry.test.ts': "import { a } from './a.ts';\nexport const value = a;\n",
  'app/a.ts': "import { b } from './b.ts';\nexport const a = b;\n",
  'app/b.ts': 'export const b = 1;\n'
};

test('a settled module reuses its persisted specifiers in a new process and yields the same graph', async () => {
  const { graph } = await fixture(files);
  await settle();
  const cold = await graph('app/entry.test.ts');
  expect(cold.transforms()).toBe(3);
  const warm = await graph('app/entry.test.ts');
  expect(warm.transforms()).toBe(0);
  expect(warm.result).toEqual(cold.result);
  expect(warm.result.files).toEqual(['app/a.ts', 'app/b.ts', 'app/entry.test.ts']);
});

test('editing a module invalidates its record so newly imported files join the graph', async () => {
  const { graph, write } = await fixture({ ...files, 'app/c.ts': 'export const c = 2;\n' });
  await settle();
  await graph('app/entry.test.ts');
  write({ 'app/b.ts': "import { c } from './c.ts';\nexport const b = c;\n" });
  const after = await graph('app/entry.test.ts');
  expect(after.result.files).toEqual(['app/a.ts', 'app/b.ts', 'app/c.ts', 'app/entry.test.ts']);
  expect(after.transforms()).toBeGreaterThan(0);
});

test('records written under a different transform environment are not reused', async () => {
  const { graph } = await fixture(files);
  await settle();
  await graph('app/entry.test.ts', 'environment-a');
  const other = await graph('app/entry.test.ts', 'environment-b');
  expect(other.transforms()).toBe(3);
});

test('modules changed within the racy window are transformed again rather than trusted', async () => {
  const { graph } = await fixture(files);
  await graph('app/entry.test.ts');
  const again = await graph('app/entry.test.ts');
  expect(again.transforms()).toBe(3);
});

test('a corrupt, truncated, foreign-schema, mismatched or unsafe pack is ignored', async () => {
  const { graph, folder } = await fixture(files);
  await settle();
  await graph('app/entry.test.ts');
  const [name] = readdirSync(folder);
  if (!name) throw new Error('no pack written');
  const file = path.join(folder, name);
  const source = readFileSync(file, 'utf8');
  const foreign = JSON.parse(source);
  foreign.environmentKey = 'environment-b';
  const malformed = JSON.parse(source);
  malformed.entries[path.join(folder, 'x')] = ['signature', 'not a time', false, []];
  for (const content of [
    '{not json',
    source.slice(0, source.length / 2),
    JSON.stringify({ ...JSON.parse(source), schema: 1 }),
    JSON.stringify(foreign),
    JSON.stringify(malformed)
  ]) {
    writeFileSync(file, content);
    const recovered = await graph('app/entry.test.ts');
    expect(recovered.transforms()).toBe(3);
    expect(recovered.result.files).toEqual(['app/a.ts', 'app/b.ts', 'app/entry.test.ts']);
  }
  await graph('app/entry.test.ts');
  chmodSync(file, 0o666);
  expect((await graph('app/entry.test.ts')).transforms()).toBe(3);
});

test('a reused module still resolves fresh: a higher-priority candidate that appears takes over', async () => {
  const { graph, write } = await fixture({
    'app/entry.test.ts': "import { d } from './dep';\nexport const value = d;\n",
    'app/dep.ts': 'export const d = 1;\n'
  });
  await settle();
  expect((await graph('app/entry.test.ts')).result.files).toEqual(['app/dep.ts', 'app/entry.test.ts']);
  write({ 'app/dep.js': 'export const d = 2;\n' });
  const after = await graph('app/entry.test.ts');
  // The entry's specifiers came from the pack; only the new candidate was transformed.
  expect(after.transforms()).toBe(1);
  expect(after.result.files).toEqual(['app/dep.js', 'app/entry.test.ts']);
});

test('concurrent sessions writing one pack leave a valid pack', async () => {
  const { graph, folder } = await fixture(files);
  await settle();
  const results = await Promise.all(Array.from({ length: 4 }, () => graph('app/entry.test.ts')));
  for (const { result } of results) expect(result.files).toEqual(['app/a.ts', 'app/b.ts', 'app/entry.test.ts']);
  expect(readdirSync(folder)).toHaveLength(1);
  expect((await graph('app/entry.test.ts')).transforms()).toBe(0);
});

/**
 * Walk one Vite server repeatedly, as the passes of one process do.
 *
 * @param root - Fixture root.
 * @returns A walker taking the phase's walk cache, and the transform count.
 */
async function sameProcess(root: string) {
  const server = await createViteServer({
    root: path.join(root, 'app'),
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, watch: null, hmr: false }
  });
  cleanups.push(() => server.close());
  const environment = server.environments.ssr;
  const transform = environment.transformRequest.bind(environment);
  let transforms = 0;
  environment.transformRequest = (async (...args: Parameters<typeof transform>) => {
    transforms++;
    return transform(...args);
  }) as typeof environment.transformRequest;
  const walk = (cache: WalkCache) =>
    collectInputGraph({ moduleId: path.join(root, 'app/entry.test.ts'), project: { vite: server } }, root, { cache });
  return { walk, transforms: () => transforms };
}

test.each([
  ['with proven source specifiers', "import { d } from './dep';\nexport const value = d;\n", [], 0],
  // A glob a plugin expands has no source specifier, so the proof fails and the module is transformed again.
  [
    'by transforming again',
    "import { d } from './dep';\nexport const mods = import.meta.glob('./mods/*.ts', { eager: true });\nexport const value = d;\n",
    ['app/mods/a.ts'],
    1
  ]
])('a new resolution window in one process re-resolves imports %s', async (_name, entry, extra, retransforms) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'vitest-cache-window-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'app', 'mods'), { recursive: true });
  writeFileSync(path.join(root, 'app/entry.test.ts'), entry);
  writeFileSync(path.join(root, 'app/dep.ts'), 'export const d = 1;\n');
  writeFileSync(path.join(root, 'app/mods/a.ts'), 'export const a = 1;\n');
  const { walk, transforms } = await sameProcess(root);
  const files = (dep: string) => [...extra, dep, 'app/entry.test.ts'].sort();
  const window = newResolution();
  expect((await walk(createWalkCache(window))).files).toEqual(files('app/dep.ts'));
  const before = transforms();
  writeFileSync(path.join(root, 'app/dep.js'), 'export const d = 2;\n');
  // The same window keeps its resolutions: nothing that could create files ran inside it.
  expect((await walk(createWalkCache(window))).files).toEqual(files('app/dep.ts'));
  expect(transforms()).toBe(before);
  expect((await walk(createWalkCache(newResolution()))).files).toEqual(files('app/dep.js'));
  // dep.js is new; the entry is transformed again only when its source specifiers were not proven.
  expect(transforms() - before).toBe(1 + retransforms);
});

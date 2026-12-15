/**
 * Verify host graph records are reused only while every recorded observation still holds.
 *
 * @summary Verify host graph records are reused only while every recorded observation still holds.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { HostImportAlias } from '../src/contract.ts';
import { collectHostGraph } from '../src/host-graph.ts';
import { HostRecordStore, parseHostRecord } from '../src/host-records.ts';

let fixture: string;
let root: string;
let records: string;
const aged = new Date(Date.now() - 60_000);
const none = { dynamicImports: {}, importAliases: [] as HostImportAlias[] };

function write(relative: string, content: string) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  // Age files so the racy window does not refuse a record of them.
  utimesSync(file, aged, aged);
}

// Files written by a test, and this package's own freshly edited source (the resolver's code is part of
// every record), are newer than the racy window. Recording clocks run ahead so records of them can prove
// later walks; the racy test below uses the real clock.
const ahead = () => (BigInt(Date.now()) + 10_000n) * 1_000_000n;

function store() {
  return new HostRecordStore(records, { now: ahead });
}

/**
 * The store's graph and whether this lookup walked or reused a record.
 * @param subject - Store to ask.
 * @param roots - Host entrypoints.
 * @param options - Declared dynamic domains and importer redirects.
 * @returns The graph and the walk count.
 */
async function graphOf(subject: HostRecordStore, roots: string[], options = none) {
  const before = { ...subject.stats };
  const graph = await subject.graph(root, roots, options);
  return { graph, walks: subject.stats.walks - before.walks, reused: subject.stats.reused - before.reused };
}

async function expectFresh(subject: HostRecordStore, roots: string[], options = none) {
  const result = await graphOf(subject, roots, options);
  expect(result.graph).toEqual(await collectHostGraph(root, roots, options));
  return result;
}

beforeEach(() => {
  fixture = mkdtempSync(path.join(tmpdir(), 'vitest-cache-host-records-'));
  root = path.join(fixture, 'repo');
  records = path.join(fixture, 'records');
  mkdirSync(root);
  write('package.json', '{"name":"fixture","imports":{"#util":"./src/util.mjs"}}');
  write('vitest.config.mjs', "import { helper } from './src/helper.js';\nimport u from '#util';\nexport default {};\n");
  write('src/helper.ts', 'export const helper = 1;\n');
  write('src/util.mjs', "import './z';\nexport default 1;\n");
  write('src/z.js', 'export {};\n');
});

afterEach(() => {
  rmSync(fixture, { recursive: true, force: true });
});

test('a stable record is reused across processes, and matches a fresh walk', async () => {
  const first = await expectFresh(store(), ['vitest.config.mjs']);
  expect(first.walks).toBe(1);
  const second = await expectFresh(store(), ['vitest.config.mjs']);
  expect(second).toMatchObject({ walks: 0, reused: 1 });
});

test('a pinned fixture graph is identical through the walk, retained and stored paths', async () => {
  const digest = (graph: { files: string[]; declared: string[] }) =>
    createHash('sha256')
      .update(JSON.stringify([graph.files, graph.declared]))
      .digest('hex');
  // Computed by the pre-change resolver for this fixture.
  const pinned = '0cc2b3fc422d2c3c338689722fef606c69110757cf634ba74c8fb1ccab1a1102';
  const subject = store();
  expect(digest(await collectHostGraph(root, ['vitest.config.mjs']))).toBe(pinned);
  expect(digest((await graphOf(subject, ['vitest.config.mjs'])).graph)).toBe(pinned);
  expect(digest((await graphOf(subject, ['vitest.config.mjs'])).graph)).toBe(pinned);
  expect(digest((await graphOf(store(), ['vitest.config.mjs'])).graph)).toBe(pinned);
});

test('a new sibling that takes over a host import is discovered', async () => {
  await expectFresh(store(), ['vitest.config.mjs']);
  write('src/helper.js', 'export const helper = 2;\n');
  const after = await expectFresh(store(), ['vitest.config.mjs']);
  expect(after.walks).toBe(1);
  expect(after.graph.files).toContain('src/helper.js');
  expect(after.graph.files).not.toContain('src/helper.ts');
});

test('a failed extensionless candidate becoming present takes over', async () => {
  await expectFresh(store(), ['vitest.config.mjs']);
  write('src/z.ts', 'export {};\n');
  const after = await expectFresh(store(), ['vitest.config.mjs']);
  expect(after.walks).toBe(1);
  expect(after.graph.files).toContain('src/z.ts');
});

test('a nearer package.json with its own imports takes over', async () => {
  await expectFresh(store(), ['vitest.config.mjs']);
  write('src/package.json', '{"imports":{"#nested":"./z.js"}}');
  write('src/util.mjs', "import '#nested';\nexport default 1;\n");
  const after = await expectFresh(store(), ['vitest.config.mjs']);
  expect(after.walks).toBe(1);
  expect(after.graph.files).toContain('src/package.json');
});

test('a node_modules added in a nearer ancestor takes over a bare import', async () => {
  write('node_modules/dep/package.json', '{"name":"dep","main":"index.js"}');
  write('node_modules/dep/index.js', '');
  write('src/util.mjs', "import 'dep';\nexport default 1;\n");
  const before = await expectFresh(store(), ['vitest.config.mjs']);
  expect(before.graph.externalPaths).toEqual([path.join(root, 'node_modules', 'dep')]);
  write('src/node_modules/dep/package.json', '{"name":"dep","main":"index.js"}');
  const after = await expectFresh(store(), ['vitest.config.mjs']);
  expect(after.walks).toBe(1);
  expect(after.graph.externalPaths).toEqual([path.join(root, 'src', 'node_modules', 'dep')]);
});

test('an alias target change is discovered, by redirect or by retargeted link', async () => {
  write('targets/a.mjs', '');
  write('targets/b.mjs', "import './c.mjs';\n");
  write('targets/c.mjs', '');
  write('src/util.mjs', "import 'virtual:thing';\nexport default 1;\n");
  symlinkSync(path.join(root, 'targets', 'a.mjs'), path.join(root, 'targets', 'link.mjs'));
  const linked = {
    dynamicImports: {},
    importAliases: [{ importer: 'src/util.mjs', from: 'virtual:thing', to: 'targets/link.mjs' }]
  };
  expect((await expectFresh(store(), ['vitest.config.mjs'], linked)).graph.files).toContain('targets/a.mjs');
  rmSync(path.join(root, 'targets', 'link.mjs'));
  symlinkSync(path.join(root, 'targets', 'b.mjs'), path.join(root, 'targets', 'link.mjs'));
  const retargeted = await expectFresh(store(), ['vitest.config.mjs'], linked);
  expect(retargeted.walks).toBe(1);
  expect(retargeted.graph.files).toEqual(expect.arrayContaining(['targets/b.mjs', 'targets/c.mjs']));
  const redirected = {
    dynamicImports: {},
    importAliases: [{ importer: 'src/util.mjs', from: 'virtual:thing', to: 'targets/c.mjs' }]
  };
  const other = await expectFresh(store(), ['vitest.config.mjs'], redirected);
  expect(other.walks).toBe(1);
});

test('a host config edit is discovered', async () => {
  await expectFresh(store(), ['vitest.config.mjs']);
  write('src/extra.mjs', '');
  write('vitest.config.mjs', "import './src/extra.mjs';\nexport default {};\n");
  const after = await expectFresh(store(), ['vitest.config.mjs']);
  expect(after.walks).toBe(1);
  expect(after.graph.files).toEqual(['src/extra.mjs', 'vitest.config.mjs']);
});

test('an ignored workspace build output edit is discovered with no Git or Yarn change', async () => {
  write('packages/tool/package.json', '{"name":"@w/tool","exports":{".":"./dist/index.js"}}');
  write('packages/tool/dist/index.js', 'export default 1;\n');
  write('packages/tool/dist/extra.js', 'export default 2;\n');
  mkdirSync(path.join(root, 'node_modules', '@w'), { recursive: true });
  symlinkSync(path.join(root, 'packages', 'tool'), path.join(root, 'node_modules', '@w', 'tool'));
  write('src/util.mjs', "import '@w/tool';\nexport default 1;\n");
  expect((await expectFresh(store(), ['vitest.config.mjs'])).graph.files).not.toContain('packages/tool/dist/extra.js');
  write('packages/tool/dist/index.js', "import './extra.js';\nexport default 1;\n");
  const after = await expectFresh(store(), ['vitest.config.mjs']);
  expect(after.walks).toBe(1);
  expect(after.graph.files).toContain('packages/tool/dist/extra.js');
});

test('a declared dynamic domain is recorded with its importer, not expanded', async () => {
  write('src/util.mjs', 'await import(process.env.X);\nexport default 1;\n');
  const options = { dynamicImports: { 'src/util.mjs': ['plugins/*.mjs'] }, importAliases: [] };
  const first = await expectFresh(store(), ['vitest.config.mjs'], options);
  expect(first.graph.declared).toEqual(['plugins/*.mjs']);
  // Members are expanded by the fingerprint pass from fresh membership; the record never lists them.
  write('plugins/new.mjs', '');
  const second = await expectFresh(store(), ['vitest.config.mjs'], options);
  expect(second).toMatchObject({ walks: 0, reused: 1 });
  expect(second.graph.files).not.toContain('plugins/new.mjs');
});

test('setup mutating a host input between passes is seen by the retained record', async () => {
  const subject = store();
  await expectFresh(subject, ['vitest.config.mjs']);
  expect((await graphOf(subject, ['vitest.config.mjs'])).reused).toBe(1);
  write('src/helper.ts', "import './late.mjs';\nexport const helper = 1;\n");
  write('src/late.mjs', '');
  const after = await expectFresh(subject, ['vitest.config.mjs']);
  expect(after.walks).toBe(1);
  expect(after.graph.files).toContain('src/late.mjs');
});

test('a record of files changed within the racy window is never written', async () => {
  writeFileSync(path.join(root, 'src', 'helper.ts'), 'export const helper = 3;\n');
  const subject = new HostRecordStore(records);
  await expectFresh(subject, ['vitest.config.mjs']);
  expect((await expectFresh(subject, ['vitest.config.mjs'])).walks).toBe(1);
  expect(existsSync(records)).toBe(false);
});

test('corrupt, truncated, mismatched and unsafe records are ignored', async () => {
  await expectFresh(store(), ['vitest.config.mjs']);
  const [name] = readdirSync(records);
  if (!name) throw new Error('no record written');
  const file = path.join(records, name);
  const source = readFileSync(file, 'utf8');
  expect(parseHostRecord(source, name.replace(/\.json$/, ''))).not.toBeNull();
  expect(parseHostRecord(source, 'other')).toBeNull();
  const tampered = JSON.parse(source);
  tampered.observations.probes[path.join(root, 'x')] = 'present';
  for (const content of [source.slice(0, source.length / 2), '{}', '', JSON.stringify(tampered)]) {
    writeFileSync(file, content);
    expect((await expectFresh(store(), ['vitest.config.mjs'])).walks).toBe(1);
  }
  writeFileSync(file, source);
  chmodSync(file, 0o666);
  const unsafe = store();
  await expectFresh(unsafe, ['vitest.config.mjs']);
  expect(unsafe.stats).toMatchObject({ unsafe: 1, walks: 1 });
});

test('concurrent writers leave one valid record and correct graphs', async () => {
  const results = await Promise.all(Array.from({ length: 6 }, () => store().graph(root, ['vitest.config.mjs'], none)));
  const fresh = await collectHostGraph(root, ['vitest.config.mjs']);
  for (const result of results) expect(result).toEqual(fresh);
  const names = readdirSync(records);
  expect(names).toHaveLength(1);
  expect((await graphOf(store(), ['vitest.config.mjs'])).reused).toBe(1);
});

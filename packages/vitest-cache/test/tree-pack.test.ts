/**
 * Pin installed closure keys and prove packed tree inventories never weaken verification.
 * @summary Every mutation agrees with a memory-only recomputation; unchanged trees reuse the pack.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterEach, expect, test } from 'vitest';
import { DigestStore } from '../src/digest-store.ts';
import { FingerprintPhase } from '../src/fingerprint.ts';
import { FingerprintRuntime } from '../src/fingerprint-runtime.ts';
import { Profile, setActiveProfile } from '../src/profile.ts';
import { parseTreePack, TreeIndex } from '../src/tree-index.ts';

// Computed by the closure implementation before packed inventories existed; keys must not move.
const pinnedClosure = 'b7b514c95396066b7bb2eb6dfddd32bba3840dc4701a3c53df1c2d6dc97e397e';

const roots: string[] = [];
const runtimes: FingerprintRuntime[] = [];
afterEach(async () => {
  setActiveProfile(null);
  await Promise.all(runtimes.splice(0).map((value) => value.dispose()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(file: string, text: string, mode = 0o644) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, mode);
}

const state = (extra = '') =>
  `"tool@npm:1.0.0":\n  locations:\n    - "node_modules/tool"\n\n"dep@npm:2.0.0":\n  locations:\n    - "node_modules/dep"\n${extra}`;

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'vc-pack-'));
  roots.push(root);
  write(
    path.join(root, 'node_modules/tool/package.json'),
    '{"name":"tool","version":"1.0.0","dependencies":{"dep":"^2.0.0"},"peerDependencies":{"peer":"*"},"peerDependenciesMeta":{"peer":{"optional":true}},"optionalDependencies":{"opt":"*"}}'
  );
  write(path.join(root, 'node_modules/tool/index.js'), 'export const value = 1;\n');
  write(path.join(root, 'node_modules/tool/bin/run'), '#!/bin/sh\n', 0o755);
  symlinkSync('index.js', path.join(root, 'node_modules/tool/alias.js'));
  write(path.join(root, 'node_modules/dep/package.json'), '{"name":"dep","version":"2.0.0"}');
  write(path.join(root, 'node_modules/dep/lib/main.js'), 'module.exports = 2;\n');
  write(path.join(root, 'node_modules/dep/lib/other.js'), 'module.exports = 3;\n');
  for (const directory of ['node_modules/tool', 'node_modules/tool/bin', 'node_modules/dep', 'node_modules/dep/lib'])
    chmodSync(path.join(root, directory), 0o755);
  writeFileSync(path.join(root, 'node_modules/.yarn-state.yml'), state());
  writeFileSync(
    path.join(root, 'yarn.lock'),
    '"tool@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "tool@npm:1.0.0"\n  dependencies:\n    dep: "npm:^2.0.0"\n\n"dep@npm:^2.0.0":\n  version: 2.0.0\n  resolution: "dep@npm:2.0.0"\n\n"dep@npm:^3.0.0":\n  version: 3.0.0\n  resolution: "dep@npm:3.0.0"\n'
  );
  return root;
}

// Ground truth: no persisted records, packs or retained observations.
function truth(root: string, toolchain = ['tool']) {
  return new FingerprintPhase(root, { store: new DigestStore(null) }).packages().closure([], toolchain, root);
}

// One persistent pass as the closure worker runs it: load the project pack, digest, then flush at release.
async function pass(root: string, index: TreeIndex, toolchain = ['tool']) {
  const profile = new Profile();
  setActiveProfile(profile);
  try {
    const store = new DigestStore(path.join(root, 'digests'), { index });
    store.activePack = await index.usePack(root);
    const value = await new FingerprintPhase(root, { store }).packages().closure([], toolchain, root);
    store.activePack = null;
    await index.flush();
    return { value, counters: profile.snapshot().counters, reused: store.stats.reused };
  } finally {
    setActiveProfile(null);
  }
}

function packFiles(root: string) {
  const folder = path.join(root, 'digests/packs');
  return readdirSync(folder)
    .filter((name) => name.endsWith('.pack'))
    .map((name) => path.join(folder, name));
}

// Real two-second racy guard: let the fixture age before the records that should be reusable.
const age = () => setTimeout(2100);

test('closure keys stay pinned through memory, persistent, packed and worker paths', async () => {
  const root = fixture();
  expect(await truth(root)).toBe(pinnedClosure);
  await age();
  expect((await pass(root, new TreeIndex(path.join(root, 'digests')))).value).toBe(pinnedClosure);
  const reloaded = await pass(root, new TreeIndex(path.join(root, 'digests')));
  expect(reloaded.value).toBe(pinnedClosure);
  expect(reloaded.counters['pack.loaded']).toBe(1);
  expect(reloaded.counters['records.digest.reads'] ?? 0).toBe(0);
  expect(reloaded.reused).toBe(2);
  const runtime = new FingerprintRuntime(root, path.join(root, 'digests'));
  runtimes.push(runtime);
  for (let index = 0; index < 2; index++) {
    const phase = runtime.phase();
    expect(await runtime.closure(phase, [], ['tool'], root)).toBe(pinnedClosure);
    await runtime.release(phase);
  }
});

test('a retained index reuses the pack, stored declarations and native inputs across passes', async () => {
  const root = fixture();
  await age();
  const index = new TreeIndex(path.join(root, 'digests'));
  await pass(root, index);
  await pass(root, index);
  const third = await pass(root, index);
  expect(third.value).toBe(pinnedClosure);
  expect(third.counters['tree.indexHits']).toBe(2);
  expect(third.counters['manifest.reused']).toBe(2);
  expect(third.counters['bytes.manifests'] ?? 0).toBe(0);
  expect(third.counters['native.preparedReused']).toBe(2);
  expect(third.counters['writes.treePacks'] ?? 0).toBe(0);
  // Every pass still checks every member on disk.
  expect(third.counters['native.paths']).toBeGreaterThan(0);
});

const mutations: Record<string, (root: string) => void> = {
  'edited installed member': (root) => write(path.join(root, 'node_modules/dep/lib/main.js'), 'module.exports = 22;\n'),
  'same-size edit with restored mtime': (root) => {
    const file = path.join(root, 'node_modules/dep/lib/main.js');
    const before = statSync(file);
    writeFileSync(file, 'module.exports = 9;\n');
    utimesSync(file, before.atime, before.mtime);
  },
  chmod: (root) => chmodSync(path.join(root, 'node_modules/dep/lib/main.js'), 0o755),
  'symlink retarget': (root) => {
    unlinkSync(path.join(root, 'node_modules/tool/alias.js'));
    symlinkSync('bin/run', path.join(root, 'node_modules/tool/alias.js'));
  },
  'manifest declaration with the same size': (root) => {
    const file = path.join(root, 'node_modules/tool/package.json');
    const before = statSync(file);
    writeFileSync(file, readFileSync(file, 'utf8').replace('"opt":"*"', '"ops":"*"'));
    utimesSync(file, before.atime, before.mtime);
  },
  'changed install state': (root) => {
    // The same tree now belongs to a different lock resolution.
    writeFileSync(path.join(root, 'node_modules/.yarn-state.yml'), state().replace('dep@npm:2.0.0', 'dep@npm:3.0.0'));
  },
  'nearer dependency': (root) => {
    write(path.join(root, 'node_modules/tool/node_modules/dep/package.json'), '{"name":"dep","version":"3.0.0"}');
    writeFileSync(
      path.join(root, 'node_modules/.yarn-state.yml'),
      state('\n"dep@npm:3.0.0":\n  locations:\n    - "node_modules/tool/node_modules/dep"\n')
    );
  }
};

test.each(Object.keys(mutations))('%s agrees with a fresh recomputation', async (name) => {
  const root = fixture();
  await age();
  const index = new TreeIndex(path.join(root, 'digests'));
  expect((await pass(root, index)).value).toBe(pinnedClosure);
  expect((await pass(root, index)).reused).toBe(2);
  mutations[name]?.(root);
  const expected = await truth(root);
  expect(expected).not.toBe(pinnedClosure);
  // Same worker and a fresh worker that loads only the pack.
  expect((await pass(root, index)).value).toBe(expected);
  expect((await pass(root, new TreeIndex(path.join(root, 'digests')))).value).toBe(expected);
});

test('racy records are never reused, even when the stored metadata matches', async () => {
  const root = fixture();
  const index = new TreeIndex(path.join(root, 'digests'));
  // No aging: every member is within the racy window of its record.
  expect((await pass(root, index)).value).toBe(pinnedClosure);
  const file = path.join(root, 'node_modules/dep/lib/main.js');
  const before = statSync(file, { bigint: true });
  writeFileSync(file, 'module.exports = 9;\n');
  const after = statSync(file, { bigint: true });
  const second = await pass(root, index);
  expect(second.reused).toBe(0);
  expect(second.value).toBe(await truth(root));
  expect(after.size).toBe(before.size);
});

test('a newly reached package is verified and added to the pack', async () => {
  const root = fixture();
  write(path.join(root, 'node_modules/extra/package.json'), '{"name":"extra","version":"1.0.0"}');
  writeFileSync(
    path.join(root, 'node_modules/.yarn-state.yml'),
    state('\n"extra@npm:1.0.0":\n  locations:\n    - "node_modules/extra"\n')
  );
  writeFileSync(
    path.join(root, 'yarn.lock'),
    `${readFileSync(path.join(root, 'yarn.lock'), 'utf8')}\n"extra@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "extra@npm:1.0.0"\n`
  );
  await age();
  const index = new TreeIndex(path.join(root, 'digests'));
  await pass(root, index);
  write(path.join(root, 'node_modules/extra/index.js'), 'export {};\n');
  const reached = await pass(root, index, ['tool', 'extra']);
  expect(reached.value).toBe(await truth(root, ['tool', 'extra']));
  expect(reached.counters['writes.treePacks']).toBe(1);
  const [file] = packFiles(root);
  expect(file).toBeDefined();
  expect(parseTreePack(readFileSync(file ?? ''))?.size).toBe(3);
});

test('uninstalled packages are pruned from the pack', async () => {
  const root = fixture();
  write(path.join(root, 'node_modules/extra/package.json'), '{"name":"extra","version":"1.0.0"}');
  writeFileSync(
    path.join(root, 'node_modules/.yarn-state.yml'),
    state('\n"extra@npm:1.0.0":\n  locations:\n    - "node_modules/extra"\n')
  );
  writeFileSync(
    path.join(root, 'yarn.lock'),
    `${readFileSync(path.join(root, 'yarn.lock'), 'utf8')}\n"extra@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "extra@npm:1.0.0"\n`
  );
  await age();
  const index = new TreeIndex(path.join(root, 'digests'));
  await pass(root, index, ['tool', 'extra']);
  const [file] = packFiles(root);
  expect(parseTreePack(readFileSync(file ?? ''))?.size).toBe(3);
  rmSync(path.join(root, 'node_modules/extra'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules/.yarn-state.yml'), state());
  const pruned = await pass(root, index);
  expect(pruned.value).toBe(pinnedClosure);
  expect(pruned.counters['writes.treePacks']).toBe(1);
  expect(parseTreePack(readFileSync(file ?? ''))?.size).toBe(2);
});

test.each(['truncated', 'corrupt', 'garbage', 'empty'])('a %s pack is ignored and recomputed', async (damage) => {
  const root = fixture();
  await age();
  await pass(root, new TreeIndex(path.join(root, 'digests')));
  const [file] = packFiles(root);
  if (!file) throw new Error('missing pack');
  const bytes = readFileSync(file);
  if (damage === 'truncated') truncateSync(file, Math.floor(bytes.length / 2));
  else if (damage === 'corrupt') {
    const changed = Buffer.from(bytes);
    const offset = changed.lastIndexOf('"digest":"') + 10;
    changed[offset] = changed[offset] === 0x30 ? 0x31 : 0x30;
    writeFileSync(file, changed);
  } else writeFileSync(file, damage === 'empty' ? '' : '{"kind":"vitest-cache-tree-pack","schema":1}\n[]');
  const index = new TreeIndex(path.join(root, 'digests'));
  const result = await pass(root, index);
  expect(result.value).toBe(pinnedClosure);
  expect(result.counters['pack.loaded'] ?? 0).toBe(0);
  expect(result.counters['writes.treePacks']).toBe(1);
  expect(parseTreePack(readFileSync(file))?.size).toBe(2);
});

test('concurrent writers leave one valid pack and correct results', async () => {
  const root = fixture();
  await age();
  const writers = Array.from({ length: 6 }, () => new TreeIndex(path.join(root, 'digests')));
  const results = await Promise.all(writers.map((index) => pass(root, index)));
  for (const result of results) expect(result.value).toBe(pinnedClosure);
  expect(readdirSync(path.join(root, 'digests/packs'))).toHaveLength(1);
  const [file] = packFiles(root);
  expect(parseTreePack(readFileSync(file ?? ''))?.size).toBe(2);
  const reader = await pass(root, new TreeIndex(path.join(root, 'digests')));
  expect(reader.value).toBe(pinnedClosure);
  expect(reader.counters['pack.loaded']).toBe(1);
});

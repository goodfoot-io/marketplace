/**
 * Exercise the production fingerprint runtime against real files.
 * @summary Verify byte parity, pinned key hashes, phase freshness, admission order and failure reuse.
 */
import { hash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterEach, expect, test } from 'vitest';
import { DigestStore } from '../src/digest-store.ts';
import { canonicalDigest, FingerprintPhase, inputsDigest } from '../src/fingerprint.ts';
import { FingerprintRuntime } from '../src/fingerprint-runtime.ts';

const roots: string[] = [];
const runtimes: FingerprintRuntime[] = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'vc-'));
  roots.push(root);
  return root;
}
function runtime(root: string) {
  const value = new FingerprintRuntime(root, path.join(root, 'digests'));
  runtimes.push(value);
  return value;
}
function installed(root: string) {
  const directory = path.join(root, 'node_modules/tool');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'package.json'), '{"name":"tool","version":"1.0.0"}');
  writeFileSync(path.join(directory, 'index.js'), 'export const value = 1;');
  writeFileSync(
    path.join(root, 'node_modules/.yarn-state.yml'),
    '"tool@npm:1.0.0":\n  locations:\n    - "node_modules/tool"\n'
  );
  writeFileSync(path.join(root, 'yarn.lock'), '"tool@npm:1.0.0":\n  resolution: "tool@npm:1.0.0"\n');
  return directory;
}
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((value) => value.dispose()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('local and installed jobs preserve exact binary, Unicode, mode and symlink framing', async () => {
  const root = fixture();
  const directory = installed(root);
  mkdirSync(path.join(root, 'inputs'));
  writeFileSync(path.join(root, 'inputs/é雪'), Buffer.from([0, 255, 4, 13, 10]));
  chmodSync(path.join(root, 'inputs/é雪'), 0o755);
  mkdirSync(path.join(root, 'inputs/empty'));
  symlinkSync('é雪', path.join(root, 'inputs/link'));
  writeFileSync(path.join(directory, 'é雪'), Buffer.from([7, 0, 252]));
  symlinkSync('é雪', path.join(directory, 'link'));
  const proxy = runtime(root);
  const phase = proxy.phase();
  const declarations = ['inputs/**'];
  const execution = { selected: ['é雪'], flags: [], environment: [['EXAMPLE', '雪']] };
  const original = new FingerprintPhase(root, { store: new DigestStore(null) });
  const [local, closure] = await Promise.all([
    proxy.local(phase, ['absent'], declarations, [], execution),
    proxy.closure(phase, [], ['tool'], root)
  ]);
  expect(local.inputs).toEqual(await original.inputDigests(['absent'], declarations));
  expect(local.inputDigest).toBe(inputsDigest(local.inputs, declarations));
  expect(local.execution).toBe(hash('sha256', JSON.stringify(execution), 'hex'));
  expect(closure).toBe(await original.packages().closure([], ['tool'], root));
  const key = [local.execution, local.inputDigest, closure, null];
  expect([execution, key].map((value) => proxy.digestJson(value))).toEqual(
    [execution, key].map((value) => hash('sha256', JSON.stringify(value), 'hex'))
  );
  expect(await proxy.release(phase)).toBe(local.inputs.size);
});

test.each(['bytes', 'mode', 'membership', 'link'])(
  'fresh local phases observe %s changes without retaining earlier stat observations',
  async (mutation) => {
    const root = fixture();
    mkdirSync(path.join(root, 'inputs'));
    writeFileSync(path.join(root, 'inputs/first'), 'first');
    writeFileSync(path.join(root, 'inputs/other'), 'other');
    symlinkSync('first', path.join(root, 'inputs/link'));
    const proxy = runtime(root);
    const observe = async () => {
      const phase = proxy.phase();
      const result = await proxy.local(phase, [], ['inputs/**'], [], {});
      await proxy.release(phase);
      return result.inputDigest;
    };
    const before = await observe();
    expect(await observe()).toBe(before);
    if (mutation === 'bytes') writeFileSync(path.join(root, 'inputs/first'), 'equal');
    else if (mutation === 'mode') chmodSync(path.join(root, 'inputs/first'), 0o755);
    else if (mutation === 'membership') writeFileSync(path.join(root, 'inputs/new'), 'new');
    else {
      unlinkSync(path.join(root, 'inputs/link'));
      symlinkSync('other', path.join(root, 'inputs/link'));
    }
    expect(await observe()).not.toBe(before);
  }
);

test.each(['bytes', 'mode', 'membership', 'link', 'lock', 'manifest', 'state', 'retarget', 'replacement'])(
  'fresh installed phases observe %s changes after warm snapshot reuse',
  async (mutation) => {
    const root = fixture();
    const directory = installed(root);
    writeFileSync(path.join(directory, 'first'), 'first');
    writeFileSync(path.join(directory, 'other'), 'other');
    symlinkSync('first', path.join(directory, 'link'));
    const proxy = runtime(root);
    const observe = async () => {
      const phase = proxy.phase();
      try {
        return await proxy.closure(phase, [], ['tool'], root);
      } finally {
        await proxy.release(phase);
      }
    };
    const before = await observe();
    expect(await observe()).toBe(before);
    if (mutation === 'bytes') writeFileSync(path.join(directory, 'first'), 'equal');
    else if (mutation === 'mode') chmodSync(path.join(directory, 'first'), 0o755);
    else if (mutation === 'membership') writeFileSync(path.join(directory, 'new'), 'new');
    else if (mutation === 'link') {
      unlinkSync(path.join(directory, 'link'));
      symlinkSync('other', path.join(directory, 'link'));
    } else if (mutation === 'lock') {
      writeFileSync(
        path.join(root, 'yarn.lock'),
        '"tool@npm:1.0.0":\n  resolution: "tool@npm:1.0.0"\n  checksum: changed\n'
      );
    } else if (mutation === 'state') {
      writeFileSync(
        path.join(root, 'node_modules/.yarn-state.yml'),
        '"tool@npm:2.0.0":\n  locations:\n    - "node_modules/tool"\n'
      );
      await expect(observe()).rejects.toThrow('missing exact Yarn lock entry');
      writeFileSync(
        path.join(root, 'node_modules/.yarn-state.yml'),
        '"tool@npm:1.0.0":\n  locations:\n    - "node_modules/tool"\n'
      );
      expect(await observe()).toBe(before);
      return;
    } else if (mutation === 'retarget' || mutation === 'replacement') {
      renameSync(directory, path.join(root, 'original'));
      const target = mutation === 'retarget' ? path.join(root, 'replacement') : directory;
      mkdirSync(target);
      writeFileSync(path.join(target, 'package.json'), '{"name":"tool","version":"1.0.0"}');
      writeFileSync(path.join(target, 'index.js'), 'export const changed = true;');
      if (mutation === 'retarget') symlinkSync(target, directory);
    } else {
      writeFileSync(path.join(directory, 'package.json'), '{"name":"tool","dependencies":{"missing":"*"}}');
      await expect(observe()).rejects.toThrow('unresolved required dependency missing');
      writeFileSync(path.join(directory, 'package.json'), '{"name":"tool","version":"1.0.0"}');
      expect(await observe()).toBe(before);
      return;
    }
    expect(await observe()).not.toBe(before);
  }
);

test('local phases observe real executable bytes and live PATH changes between phases', async () => {
  const root = fixture();
  const savedPath = process.env.PATH;
  for (const [name, bytes] of [
    ['first', 'first'],
    ['other', 'other']
  ]) {
    mkdirSync(path.join(root, name));
    writeFileSync(path.join(root, name, 'vc-tool'), bytes, { mode: 0o755 });
  }
  const proxy = runtime(root);
  const observe = async () => {
    const phase = proxy.phase();
    const result = await proxy.local(phase, [], [], ['vc-tool'], {});
    await proxy.release(phase);
    return result.executables;
  };
  try {
    process.env.PATH = path.join(root, 'first');
    const before = await observe();
    expect(await observe()).toBe(before);
    writeFileSync(path.join(root, 'first/vc-tool'), 'equal');
    expect(await observe()).not.toBe(before);
    process.env.PATH = path.join(root, 'other');
    expect(await observe()).not.toBe(before);
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

// Values computed by the worker-thread backend before it was removed (plan-v3 section 6). The in-process
// backend must reproduce them byte for byte, or every stored result key would change silently.
test('in-process key hashing reproduces the former worker hashes byte for byte', async () => {
  const invocation = {
    node: 'v24.0.0',
    vitest: '4.0.0',
    platform: 'linux',
    arch: 'arm64',
    execArgv: ['--conditions=<repo>'],
    options: { run: true, reporter: ['default'] },
    config: 'vitest.config.ts',
    root: 'packages/a',
    env: [
      ['CI', '1'],
      ['<cache directory>', '/tmp']
    ]
  };
  const execution = {
    project: 'unit',
    root: 'packages/a',
    file: 'packages/a/x.test.ts',
    pool: 'forks',
    isolate: true,
    env: [['A', 'é雪\u0000']],
    lines: null,
    name: ['^a$', 'u'],
    ids: null,
    tags: null,
    selection: null
  };
  const components = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), null];
  const proxy = runtime(fixture());
  const phase = proxy.phase();
  const local = await proxy.local(phase, [], [], [], execution);
  await proxy.release(phase);
  expect(proxy.digestJson(invocation)).toBe('f6785596d24ff5227eccab5d6c5e050ab60a34780c5e3c3cc72b2aef93437d78');
  expect(local.execution).toBe('3a0bc6934e6d51b0f0fedf35f7675d1da88e8d98ee46df8f1fa68695b99a8327');
  expect(local.inputDigest).toBe('33cf525d4656f837e4a2ee84993aedbe4497a9153c1fa9c40f3e6bf5689a17df');
  expect(proxy.digestJson(components)).toBe('f26809da1b306303331832570b2e0fedb232f4f2b3de9343ec299e2c495bd60d');
  expect(canonicalDigest(components)).toBe(proxy.digestJson(components));
});

test('each role runs commands in call order, continues after operation errors and stops at disposal', async () => {
  const root = fixture();
  mkdirSync(path.join(root, 'inputs'));
  writeFileSync(path.join(root, 'inputs/file'), 'file');
  const proxy = runtime(root);
  const phase = proxy.phase();
  const completed: number[] = [];
  const requests = Array.from({ length: 8 }, (_, index) =>
    proxy.local(phase, ['inputs/file'], [], [], { index }).then((value) => {
      completed.push(index);
      return value.execution;
    })
  );
  expect(await Promise.all(requests)).toEqual(Array.from({ length: 8 }, (_, index) => canonicalDigest({ index })));
  expect(completed).toEqual(Array.from({ length: 8 }, (_, index) => index));
  await expect(proxy.local(phase, [], [], [], { value: 1n })).rejects.toThrow('BigInt');
  expect((await proxy.local(phase, [], [], [], 'restored')).execution).toBe(canonicalDigest('restored'));
  await proxy.release(phase);
  const pending = proxy.local(proxy.phase(), ['inputs/file'], [], [], {});
  const queued = proxy.local(proxy.phase(), ['inputs/file'], [], [], {});
  const disposed = proxy.dispose();
  expect(proxy.reusable).toBe(false);
  await expect(pending).rejects.toThrow('closed');
  await expect(queued).rejects.toThrow('closed');
  await disposed;
  await expect(proxy.closure(proxy.phase(), [], [], root)).rejects.toThrow('closed');
});

test('a release touches only the roles its phase used', async () => {
  const root = fixture();
  installed(root);
  writeFileSync(path.join(root, 'input'), 'input');
  const proxy = runtime(root);
  const local = proxy.phase();
  await proxy.local(local, ['input'], [], [], {});
  expect(await proxy.release(local)).toBe(1);
  const closure = proxy.phase();
  await proxy.closure(closure, [], ['tool'], root);
  expect(await proxy.release(closure)).toBe(0);
  expect(await proxy.release(proxy.phase())).toBe(0);
  expect(proxy.stats.filesRead).toBe(1);
});

test('failed local observations do not memoize rejection or stale positive results', async () => {
  const root = fixture();
  mkdirSync(path.join(root, 'inputs'));
  symlinkSync('.', path.join(root, 'inputs/cycle'));
  const proxy = runtime(root);
  const phase = proxy.phase();
  for (let retry = 0; retry < 2; retry++)
    await expect(proxy.local(phase, [], ['inputs/**'], [], {})).rejects.toThrow('symlink cycle');
  unlinkSync(path.join(root, 'inputs/cycle'));
  writeFileSync(path.join(root, 'inputs/fixed'), 'fixed');
  const value = await proxy.local(phase, [], ['inputs/**'], [], {});
  expect(value.inputs.size).toBe(1);
  expect(await proxy.release(phase)).toBe(1);
});

test('warm closure rereads metadata while reusing completed digests without reading file bytes', async () => {
  const root = fixture();
  installed(root);
  const proxy = runtime(root);
  // Preserve the real two-second racy guard; never forge metadata timestamps.
  await setTimeout(2100);
  const first = proxy.phase();
  const digest = await proxy.closure(first, [], ['tool'], root);
  await proxy.release(first);
  const cold = proxy.stats;
  expect(cold.computed).toBe(1);
  expect(cold.bytesRead).toBeGreaterThan(0);
  const second = proxy.phase();
  expect(await proxy.closure(second, [], ['tool'], root)).toBe(digest);
  await proxy.release(second);
  const warm = proxy.stats;
  expect(warm.reused - cold.reused).toBe(1);
  expect(warm.filesStatted - cold.filesStatted).toBeGreaterThan(0);
  expect(warm.bytesRead - cold.bytesRead).toBe(0);
  expect(warm.computed - cold.computed).toBe(0);
  expect(warm.directoriesRead - cold.directoriesRead).toBe(0);
});

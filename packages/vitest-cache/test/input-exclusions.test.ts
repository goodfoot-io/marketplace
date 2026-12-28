/**
 * Verify `!` exclusions in declared input lists with isolated temporary fixtures.
 *
 * @summary Verify `!` exclusions in declared input lists with isolated temporary fixtures.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { validateContract } from '../src/contract.ts';
import { scopeDeclarations } from '../src/declarations.ts';
import { DigestStore } from '../src/digest-store.ts';
import { FingerprintPhase, fingerprintFiles } from '../src/fingerprint.ts';

let root: string;

function put(relative: string, content = relative) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/**
 * Expand lists the way a key does: each list is scoped before the lists are merged.
 *
 * @param lists - Contract lists, each with its own exclusions.
 * @returns Sorted input leaves of all lists.
 */
function expand(...lists: string[][]) {
  return new FingerprintPhase(root, { store: new DigestStore(null) }).expand(lists.flatMap(scopeDeclarations));
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'vitest-cache-exclusions-'));
  for (const file of ['docs/a.md', 'docs/b.txt', 'docs/gen/.hidden', 'docs/gen/deep/c.md']) put(file);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test('exclusions remove files and whole directories wherever they appear in the list', async () => {
  for (const exclusion of ['!docs/gen', '!docs/gen/', '!docs/gen/**', '!./docs/gen'])
    for (const glob of ['docs', 'docs/**', 'docs/**/*'])
      expect(await expand([exclusion, glob]), `${glob} ${exclusion}`).toEqual(['docs/a.md', 'docs/b.txt']);
  expect(await expand(['docs/gen/deep/*', '!docs/gen'])).toEqual([]);
  expect(await expand(['docs/**', '!**/*.md'])).toEqual(['docs/b.txt', 'docs/gen/.hidden', 'docs/gen/deep/']);
});

test('an exclusion leaves the inputs of other lists alone', async () => {
  expect(await expand(['docs/**', '!docs/gen', '!docs/a.md'], ['docs/a.md'])).toEqual(['docs/a.md', 'docs/b.txt']);
});

test('excluded symlink targets are not expanded', async () => {
  put('target/file.txt');
  symlinkSync('../target', path.join(root, 'docs', 'link'));
  expect(await expand(['docs/*', '!docs/gen', '!docs/link/**'])).toEqual(['docs/a.md', 'docs/b.txt', 'docs/link']);
  expect(await expand(['docs', '!docs/gen', '!docs/link/**'])).toEqual(['docs/a.md', 'docs/b.txt', 'docs/link']);
  expect(await expand(['docs', '!docs/gen', '!docs/link'])).toEqual(['docs/a.md', 'docs/b.txt']);
});

test('excluded files never change the key; included files and the exclusions themselves do', async () => {
  const key = (list: string[]) => fingerprintFiles(root, [], scopeDeclarations(list));
  const list = ['docs/**', '!docs/gen/**'];
  const before = await key(list);
  put('docs/gen/deep/c.md', 'edited');
  put('docs/gen/new.md');
  expect(await key(list)).toBe(before);
  rmSync(path.join(root, 'docs/gen'), { recursive: true });
  expect(await key(list)).toBe(before);
  expect(await key(['docs/**', '!docs/other/**'])).not.toBe(before);
  put('docs/a.md', 'edited');
  expect(await key(list)).not.toBe(before);
});

test('a file imported by the test stays an input when a declared list excludes it', async () => {
  const phase = new FingerprintPhase(root, { store: new DigestStore(null) });
  const inputs = await phase.inputDigests(['docs/a.md'], scopeDeclarations(['docs/*.*', '!docs/a.md']));
  expect([...inputs.keys()]).toEqual(['docs/a.md', 'docs/b.txt']);
});

test('leading extended globs and escaped names still select inputs', async () => {
  put('!name.md');
  expect(await expand(['!(docs)'])).toEqual(['!name.md']);
  expect(await expand(['./!name.md'])).toEqual(['!name.md']);
});

test('lists without exclusions keep their declaration text', () => {
  expect(scopeDeclarations(['b/**', 'a/**'])).toEqual(['b/**', 'a/**']);
});

test('the contract accepts exclusions in glob lists and rejects ineffective or unsafe ones', async () => {
  const list = ['docs/**', '!docs/gen/**'];
  const contract = {
    all: list,
    projects: { unit: list },
    files: { 'a.test.ts': list },
    fallback: list,
    dynamicImports: { 'a.ts': list }
  };
  expect(validateContract(contract)).toBe(contract);
  expect(() => validateContract({ files: { 'a.test.ts': ['!docs/**'] } })).toThrow('files.a.test.ts only excludes');
  for (const entry of ['!', '!!docs/**']) expect(() => validateContract({ all: ['docs', entry] })).toThrow('exclusion');
  for (const entry of ['!/docs', '!../docs'])
    expect(() => validateContract({ all: ['docs', entry] })).toThrow('non-repository path');
  expect(() => validateContract({ all: ['docs\0!docs/a.md'] })).toThrow('invalid entry');
  for (const field of ['roots', 'hostRoots', 'wrangler'])
    expect(() => validateContract({ [field]: { all: ['a.ts', '!b.ts'] } })).toThrow('cannot exclude');
  expect(() => validateContract({ opaqueImports: ['a.js', '!b.js'] })).toThrow('cannot exclude');
  const phase = new FingerprintPhase(root, { store: new DigestStore(null) });
  await expect(phase.expand(['!docs/**'])).rejects.toThrow('unsafe declared test input');
});

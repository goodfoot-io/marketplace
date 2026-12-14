/**
 * Verify the shared cache folder location and its GOODFOOT_VITEST_CACHE_DIR override.
 *
 * @summary Verify the shared cache folder location and its GOODFOOT_VITEST_CACHE_DIR override.
 */

import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { CACHE_DIRECTORY_VARIABLE, sharedCacheFolder } from '../src/shared-digest-root.ts';

let temporary: string;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  temporary = realpathSync(mkdtempSync(path.join(tmpdir(), 'vitest-cache-location-')));
  for (const name of [CACHE_DIRECTORY_VARIABLE, 'TMPDIR']) saved.set(name, process.env[name]);
  delete process.env[CACHE_DIRECTORY_VARIABLE];
  // os.tmpdir() reads TMPDIR on each call; keep the default folder out of the real temporary directory.
  process.env.TMPDIR = temporary;
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(temporary, { recursive: true, force: true });
});

/**
 * Create a committed repository with one linked worktree.
 * @returns Physical main root, linked worktree root and common Git directory.
 */
function repository() {
  const main = path.join(temporary, 'main');
  const linked = path.join(temporary, 'linked');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', main], { timeout: 5000 });
  writeFileSync(path.join(main, 'file'), 'content');
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5000 });
  git(main, ['add', '.']);
  git(main, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'f']);
  git(main, ['worktree', 'add', '--quiet', '--detach', linked]);
  const common = realpathSync(path.resolve(linked, git(linked, ['rev-parse', '--git-common-dir']).trim()));
  return { main, linked, common };
}

test('the default folder is in the temporary directory, named by the common Git directory and shared by linked worktrees', async () => {
  const { main, linked, common } = repository();
  const expected = path.join(tmpdir(), 'goodfoot-vitest-cache', hash('sha256', common, 'hex'));
  expect(expected.startsWith(temporary)).toBe(true);
  expect(await sharedCacheFolder(common, main)).toBe(expected);
  expect(await sharedCacheFolder(common, linked)).toBe(expected);
  expect(statSync(expected).mode & 0o777).toBe(0o700);
});

test('an absolute override holds a folder named by the common Git directory hash', async () => {
  const { main, common } = repository();
  const base = path.join(temporary, 'shared');
  process.env[CACHE_DIRECTORY_VARIABLE] = base;
  const folder = await sharedCacheFolder(common, main);
  expect(folder).toBe(path.join(base, hash('sha256', common, 'hex')));
  expect(statSync(folder).isDirectory()).toBe(true);
});

test('a relative override resolves against the repository root, not the working directory', async () => {
  const { linked, common } = repository();
  process.env[CACHE_DIRECTORY_VARIABLE] = 'relative-cache';
  const folder = await sharedCacheFolder(common, linked);
  expect(process.cwd()).not.toBe(linked);
  expect(folder).toBe(path.join(linked, 'relative-cache', hash('sha256', common, 'hex')));
});

test('an empty override fails instead of falling back to the default', async () => {
  const { main, common } = repository();
  process.env[CACHE_DIRECTORY_VARIABLE] = '';
  await expect(sharedCacheFolder(common, main)).rejects.toThrow('GOODFOOT_VITEST_CACHE_DIR is empty');
  expect(() => statSync(path.join(tmpdir(), 'goodfoot-vitest-cache'))).toThrow();
});

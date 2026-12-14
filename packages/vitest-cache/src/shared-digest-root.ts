/**
 * Locate repository-shared stat-validated digest storage.
 *
 * @summary Locate repository-shared stat-validated digest storage.
 */
import { hash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { ownedDirectory } from './publication.ts';

/** Overrides the cache folder's base directory; a relative value resolves against the repository root. */
export const CACHE_DIRECTORY_VARIABLE = 'GOODFOOT_VITEST_CACHE_DIR';

function digest(value: string) {
  return hash('sha256', value, 'hex');
}

/**
 * The cache folder shared by every worktree of the repository at `commonGitDirectory`. It is a subfolder named by a hash of the common Git directory, so one base can serve several repositories. The base is `<temporary directory>/goodfoot-vitest-cache` by default, which does not persist where the temporary directory does not; `GOODFOOT_VITEST_CACHE_DIR` replaces it, for example with persistent storage. A `digests` subfolder here backs a `DigestStore` (see `digest-store.ts`) of stat-validated file and installed-package-tree digests; any tool that fingerprints content for this repository -- not only Vitest's own result cache -- uses the same subfolder rather than paying to rehash unchanged bytes once per tool or per worktree. This folder is shared, cross-process state: nothing here deletes it, and callers must not either.
 *
 * @param commonGitDirectory - Physical common Git directory shared across repository worktrees.
 * @param repositoryRoot - Physical worktree root that a relative override resolves against.
 * @returns Owned shared cache folder for that exact common Git directory.
 * @throws For an empty override, missing POSIX UID, unsafe folder or filesystem failure.
 */
export async function sharedCacheFolder(commonGitDirectory: string, repositoryRoot: string) {
  const configured = process.env[CACHE_DIRECTORY_VARIABLE];
  if (configured === '') throw new Error(`${CACHE_DIRECTORY_VARIABLE} is empty`);
  const base =
    configured === undefined
      ? path.join(os.tmpdir(), 'goodfoot-vitest-cache')
      : path.resolve(repositoryRoot, configured);
  return ownedDirectory(path.join(base, digest(commonGitDirectory)));
}

/**
 * Bind the `!` exclusions of one declared input list to that list's own globs.
 *
 * Lists from different contract fields are merged, deduplicated and sorted
 * before they are expanded. Each glob therefore carries its list's exclusions
 * in its own text, so an exclusion can never remove another list's inputs or
 * the inputs the cache adds itself.
 *
 * @summary Bind the `!` exclusions of one declared input list to that list's own globs.
 */
import path from 'node:path';

/** One input glob and the exclusions of the list that declared it. */
export type InputDeclaration = { glob: string; exclusions: string[] };

/**
 * Whether a list entry excludes inputs. A leading `!(` is an extended glob, which selects inputs.
 *
 * @param entry - One declared list entry.
 * @returns True for `!<glob>` entries.
 */
export function isExclusion(entry: string): boolean {
  return entry.startsWith('!') && !entry.startsWith('!(');
}

/**
 * Attach a list's exclusions to each of its globs as `glob\0!exclusion\0!exclusion`. A list without exclusions is returned unchanged, so its result keys are too.
 *
 * @param list - One validated contract list.
 * @returns One declaration per glob, independent of where the exclusions appear in the list.
 */
export function scopeDeclarations(list: string[]): string[] {
  const exclusions = [...new Set(list.filter(isExclusion))].sort();
  return list.filter((entry) => !isExclusion(entry)).map((glob) => [glob, ...exclusions].join('\0'));
}

/**
 * Split a declaration produced by `scopeDeclarations`.
 *
 * @param declaration - Declaration text.
 * @returns Its glob and normalized exclusion globs without their `!`.
 * @throws For an exclusion that is not attached to a glob, or a path outside the repository.
 */
export function parseDeclaration(declaration: string): InputDeclaration {
  const [glob = '', ...attached] = declaration.split('\0');
  const exclusions = attached.map((exclusion) => exclusion.slice(1));
  if (
    isExclusion(glob) ||
    [glob, ...exclusions].some((item) => path.isAbsolute(item) || item.split(/[\\/]/).includes('..'))
  )
    throw new Error(`unsafe declared test input: ${declaration.replaceAll('\0', ' ')}`);
  return { glob, exclusions: exclusions.map((exclusion) => path.posix.normalize(exclusion)) };
}

/**
 * Build the exclusion test for logical input paths. Directories are passed with a trailing slash, so `dir`, `dir/` and `dir/**` all exclude a directory.
 *
 * @param exclusions - Normalized exclusion globs.
 * @returns Predicate for one repository-relative path; it does not look at parent directories.
 */
export function exclusionTest(exclusions: string[]): (relative: string) => boolean {
  return (relative) => {
    const normalized = path.posix.normalize(relative);
    return exclusions.some((exclusion) => path.posix.matchesGlob(normalized, exclusion));
  };
}

/**
 * Holds the vitest cache contract in `vitest.cache.json` to what the tests
 * actually read at runtime. A test that loads the bundled skill from
 * `skills/` reads files no import graph shows, so the cache can only rerun it
 * after a skill edit if its entry declares `packages/archil-mcp/skills/**`.
 * This check finds every such test by following its relative imports, and
 * fails when its entry does not declare the bundle.
 *
 * The check itself reads every module it follows as a file, so it holds its
 * own entry to the same rule: each file it reads must match one of the globs
 * its entry declares, or a cached pass could be replayed after an edit it
 * never saw. Globs are matched with Node's `path.matchesGlob`, the engine
 * behind the `fs.glob` that vitest-cache expands declarations with.
 *
 * @summary Cache-contract check that every test loading the bundled skill declares it, and that the check declares what it reads
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, matchesGlob, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));
const REPOSITORY = join(PACKAGE, "../..");
const CONTRACT_FILE = "packages/archil-mcp/vitest.cache.json";
const SELF = "packages/archil-mcp/tests/cache-contract.test.ts";
const SKILLS_INPUT = "packages/archil-mcp/skills/**";
/** A call that reads the bundle from disk. */
const LOADS_BUNDLE = /\b(?:bundledSkillsRoot|loadBundledSkills)\(/u;
/** A spawned entry point, which loads the bundle when it serves. */
const SPAWNS_MAIN = /join\([^)]*"src\/main\.ts"\)/u;
/** A static or dynamic relative import, as the sources write them. */
const RELATIVE_IMPORT = /(?:from\s+|import\()\s*"(\.{1,2}\/[^"]+)\.js"/gu;

/** What following one entry's relative imports found. */
interface Traversal {
  /** Repository-relative paths of every module read, the entry included. */
  read: string[];
  /** Whether any of them loads the bundle or spawns the entry point. */
  readsBundle: boolean;
}

/**
 * Follow a test file's relative imports to the end, reading each module once.
 *
 * @param entry - Repository-relative path of the test file, as the contract names it
 * @returns Every module read, and whether one of them reads the bundled skill
 */
function traverse(entry: string): Traversal {
  const read = new Set<string>();
  let readsBundle = false;
  const pending = [join(REPOSITORY, entry)];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const file = relative(REPOSITORY, path);
    if (read.has(file)) continue;
    read.add(file);
    const text = readFileSync(path, "utf8");
    if (LOADS_BUNDLE.test(text) || SPAWNS_MAIN.test(text)) readsBundle = true;
    for (const match of text.matchAll(RELATIVE_IMPORT)) pending.push(normalize(join(dirname(path), `${match[1]}.ts`)));
  }
  return { read: [...read], readsBundle };
}

/**
 * The files this check reads that none of `globs` declares.
 *
 * @param entries - Contract entries whose imports the check follows
 * @param globs - The input globs the check's own entry declares
 * @returns Repository-relative paths read but not declared, sorted
 */
function undeclaredReads(entries: readonly string[], globs: readonly string[]): string[] {
  const read = new Set<string>([CONTRACT_FILE]);
  for (const entry of entries) for (const file of traverse(entry).read) read.add(file);
  return [...read].filter((file) => !globs.some((glob) => matchesGlob(file, glob))).sort();
}

describe("vitest cache contract", () => {
  const contract = JSON.parse(readFileSync(join(REPOSITORY, CONTRACT_FILE), "utf8")) as {
    files: Record<string, string[]>;
  };
  const entries = Object.keys(contract.files);

  it("has an entry for every unit test file", () => {
    const declared = new Set(entries);
    const files = readdirSync(join(PACKAGE, "tests")).filter((name) => name.endsWith(".test.ts"));
    for (const name of files) expect(declared.has(`packages/archil-mcp/tests/${name}`), name).toBe(true);
  });

  it("declares the skills bundle for every test that loads it", () => {
    const readers = entries.filter((entry) => traverse(entry).readsBundle);
    // Guard against a detector that silently matches nothing.
    expect(readers).toEqual(expect.arrayContaining(["packages/archil-mcp/tests/tasks.test.ts"]));
    for (const entry of readers) expect(contract.files[entry], entry).toContain(SKILLS_INPUT);
  });

  it("declares every file this check reads as an input of its own entry", () => {
    expect(undeclaredReads(entries, contract.files[SELF] ?? [])).toEqual([]);
  });

  it("reports the files it reads outside its declared globs", () => {
    // Control: without scripts/**, the docs scripts docs.test.ts imports are read but undeclared.
    const withoutScripts = (contract.files[SELF] ?? []).filter((glob) => glob !== "packages/archil-mcp/scripts/**");
    expect(undeclaredReads(entries, withoutScripts)).toEqual(
      expect.arrayContaining([
        "packages/archil-mcp/scripts/docs/guide.ts",
        "packages/archil-mcp/scripts/docs/render.ts",
      ]),
    );
  });
});

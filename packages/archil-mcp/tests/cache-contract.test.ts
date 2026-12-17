/**
 * Holds the vitest cache contract in `vitest.cache.json` to what the tests
 * actually read at runtime. A test that loads the bundled skill from
 * `skills/` reads files no import graph shows, so the cache can only rerun it
 * after a skill edit if its entry declares `packages/archil-mcp/skills/**`.
 * This check finds every such test by following its relative imports, and
 * fails when its entry does not declare the bundle.
 *
 * @summary Cache-contract check that every test loading the bundled skill declares it as an input
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));
const SKILLS_INPUT = "packages/archil-mcp/skills/**";
/** A call that reads the bundle from disk. */
const LOADS_BUNDLE = /\b(?:bundledSkillsRoot|loadBundledSkills)\(/u;
/** A spawned entry point, which loads the bundle when it serves. */
const SPAWNS_MAIN = /join\([^)]*"src\/main\.ts"\)/u;
/** A static or dynamic relative import, as the sources write them. */
const RELATIVE_IMPORT = /(?:from\s+|import\()\s*"(\.{1,2}\/[^"]+)\.js"/gu;

/**
 * Whether a module, or any module it imports relatively, reads the bundled skill.
 *
 * @param path - Absolute path of a TypeScript module
 * @param seen - Modules already visited, so import cycles end
 * @returns True when the module or one of its relative imports loads the bundle or spawns the entry point
 */
function readsBundle(path: string, seen: Set<string>): boolean {
  if (seen.has(path)) return false;
  seen.add(path);
  const text = readFileSync(path, "utf8");
  if (LOADS_BUNDLE.test(text) || SPAWNS_MAIN.test(text)) return true;
  for (const match of text.matchAll(RELATIVE_IMPORT)) {
    const target = normalize(join(dirname(path), `${match[1]}.ts`));
    if (readsBundle(target, seen)) return true;
  }
  return false;
}

describe("vitest cache contract", () => {
  const contract = JSON.parse(readFileSync(join(PACKAGE, "vitest.cache.json"), "utf8")) as {
    files: Record<string, string[]>;
  };

  it("has an entry for every unit test file", () => {
    const declared = new Set(Object.keys(contract.files));
    const files = readdirSync(join(PACKAGE, "tests")).filter((name) => name.endsWith(".test.ts"));
    for (const name of files) expect(declared.has(`packages/archil-mcp/tests/${name}`), name).toBe(true);
  });

  it("declares the skills bundle for every test that loads it", () => {
    const readers = Object.keys(contract.files).filter((entry) =>
      readsBundle(join(PACKAGE, entry.replace(/^packages\/archil-mcp\//u, "")), new Set()),
    );
    // Guard against a detector that silently matches nothing.
    expect(readers).toEqual(expect.arrayContaining(["packages/archil-mcp/tests/tasks.test.ts"]));
    for (const entry of readers) expect(contract.files[entry], entry).toContain(SKILLS_INPUT);
  });
});

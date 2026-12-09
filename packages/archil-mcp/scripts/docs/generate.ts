/**
 * Regenerates the source-derived documentation in place.
 *
 *   yarn run docs           rewrite generated blocks and files
 *   yarn run docs --check   exit 1 if any of them are out of date
 *
 * @summary Command-line entry point that rewrites or verifies source-derived documentation
 */
import { readFileSync, writeFileSync } from "node:fs";
import { BLOCK_FILES, fillBlocks, WHOLE_FILES } from "./render.js";

const root = new URL("../../", import.meta.url);
const check = process.argv.includes("--check");
const stale: string[] = [];

function read(file: string): string | undefined {
  try {
    return readFileSync(new URL(file, root), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function update(file: string, expected: string): void {
  if (read(file) === expected) return;
  stale.push(file);
  if (!check) writeFileSync(new URL(file, root), expected);
}

for (const file of BLOCK_FILES) {
  const current = read(file);
  if (current === undefined) throw new Error(`${file} is missing.`);
  update(file, fillBlocks(current, file));
}
for (const [file, render] of Object.entries(WHOLE_FILES)) update(file, render());

if (check && stale.length > 0) {
  process.stderr.write(`Out of date: ${stale.join(", ")}. Run: yarn workspace @goodfoot/archil-mcp run docs\n`);
  process.exit(1);
}
process.stdout.write(stale.length === 0 ? "Docs are up to date.\n" : `Updated: ${stale.join(", ")}\n`);

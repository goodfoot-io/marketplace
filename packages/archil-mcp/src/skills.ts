/**
 * The skill bundled in the package's `skills/` folder, served through the MCP
 * Skills extension (`io.modelcontextprotocol/skills`). Only serve.ts imports
 * this module, so the shell and `cp` never load it.
 *
 * The catalog loads with `strict: true` and must then hold exactly the one
 * bundled skill: a missing, invalid or extra skill is a packaging defect that
 * stops the server from starting rather than a skill silently dropped. The
 * bundle is read into memory once at startup, so a running server keeps
 * serving the bytes it started with even if the package is replaced on disk.
 *
 * @summary Locate, snapshot, load and verify the bundled skills catalog
 */

import { type FileUrlToPathOptions, fileURLToPath } from "node:url";
import { SkillCatalog, type SkillFileEntry, type SkillFiles } from "@modelcontextprotocol/server/ext/skills";
import { nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";
import type { Logger } from "./logging.js";

/** The `SKILL.md` URI of the bundled skill; later content keeps this URI. */
export const BUNDLED_SKILL_URI = "skill://archil-mcp/SKILL.md";
/** The bundled skill's `name`, which equals its folder name. */
const BUNDLED_SKILL_NAME = "archil-mcp";

/**
 * The package's `skills/` folder for a module at `moduleUrl`. From source
 * (`src/skills.ts`) it is one level up; built (`build/dist/src/skills.js`,
 * also when installed) it is three levels up. The layout is told apart by
 * URL strings, which always use `/`, so the check holds on Windows too.
 *
 * @param moduleUrl - `import.meta.url` of this module, or any URL in the same layout
 * @param options - Passed to `fileURLToPath`; `windows` fixes the path style instead of following the platform
 * @returns Absolute filesystem path of the folder holding the bundled skills, with a trailing separator
 */
export function skillsRootFor(moduleUrl: string, options?: FileUrlToPathOptions): string {
  const built = new URL(".", moduleUrl).href.endsWith("/build/dist/src/");
  return fileURLToPath(new URL(built ? "../../../skills/" : "../skills/", moduleUrl), options);
}

/**
 * The package's `skills/` folder, resolved from this module's location.
 *
 * @returns Absolute filesystem path of the folder holding the bundled skills
 */
export function bundledSkillsRoot(): string {
  return skillsRootFor(import.meta.url);
}

/**
 * Read every listing and file the catalog can reach from `files` into memory
 * and serve them from there. Each listing keeps its entry kinds, so symlinks
 * and special files stay `unsupported`, and a listing or read that fails is
 * recorded and fails again at the same call, so the catalog reports it
 * exactly as it would from storage. Dot-prefixed entries are listed but not
 * descended into or read, because the catalog skips them.
 *
 * @param files - The storage adapter to copy, such as `nodeSkillFiles(root)`
 * @returns An adapter that never touches storage again
 */
async function snapshotSkillFiles(files: SkillFiles): Promise<SkillFiles> {
  const listings = new Map<string, SkillFileEntry[] | { error: unknown }>();
  const contents = new Map<string, Uint8Array | { error: unknown }>();
  const visit = async (dir: string): Promise<void> => {
    let entries: SkillFileEntry[];
    try {
      entries = await files.list(dir);
    } catch (error) {
      listings.set(dir, { error });
      return;
    }
    listings.set(dir, entries);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.kind === "directory") await visit(path);
      else if (entry.kind === "file")
        contents.set(
          path,
          await files.read(path).then(
            (bytes) => bytes.slice(),
            (error: unknown) => ({ error }),
          ),
        );
    }
  };
  await visit("");
  return {
    async list(dir) {
      const listing = listings.get(dir);
      if (listing === undefined) throw new Error(`no such directory: ${dir}`);
      if (!Array.isArray(listing)) throw listing.error;
      return listing.map((entry) => ({ ...entry }));
    },
    async read(path) {
      const content = contents.get(path);
      if (content === undefined) throw new Error(`no such file: ${path}`);
      if (!(content instanceof Uint8Array)) throw content.error;
      return content;
    },
  };
}

/**
 * Snapshot the bundled skills, load them strictly and check that the catalog
 * holds exactly the bundled skill. Catalog warnings go to the logger, never to
 * stdout; under `strict` a problem is thrown instead of warned about.
 *
 * @param logger - Receives `skills.warning` for each catalog warning and `skills.loaded` on success
 * @param root - Folder of skill folders; the package's own `skills/` by default
 * @returns The catalog, ready to pass in the `extensions` of every server instance
 * @throws {Error} When the catalog cannot be loaded or holds anything but the one bundled skill
 */
export async function loadBundledSkills(logger: Logger, root: string = bundledSkillsRoot()): Promise<SkillCatalog> {
  const catalog = await SkillCatalog.load(await snapshotSkillFiles(nodeSkillFiles(root)), {
    strict: true,
    onWarning: (warning) => logger.event("skills.warning", { path: warning.path, message: warning.message }),
  });
  const entries = catalog.entries;
  const only = entries[0];
  if (entries.length !== 1 || only?.uri !== BUNDLED_SKILL_URI || only.frontmatter.name !== BUNDLED_SKILL_NAME) {
    const found = entries.length === 0 ? "no skills" : entries.map((entry) => entry.uri).join(", ");
    throw new Error(`the bundled skills in ${root} must be exactly ${BUNDLED_SKILL_URI}; found ${found}.`);
  }
  logger.event("skills.loaded", { count: entries.length, root });
  return catalog;
}

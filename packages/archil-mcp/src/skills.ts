/**
 * The skill bundled in the package's `skills/` folder, served through the MCP
 * Skills extension (`io.modelcontextprotocol/skills`). Only serve.ts imports
 * this module, so the shell and `cp` never load it.
 *
 * The catalog loads with `strict: true` and must then hold exactly the one
 * bundled skill: a missing, invalid or extra skill is a packaging defect that
 * stops the server from starting rather than a skill silently dropped.
 *
 * @summary Locate, load and verify the bundled skills catalog
 */

import { fileURLToPath } from "node:url";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import type { Logger } from "./logging.js";

/** The `SKILL.md` URI of the bundled skill; later content keeps this URI. */
export const BUNDLED_SKILL_URI = "skill://archil-mcp/SKILL.md";
/** The bundled skill's `name`, which equals its folder name. */
const BUNDLED_SKILL_NAME = "archil-mcp";

/**
 * The package's `skills/` folder. From source (`src/skills.ts`) it is one
 * level up; built (`build/dist/src/skills.js`, also when installed) it is
 * three levels up. The layout is told apart by URL strings, which always use
 * `/`, so the check holds on Windows too.
 *
 * @returns Absolute filesystem path of the folder holding the bundled skills
 */
export function bundledSkillsRoot(): string {
  const built = new URL(".", import.meta.url).href.endsWith("/build/dist/src/");
  return fileURLToPath(new URL(built ? "../../../skills/" : "../skills/", import.meta.url));
}

/**
 * Load the bundled skills catalog strictly and check that it holds exactly
 * the bundled skill. Catalog warnings go to the logger, never to stdout.
 *
 * @param logger - Receives `skills.warning` for each catalog warning and `skills.loaded` on success
 * @param root - Folder of skill folders; the package's own `skills/` by default
 * @returns The catalog, ready to attach to an unconnected server
 * @throws {Error} When the catalog cannot be loaded or holds anything but the one bundled skill
 */
export async function loadBundledSkills(logger: Logger, root: string = bundledSkillsRoot()): Promise<SkillCatalog> {
  const catalog = await loadSkills(root, {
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

/**
 * Packs the package the way a release would and runs the tarball through
 * `npx`, the launcher users and MCP clients start it with. It checks the
 * tarball's contents (the executable entry point with its shebang, the
 * schema, the docs, the changelog and the bundled skill, and nothing from
 * tests, scripts, sources or env files), the packed manifest, that
 * `--version` and every command's `--help` exit 0 with the text the source
 * defines, and that the packed server, started against unreachable Archil
 * endpoints with a placeholder key, serves exactly the bundled skill through
 * `skills/list`, lists every one of its files, and that reading each file
 * verifies against its size and digest.
 *
 *   yarn workspace @goodfoot/archil-mcp run smoke:pack          check and clean up
 *   yarn workspace @goodfoot/archil-mcp run smoke:pack --keep   keep the temporary directory
 *
 * `npx` runs with its own empty cache, home and working directory, and with
 * no `ARCHIL_` or package-manager variables, so nothing from this checkout or
 * this machine's npm setup can stand in for what the tarball provides. The
 * first `npx` run installs the dependencies from the registry, so the check
 * needs network access. It never publishes anything.
 *
 * @summary Pack the package and smoke-test the tarball through npx in an isolated environment
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { CONFIG_USAGE, COPY_USAGE, INIT_USAGE, SHELL_USAGE, USAGE } from "../src/config.js";
import { BUNDLED_SKILL_URI } from "../src/skills.js";

const packageDir = new URL("../", import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { version: string };
const keep = process.argv.includes("--keep");

/**
 * Every file of the bundled skill, relative to its folder. The tarball must
 * hold each, and the packed server must list each and serve it verified.
 */
const SKILL_FILES = [
  "SKILL.md",
  "references/checkouts-and-git.md",
  "references/disk-behaviour.md",
  "references/following-and-recovery.md",
  "references/sizing.md",
] as const;

/** Entries the tarball must contain, relative to its `package/` root. */
const REQUIRED_ENTRIES = [
  "package.json",
  "README.md",
  "CHANGELOG.md",
  "archil-mcp.schema.json",
  "docs/configuration.md",
  "docs/results.md",
  "docs/tools.json",
  ...SKILL_FILES.map((file) => `skills/archil-mcp/${file}`),
  "build/dist/src/main.js",
];

/** Paths that must never be packed: sources, tests, scripts, env files and local build state. */
const FORBIDDEN_ENTRY = /^(?:src|tests|scripts|node_modules)\/|(?:^|\/)\.env(?:\.|$)|\.tsbuildinfo$|^vitest[.\w]*$/u;

/** Each launch to run through npx and the exact standard output it must print. */
const LAUNCHES: ReadonlyArray<{ args: string[]; stdout: string }> = [
  { args: ["--version"], stdout: `${manifest.version}\n` },
  { args: ["--help"], stdout: `${USAGE}\n` },
  { args: ["shell", "--help"], stdout: `${SHELL_USAGE}\n` },
  { args: ["cp", "--help"], stdout: `${COPY_USAGE}\n` },
  { args: ["config", "--help"], stdout: `${CONFIG_USAGE}\n` },
  { args: ["init", "--help"], stdout: `${INIT_USAGE}\n` },
];

const failures: string[] = [];

/**
 * Records one check's outcome and prints it.
 *
 * @param ok - Whether the check passed
 * @param label - What was checked
 * @param detail - Why it failed, printed only on failure
 */
function check(ok: boolean, label: string, detail = ""): void {
  if (ok) {
    process.stdout.write(`ok    ${label}\n`);
    return;
  }
  failures.push(label);
  process.stdout.write(`FAIL  ${label}${detail === "" ? "" : `\n      ${detail.replaceAll("\n", "\n      ")}`}\n`);
}

/**
 * Runs a command to completion and fails the whole check when it cannot be started.
 *
 * @param command - Program to run
 * @param args - Its arguments
 * @param options - Working directory and environment
 * @param options.cwd - Directory to run in
 * @param options.env - Complete environment for the child
 * @returns Exit status, standard output and standard error
 * @throws {Error} When the command cannot be started
 */
function run(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { ...options, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error !== undefined) throw new Error(`could not run ${command}: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Builds the environment npx runs in: this process's environment without
 * Archil settings or package-manager state, with a private home, config
 * directory and npm cache under `root`.
 *
 * @param root - Temporary directory that holds the private home and cache
 * @returns The child environment
 */
function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(?:ARCHIL_|npm_|YARN_|BERRY_|PROJECT_CWD$|INIT_CWD$|NODE_OPTIONS$)/iu.test(name)) continue;
    env[name] = value;
  }
  const home = join(root, "home");
  mkdirSync(join(home, ".config"), { recursive: true });
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    npm_config_cache: join(root, "npm-cache"),
    npm_config_userconfig: join(home, ".npmrc"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
  };
}

/**
 * Starts the packed server through npx against unreachable Archil endpoints
 * and checks that a Skills-aware client finds exactly the bundled skill, that
 * its entry lists exactly the skill's files, and that reading each verifies
 * against its size and digest. The key is a placeholder: serving the skill
 * must never need Archil.
 *
 * @param tarball - The packed package
 * @param root - Temporary directory for the server's state directory
 * @param cwd - Empty working directory, so no `.env` is read
 * @param env - The isolated environment npx runs in
 */
async function checkSkills(tarball: string, root: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const label = "npx -y <tarball> serves the bundled skill";
  const serverEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined) serverEnv[name] = value;
  serverEnv.ARCHIL_API_KEY = "key-smoke-pack-placeholder-0123456789";
  let stderr = "";
  const transport = new StdioClientTransport({
    command: "npx",
    args: [
      "-y",
      `file:${tarball}`,
      "--disk-id=dsk-smoke",
      `--state-dir=${join(root, "state")}`,
      "--base-url=https://127.0.0.1:9",
      "--s3-base-url=https://127.0.0.1:9",
    ],
    cwd,
    env: serverEnv,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "smoke-pack", version: manifest.version });
  try {
    await client.connect(transport);
    const skills = new SkillsClient(client);
    const listing = await skills.list();
    const uris = listing.skills.map((skill) => skill.uri);
    const [entry] = listing.skills;
    const expected = SKILL_FILES.map((file) => `skill://archil-mcp/${file}`).sort();
    const listed = entry === undefined || entry.resources === "dynamic" ? [] : entry.resources;
    const resources = listed.map((resource) => resource.uri).sort();
    const unverified: string[] = [];
    if (entry !== undefined) {
      for (const uri of resources) if ((await skills.read(entry, uri)).verified !== true) unverified.push(uri);
    }
    check(
      skills.supported &&
        listing.invalid.length === 0 &&
        uris.length === 1 &&
        uris[0] === BUNDLED_SKILL_URI &&
        resources.join("\n") === expected.join("\n") &&
        unverified.length === 0,
      label,
      `supported: ${String(skills.supported)}\nlisted: ${uris.join(", ") || "none"}\ninvalid: ${listing.invalid.length}\nresources: ${resources.join(", ") || "none"}\nexpected: ${expected.join(", ")}\nunverified: ${unverified.join(", ") || "none"}`,
    );
  } catch (error) {
    check(false, label, `${error instanceof Error ? error.message : String(error)}\nstderr: ${stderr.trim()}`);
  } finally {
    await client.close();
  }
}

/**
 * Packs the package, inspects the tarball and runs it through npx.
 *
 * @param root - Temporary directory for the tarball, cache and working directory
 */
async function smoke(root: string): Promise<void> {
  const tarball = join(root, "archil-mcp.tgz");
  const packed = run("yarn", ["pack", "--out", tarball], { cwd: packageDir });
  check(packed.status === 0, "yarn pack", packed.stdout + packed.stderr);
  if (packed.status !== 0) return;

  const listing = run("tar", ["-tzf", tarball], { cwd: root });
  check(listing.status === 0, "tarball lists", listing.stderr);
  const entries = listing.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.replace(/^package\//u, ""));
  for (const entry of REQUIRED_ENTRIES) check(entries.includes(entry), `tarball contains ${entry}`);
  const forbidden = entries.filter((entry) => FORBIDDEN_ENTRY.test(entry));
  check(forbidden.length === 0, "tarball has no sources, tests, scripts or env files", forbidden.join("\n"));

  const entry = run("tar", ["-xzOf", tarball, "package/build/dist/src/main.js"], { cwd: root });
  check(entry.stdout.startsWith("#!/usr/bin/env node\n"), "entry point starts with a node shebang");

  const packedManifest = run("tar", ["-xzOf", tarball, "package/package.json"], { cwd: root }).stdout;
  const parsed = JSON.parse(packedManifest) as { version?: string; bin?: unknown };
  check(parsed.version === manifest.version, "packed manifest has the package version", String(parsed.version));
  check(parsed.bin === "build/dist/src/main.js", "packed manifest bin points at the entry point", String(parsed.bin));
  check(!packedManifest.includes("workspace:"), "packed manifest has no workspace: ranges");

  const cwd = join(root, "cwd");
  mkdirSync(cwd);
  const env = isolatedEnv(root);
  for (const launch of LAUNCHES) {
    const label = `npx -y <tarball> ${launch.args.join(" ")}`;
    const result = run("npx", ["-y", `file:${tarball}`, ...launch.args], { cwd, env });
    const detail = `exit ${String(result.status)}\nstderr: ${result.stderr.trim()}\nstdout: ${result.stdout.slice(0, 400)}`;
    check(result.status === 0 && result.stdout === launch.stdout, label, detail);
  }
  await checkSkills(tarball, root, cwd, env);
}

const root = mkdtempSync(join(tmpdir(), "archil-mcp-smoke-"));
try {
  await smoke(root);
} catch (error) {
  failures.push("smoke run");
  process.stdout.write(`FAIL  ${error instanceof Error ? error.message : String(error)}\n`);
} finally {
  if (keep) process.stdout.write(`kept  ${root}\n`);
  else rmSync(root, { recursive: true, force: true });
}
if (failures.length > 0) {
  process.stdout.write(`\n${failures.length} check(s) failed.\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("\nThe packed package runs through npx.\n");
}

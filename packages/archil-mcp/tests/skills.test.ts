/**
 * Builds the server the way `startServer` does, with the bundled skill loaded
 * strictly once and passed to every instance in `extensions` through
 * `serveMcp`, over fakes whose backend always fails.
 * Checks the catalog and how its folder is located, what a Skills-aware client
 * and a plain client see, that serving the skill never reaches the backend or
 * the files on disk after startup, that a broken bundle fails closed and is
 * recorded in the diagnostics log, and that the skill body stays in step with
 * the README.
 *
 * @summary Tests of the bundled skill served through the MCP Skills extension
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { SkillCatalogError } from "@modelcontextprotocol/server/ext/skills";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { DomainError } from "../src/errors.js";
import { startServer } from "../src/serve.js";
import type { ServerEra } from "../src/server.js";
import { BUNDLED_SKILL_URI, bundledSkillsRoot, loadBundledSkills, skillsRootFor } from "../src/skills.js";
import { StartupError } from "../src/startup.js";
import { SilentLogger } from "./support/fakes.js";
import {
  type Connection,
  closeConnections,
  connectServer,
  discoverRequest,
  initializeRequest,
  startStdioServer,
} from "./support/mcp.js";

// A pass-through spy, so a test can count how often the catalog is loaded; every other test sees the real loader.
vi.mock("../src/skills.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/skills.js")>();
  return { ...actual, loadBundledSkills: vi.fn(actual.loadBundledSkills) };
});

const SKILL_BODY = [
  "Opening a file on an Archil disk asks the Archil server each time (about a millisecond), except beneath a `checkoutPaths` checkout, where the client answers locally, so file-heavy commands run markedly faster with `checkoutPaths` on the narrowest subtrees they read.",
  "",
  "## Shell habits",
  "",
  "- Chain dependent steps with `&&`. Commands run with `pipefail` on but `errexit` off, so after `;` the next step still runs and the exit code is the last command's: `yarn build > log; echo $?` reports `echo`, not the build.",
  "- `pipefail` makes a pipeline fail when any stage fails, so `rg foo | wc -l` with `rg` missing no longer exits 0. It also means `| head` can give exit code 141 (SIGPIPE) when the producer keeps writing after `head` stops reading; `set +o pipefail` turns it off for one command.",
  "- Stop your own background processes by PID (`kill $!`) or with `terminate_process`, never `pkill -f` on text from the command: the pattern can match other commands of yours, and `pkill bash` or `kill 0` stops the command's own shell.",
].join("\n");

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

const directories: string[] = [];
afterEach(async () => {
  await closeConnections();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 * Build the server as `startServer` does, through `serveMcp` with the bundled
 * skills passed in `extensions`, over a backend that fails like a bad key,
 * and connect a client of the chosen era.
 *
 * @param root - Folder of skill folders; the package's own by default
 * @param era - The client's protocol era; legacy by default
 * @returns The connected client, the fakes and the backend call count
 */
function connect(root?: string, era: ServerEra = "legacy"): Promise<Connection> {
  return connectServer({
    era,
    ...(root === undefined ? {} : { skillsRoot: root }),
    backend: async () => {
      throw new DomainError("PROVIDER_REJECTED", "The API key was rejected.");
    },
  });
}

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "archil-mcp-skills-"));
  directories.push(directory);
  return directory;
}

/**
 * Write a skill folder under `root`.
 *
 * @param root - Folder of skill folders
 * @param folder - The skill's folder name
 * @param name - The `name` in its frontmatter
 * @param body - The text after the frontmatter
 */
function writeSkill(root: string, folder: string, name: string, body = "Body."): void {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "SKILL.md"), `---\nname: ${name}\ndescription: A test skill.\n---\n\n${body}\n`);
}

describe("bundled catalog", () => {
  it("holds exactly the archil-mcp skill and logs the count", async () => {
    const logger = new SilentLogger();
    const catalog = await loadBundledSkills(logger);
    expect(catalog.entries.map((entry) => [entry.uri, entry.frontmatter.name])).toEqual([
      [BUNDLED_SKILL_URI, "archil-mcp"],
    ]);
    expect(logger.events).toEqual([{ name: "skills.loaded", fields: { count: 1, root: bundledSkillsRoot() } }]);
  });

  it("resolves the package's skills folder from source", () => {
    expect(bundledSkillsRoot()).toBe(fileURLToPath(new URL("../skills/", import.meta.url)));
  });

  it.each([
    ["a source module", "file:///repo/packages/archil-mcp/src/skills.ts", false, "/repo/packages/archil-mcp/skills/"],
    [
      "an installed module",
      "file:///home/u/.npm/_npx/abc/node_modules/@goodfoot/archil-mcp/build/dist/src/skills.js",
      false,
      "/home/u/.npm/_npx/abc/node_modules/@goodfoot/archil-mcp/skills/",
    ],
    [
      "a path with an escaped space",
      "file:///home/u/my%20work/archil-mcp/build/dist/src/skills.js",
      false,
      "/home/u/my work/archil-mcp/skills/",
    ],
    [
      "a source tree under a build folder",
      "file:///build/archil-mcp/src/skills.ts",
      false,
      "/build/archil-mcp/skills/",
    ],
    [
      "an installed module on Windows",
      "file:///C:/Users/u/AppData/Local/npm-cache/_npx/abc/node_modules/@goodfoot/archil-mcp/build/dist/src/skills.js",
      true,
      "C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\@goodfoot\\archil-mcp\\skills\\",
    ],
  ])("locates the skills folder for %s", (_layout, moduleUrl, windows, expected) => {
    expect(skillsRootFor(moduleUrl, { windows })).toBe(expected);
  });
});

describe("a client that supports the Skills extension", () => {
  it.each(["legacy", "modern"] as const)("lists, gets and reads the skill with a verified digest (%s)", async (era) => {
    const { client } = await connect(undefined, era);
    expect(client.getServerCapabilities()?.extensions).toHaveProperty(["io.modelcontextprotocol/skills"]);
    const skills = new SkillsClient(client);
    expect(skills.supported).toBe(true);
    expect(skills.directoryRead).toBe(true);

    const listing = await skills.list();
    expect(listing.invalid).toEqual([]);
    expect(listing.skills.map((skill) => skill.uri)).toEqual([BUNDLED_SKILL_URI]);
    const [entry] = listing.skills;
    if (entry === undefined) throw new Error("no skill listed");
    const bytes = readFileSync(new URL("../skills/archil-mcp/SKILL.md", import.meta.url));
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    expect(entry.resources).toEqual([{ uri: BUNDLED_SKILL_URI, digest, size: bytes.byteLength }]);

    expect((await skills.get(BUNDLED_SKILL_URI)).skill).toEqual(entry);

    const file = await skills.read(entry);
    expect(file.verified).toBe(true);
    expect(file.frontmatter).toMatchObject({ name: "archil-mcp" });
    expect(file.body?.trim()).toBe(SKILL_BODY);

    const raw = await client.readResource({ uri: BUNDLED_SKILL_URI });
    const [content] = raw.contents;
    if (content === undefined || !("text" in content)) throw new Error("SKILL.md was not returned as text");
    expect(`sha256:${createHash("sha256").update(content.text, "utf8").digest("hex")}`).toBe(digest);
  });
});

describe("a client that does not use the Skills extension", () => {
  it("initializes, lists and calls tools and lists resources and templates without errors", async () => {
    const { client } = await connect();
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    const result = (await client.callTool({ name: "list_processes", arguments: {} })) as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("PROVIDER_REJECTED");
    expect((await client.listResources()).resources.map((resource) => resource.uri)).toEqual([BUNDLED_SKILL_URI]);
    expect((await client.listResourceTemplates()).resourceTemplates.map((template) => template.uriTemplate)).toEqual([
      "skill://{+path}",
    ]);
  });
});

describe("independence from Archil", () => {
  it("serves the skill without asking the backend", async () => {
    const { client, backendCalls } = await connect();
    const skills = new SkillsClient(client);
    const [entry] = (await skills.list()).skills;
    if (entry === undefined) throw new Error("no skill listed");
    await skills.get(BUNDLED_SKILL_URI);
    await skills.read(entry);
    await client.readResource({ uri: BUNDLED_SKILL_URI });
    expect(backendCalls()).toBe(0);
  });
});

describe("the startup snapshot", () => {
  it("keeps serving the bytes loaded at startup after the file on disk changes", async () => {
    const root = scratch();
    writeSkill(root, "archil-mcp", "archil-mcp", "Loaded at startup.");
    const { client } = await connect(root);
    writeSkill(root, "archil-mcp", "archil-mcp", "Replaced on disk afterwards.");
    const skills = new SkillsClient(client);
    const [entry] = (await skills.list()).skills;
    if (entry === undefined) throw new Error("no skill listed");
    const file = await skills.read(entry);
    expect(file.verified).toBe(true);
    expect(file.body?.trim()).toBe("Loaded at startup.");
    const raw = await client.readResource({ uri: BUNDLED_SKILL_URI });
    expect(raw.contents[0]).toMatchObject({ text: expect.stringContaining("Loaded at startup.") });
  });
});

describe("loading at startup", () => {
  it("loads the catalog once, before the transport, however many instances the connection builds", async () => {
    const load = vi.mocked(loadBundledSkills);
    load.mockClear();
    const server = await startStdioServer(scratch());
    expect(load).toHaveBeenCalledTimes(1);
    // A server/discover probe builds a modern instance; the initialize fallback discards it and builds a legacy one.
    server.io.write(discoverRequest(1));
    const [discovered] = await server.io.next(1);
    expect(JSON.parse(discovered ?? "{}")).toMatchObject({
      result: { capabilities: { extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } } } },
    });
    server.io.write(initializeRequest(2));
    const [initialized] = await server.io.next(2);
    expect(JSON.parse(initialized ?? "{}")).toMatchObject({
      result: { capabilities: { extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } } } },
    });
    server.io.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    server.io.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "skills/list", params: {} }));
    expect(JSON.parse((await server.io.next(3)).at(-1) ?? "{}")).toMatchObject({
      result: { skills: [{ uri: BUNDLED_SKILL_URI }] },
    });
    server.stdin.end();
    expect(await server.running.closed).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("a broken bundle fails closed", () => {
  it("rejects a missing root", async () => {
    await expect(loadBundledSkills(new SilentLogger(), join(scratch(), "missing"))).rejects.toThrow(SkillCatalogError);
  });

  it("rejects an empty root and logs the catalog warning instead of writing it to the console", async () => {
    const warn = vi.spyOn(console, "warn");
    try {
      const logger = new SilentLogger();
      const root = scratch();
      await expect(loadBundledSkills(logger, root)).rejects.toThrow(
        `the bundled skills in ${root} must be exactly ${BUNDLED_SKILL_URI}; found no skills.`,
      );
      expect(logger.events.map((event) => event.name)).toEqual(["skills.warning"]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects a skill whose name differs from its folder", async () => {
    const root = scratch();
    writeSkill(root, "archil-mcp", "other-name");
    await expect(loadBundledSkills(new SilentLogger(), root)).rejects.toThrow(SkillCatalogError);
  });

  it("rejects a skill that contains a symbolic link", async () => {
    const root = scratch();
    writeSkill(root, "archil-mcp", "archil-mcp");
    symlinkSync(join(root, "archil-mcp", "SKILL.md"), join(root, "archil-mcp", "linked.md"));
    await expect(loadBundledSkills(new SilentLogger(), root)).rejects.toThrow(SkillCatalogError);
  });

  it("rejects a second skill next to the bundled one", async () => {
    const root = scratch();
    writeSkill(root, "archil-mcp", "archil-mcp");
    writeSkill(root, "extra", "extra");
    await expect(loadBundledSkills(new SilentLogger(), root)).rejects.toThrow(
      `found ${BUNDLED_SKILL_URI}, skill://extra/SKILL.md.`,
    );
  });
});

describe("a failed skill load at startup", () => {
  it("records the catalog's reason as server.start_failed in the diagnostics log", async () => {
    const directory = scratch();
    const logFile = join(directory, "diag.jsonl");
    const config = parseConfig(
      [
        "--disk-id=dsk-test",
        `--state-dir=${join(directory, "state")}`,
        `--spool-dir=${directory}`,
        `--log=${logFile}`,
        "--base-url=https://127.0.0.1:9",
        "--s3-base-url=https://127.0.0.1:9",
        "--no-env-file",
      ],
      { ARCHIL_API_KEY: "key-test", HOME: directory },
      directory,
    );
    const missing = join(directory, "missing-skills");
    const started = startServer(config, { stdin: new PassThrough(), stdout: new PassThrough() }, missing);
    await expect(started).rejects.toThrow(StartupError);
    await expect(started).rejects.toThrow(/cannot be listed/u);
    const events = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.map((event) => event.event)).not.toContain("server.ready");
    const failed = events.filter((event) => event.event === "server.start_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.reason).toMatch(/cannot be listed/u);
    expect(failed[0]?.reason).toContain(missing);
  });
});

describe("the skill body", () => {
  it("keeps the README's load-bearing clauses", () => {
    const readme = read("README.md");
    const file = read("skills/archil-mcp/SKILL.md");
    for (const clause of [
      "asks the Archil server each time (about a millisecond)",
      "the client answers locally, so file-heavy commands",
      "markedly faster with `checkoutPaths` on the narrowest subtrees they read",
    ]) {
      expect(file).toContain(clause);
      expect(readme).toContain(clause);
    }
  });
});

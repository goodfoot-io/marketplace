/**
 * Builds the server the way `startServer` does, with the bundled skill loaded
 * strictly once and passed to every instance in `extensions` through
 * `serveMcp`, over fakes whose backend always fails.
 * Checks the catalog and how its folder is located, what a Skills-aware client
 * and a plain client see, that serving the skill never reaches the backend or
 * the files on disk after startup, that a broken bundle fails closed and is
 * recorded in the diagnostics log, and that the manual is whole and true:
 * every supporting file is listed, linked and verified, and every tool,
 * parameter and error code it names exists in the published contract.
 *
 * @summary Tests of the bundled skill served through the MCP Skills extension
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { SkillCatalogError } from "@modelcontextprotocol/server/ext/skills";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ProviderError } from "../src/adapters/types.js";
import { parseConfig } from "../src/config.js";
import {
  buildInputSchemas,
  type ListInput,
  type ReadInput,
  TOOL_DESCRIPTIONS,
  TOOL_NAMES,
  type ToolName,
} from "../src/contracts.js";
import { DEFAULT_RECOVERY, DomainError } from "../src/errors.js";
import { renderResult } from "../src/response-text.js";
import { buildBootstrap } from "../src/runtime.js";
import { startServer } from "../src/serve.js";
import type { ServerEra } from "../src/server.js";
import { BUNDLED_SKILL_URI, bundledSkillsRoot, loadBundledSkills, skillsRootFor } from "../src/skills.js";
import { StartupError } from "../src/startup.js";
import { createHarness, execInput, FakeProcess, SilentLogger, until } from "./support/fakes.js";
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

/** The bundled skill's folder. */
const SKILL_DIR = new URL("../skills/archil-mcp/", import.meta.url);

/**
 * Every file in the bundled skill's folder, walked recursively.
 *
 * @param prefix - Folder relative to the skill's root, with a trailing slash; empty for the root
 * @returns Paths relative to the skill's root, with forward slashes, sorted
 */
function bundledFiles(prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(new URL(prefix, SKILL_DIR), { withFileTypes: true })) {
    if (entry.isDirectory()) files.push(...bundledFiles(`${prefix}${entry.name}/`));
    else files.push(`${prefix}${entry.name}`);
  }
  return files.sort();
}

/**
 * The resources a skills entry must list for the bundle as it is on disk.
 *
 * @returns One resource per bundled file, with its URI, digest and size, sorted by URI
 */
function expectedResources(): { uri: string; digest: string; size: number }[] {
  return bundledFiles()
    .map((file) => {
      const bytes = readFileSync(new URL(file, SKILL_DIR));
      const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      return { uri: `skill://archil-mcp/${file}`, digest, size: bytes.byteLength };
    })
    .sort((a, b) => a.uri.localeCompare(b.uri));
}

/**
 * The manual as it is on disk.
 *
 * @returns Every bundled file's path relative to the skill's root, with its text
 */
function manual(): { file: string; text: string }[] {
  return bundledFiles().map((file) => ({ file, text: readFileSync(new URL(file, SKILL_DIR), "utf8") }));
}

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

  it("describes the skill in 1 to 1024 characters, the limit a strict catalog enforces", async () => {
    const [entry] = (await loadBundledSkills(new SilentLogger())).entries;
    const description = String(entry?.frontmatter.description ?? "");
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
  });

  it("loads a supporting file without frontmatter in a nested folder and lists it with its own digest", async () => {
    const root = scratch();
    writeSkill(root, "archil-mcp", "archil-mcp");
    mkdirSync(join(root, "archil-mcp", "references"));
    writeFileSync(join(root, "archil-mcp", "references", "detail.md"), "# Detail\n\nNo frontmatter.\n");
    const [entry] = (await loadBundledSkills(new SilentLogger(), root)).entries;
    const bytes = readFileSync(join(root, "archil-mcp", "references", "detail.md"));
    expect(entry?.resources).toContainEqual({
      uri: "skill://archil-mcp/references/detail.md",
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      size: bytes.byteLength,
    });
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
    if (entry.resources === "dynamic") throw new Error("the bundled skill must list its files");
    const resources = expectedResources();
    expect(resources.map((resource) => resource.uri)).toContain(BUNDLED_SKILL_URI);
    expect([...entry.resources].sort((a, b) => a.uri.localeCompare(b.uri))).toEqual(resources);

    expect((await skills.get(BUNDLED_SKILL_URI)).skill).toEqual(entry);

    const file = await skills.read(entry);
    expect(file.verified).toBe(true);
    expect(file.frontmatter).toMatchObject({ name: "archil-mcp" });
    expect(file.body?.trim()).not.toBe("");
    for (const resource of resources) {
      const supporting = await skills.read(entry, resource.uri);
      expect(supporting.verified, resource.uri).toBe(true);
      expect(supporting.bytes.byteLength, resource.uri).toBe(resource.size);
    }

    const raw = await client.readResource({ uri: BUNDLED_SKILL_URI });
    const [content] = raw.contents;
    if (content === undefined || !("text" in content)) throw new Error("SKILL.md was not returned as text");
    expect(`sha256:${createHash("sha256").update(content.text, "utf8").digest("hex")}`).toBe(
      resources.find((resource) => resource.uri === BUNDLED_SKILL_URI)?.digest,
    );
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

/** Tools, parameters and error codes the manual must teach; each must exist in the published contract. */
const REQUIRED = {
  tools: [
    "exec_command",
    "read_process",
    "terminate_process",
    "list_processes",
    "stat_file",
    "edit_file",
    "write_file",
  ],
  parameters: [
    "operationId",
    "label",
    "includeCompleted",
    "until",
    "from",
    "cursor",
    "waitSeconds",
    "expectedEtag",
    "checkoutPaths",
    "checkoutWaitSeconds",
    "timeoutSeconds",
    "vcpuCount",
    "memSizeMib",
  ],
  errorCodes: ["OUTCOME_UNKNOWN", "DELEGATION_CONFLICT", "OPERATION_CONFLICT", "FILE_CHANGED", "INVALID_ARGUMENT"],
  // Not a server error code: the error a command's own write gets beneath another holder's checkout.
  contractWords: ["EROFS"],
} as const;

/**
 * Behaviour sibling cards will ship and the manual must not claim before they
 * land; none today. When a card lands, its contract check fails: delete its
 * entry and reword the manual. main-24 (pipefail by default, named signals,
 * the PATH refusal), main-25 (the read_file tail mode, grep, symlink
 * refusals) and main-27 (the content-MD5 write guard on write_file and
 * edit_file) have landed, and their behaviour is pinned as shipped.
 */
const UNSHIPPED: ReadonlyArray<{ card: string; claim: RegExp }> = [];

/** Lowercase snake-case names the manual may use that are not tools: folders it tells commands to skip. */
const NOT_TOOLS = ["node_modules"];

/** camelCase names the manual may use that are not parameters, such as a config key; none today. */
const NOT_PARAMETERS: readonly string[] = ["preWriteEtag", "lastCursor", "suggestedExecutionId", "missingCheckoutPath"];

/** The schemas every example call is checked against, with the package's default sizes. */
const SCHEMAS = buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 120 });

/**
 * Every `<tool> {…}` call written in the manual, with where its JSON sits.
 *
 * @param text - Manual text
 * @returns Each call's tool, its JSON text and the JSON's start and end offsets
 */
function exampleCalls(text: string): { tool: string; json: string; start: number; end: number }[] {
  const calls: { tool: string; json: string; start: number; end: number }[] = [];
  // A snake_case name before " {" is a call; a one-word tool name such as grep is listed by name.
  const oneWord = TOOL_NAMES.filter((name) => !name.includes("_")).join("|");
  for (const match of text.matchAll(new RegExp(`\\b([a-z]+(?:_[a-z]+)+|${oneWord}) \\{`, "gu"))) {
    const start = (match.index ?? 0) + (match[1]?.length ?? 0) + 1;
    let depth = 0;
    let quoted = false;
    let end = start;
    for (; end < text.length; end++) {
      const char = text[end];
      if (quoted) {
        if (char === "\\") end++;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) break;
    }
    calls.push({ tool: match[1] ?? "", json: text.slice(start, end + 1), start, end: end + 1 });
  }
  return calls;
}

/**
 * A pattern for result text quoted in the manual: digits stand for any number,
 * `exe-…` for any execution ID, a cursor for any cursor, `<n>`, `<t>` and
 * `<id>` and `<reason>` for any value, and any other `…` for any text.
 *
 * @param quoted - Result text as the manual quotes it
 * @returns The source of a regular expression matching what the server could print
 */
function resultPattern(quoted: string): string {
  return quoted
    .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
    .replace(/exe-…/gu, "exe-\\S+")
    .replace(/(cursor=)\S+/gu, "$1\\S+")
    .replace(/<(?:n|t|id|reason)>/gu, ".+?")
    .replace(/…/gu, ".*")
    .replace(/\d+(?:\\\.\d+)?/gu, "\\d+(?:\\.\\d+)?");
}

/**
 * What kind of call a result answers: the tool, and for `read_process` the
 * position it reads from, since each position renders a different state line.
 *
 * @param tool - The tool called
 * @param args - Its arguments
 * @returns A key such as `read_process until:exit`
 */
function callKind(tool: string, args: Record<string, unknown>): string {
  if (tool !== "read_process") return tool;
  if (args.cursor !== undefined) return "read_process cursor";
  if (args.from !== undefined) return `read_process from:${String(args.from)}`;
  if (args.until === "exit") return "read_process until:exit";
  return "read_process";
}

/**
 * Drive the real execution manager over the provider fakes through every
 * situation the manual quotes a result for, and render each compact result
 * with the real renderer.
 *
 * @returns Each rendered result, as the model would read it, with the kind of call that produced it
 */
async function renderedResults(): Promise<{ kind: string; text: string }[]> {
  const h = createHarness({ limits: { initialObservationSeconds: 0 }, outputQuietMs: 20 });
  const compact = { verbose: false, maxOutputBytes: 64, raw: false } as const;
  const read = (executionId: string, overrides: Partial<ReadInput>): ReadInput => ({
    executionId,
    waitSeconds: 0,
    ...compact,
    ...overrides,
  });
  const list = (overrides: Partial<ListInput>): ListInput => ({
    includeCompleted: true,
    includeServerInfo: false,
    includeCheckouts: false,
    limit: 100,
    verbose: false,
    ...overrides,
  });
  const rendered: { kind: string; text: string }[] = [];
  const add = (tool: string, args: Record<string, unknown>, result: Record<string, unknown>) =>
    rendered.push({ kind: callKind(tool, args), text: renderResult(result) });
  const readAs = async (input: ReadInput) => add("read_process", input, await h.manager.readProcess(input));
  const listAs = async (input: ListInput) => add("list_processes", input, await h.manager.listProcesses(input));
  try {
    // A long test run followed without a task, then its whole output read back.
    const run = new FakeProcess().emit("stdout", "RUN v3\n");
    h.serverless.onStart = () => run;
    const command = "cd /mnt/archil/repo && yarn test";
    const started = await h.manager.execCommand(
      execInput({ command, operationId: "test-7", label: "unit tests", ...compact, maxOutputBytes: 4096 }),
    );
    add("exec_command", {}, started);
    const executionId = String(started.executionId);
    run.emit("stdout", "test output line\n".repeat(400));
    await listAs(list({ operationId: "test-7" }));
    await readAs(read(executionId, { until: "exit", waitSeconds: 1 }));
    run.emit("stdout", "1 failed\n").finish({ status: "completed", exitCode: 1, reason: null });
    await readAs(read(executionId, { until: "exit", waitSeconds: 5 }));
    // The first look from the start carries the end of the output; the cursor continues from the head.
    const first = await h.manager.readProcess(read(executionId, { from: "start", maxOutputBytes: 4096 }));
    add("read_process", { from: "start" }, first);
    await readAs(read(executionId, { cursor: String(first.nextCursor), maxOutputBytes: 2048 }));
    await readAs(read(executionId, { from: "end" }));

    // Signal deaths: unnamed (-1), and 128+N named, with and without the self-kill hint, and a SIGPIPE.
    for (const [signalCommand, exitCode] of [
      ["yarn build", -1],
      ["yarn build", 137],
      ["sqlite3 cache.db .tables", 135],
      ["pkill -f worker; wait", 143],
      ["sleep 5 & kill $!; wait", 137],
      ["git log | head -n 1", 141],
    ] as const) {
      h.serverless.onStart = () => new FakeProcess().finishLater({ status: "completed", exitCode, reason: null });
      const signalled = String(
        (await h.manager.execCommand(execInput({ ...compact, command: signalCommand }))).executionId,
      );
      await readAs(read(signalled, { until: "exit", waitSeconds: 5 }));
    }
    // A command whose connection was lost.
    const lost = new FakeProcess();
    h.serverless.onStart = () => lost;
    const unknown = String(
      (await h.manager.execCommand(execInput({ ...compact, operationId: "build-42" }))).executionId,
    );
    lost.emit("stdout", "partial\n").breakStream();
    await until(async () => (await h.manager.readProcess(read(unknown, {}))).status === "unknown");
    await readAs(read(unknown, { until: "exit" }));

    // Lookups that find nothing: never seen, and evicted after 64 newer completed executions.
    await listAs(list({ operationId: "never-seen" }));
    h.serverless.onStart = () => new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    for (let index = 0; index < 64; index++) {
      const done = String((await h.manager.execCommand(execInput(compact))).executionId);
      await until(async () => (await h.manager.readProcess(read(done, {}))).status === "exited");
    }
    await listAs(list({ operationId: "test-7" }));
    // A listing that leaves finished runs out says how many it hides.
    await listAs(list({ includeCompleted: false }));
  } finally {
    await h.manager.shutdown(2000);
    h.dispose();
  }

  // Output past the per-execution limit: the newest bytes are dropped and the result says so.
  // Three of its eight lines are kept, more than the 16-byte page that reads their end.
  const small = createHarness({ limits: { initialObservationSeconds: 0, transcriptBytesPerExecution: 64 } });
  try {
    small.serverless.onStart = () => {
      const build = new FakeProcess();
      for (let line = 0; line < 8; line++) build.emit("stdout", "build output line\n");
      return build.finishLater({ status: "completed", exitCode: 2, reason: null });
    };
    const flooded = String((await small.manager.execCommand(execInput(compact))).executionId);
    await until(async () => (await small.manager.readProcess(read(flooded, {}))).status === "exited");
    add(
      "read_process",
      { until: "exit" },
      await small.manager.readProcess(read(flooded, { until: "exit", maxOutputBytes: 16 })),
    );
  } finally {
    await small.manager.shutdown(2000);
    small.dispose();
  }

  // A dedicated start whose sandbox creation had no clear answer: a failed start, replayed by its operationId.
  const dedicated = createHarness({ limits: { initialObservationSeconds: 0, serverlessMaxSeconds: 0 } });
  try {
    dedicated.dedicated.createFailure = new ProviderError("transport", "socket closed");
    const failed = String(
      (await dedicated.manager.execCommand(execInput({ ...compact, operationId: "deploy-3" }))).executionId,
    );
    await until(async () => (await dedicated.manager.readProcess(read(failed, {}))).status === "failedToStart");
    add("exec_command", {}, await dedicated.manager.execCommand(execInput({ ...compact, operationId: "deploy-3" })));
  } finally {
    await dedicated.manager.shutdown(2000);
    dedicated.dispose();
  }

  // A restart over one state directory: an instance that closed in order (one run finished, one stopped
  // by its shutdown), another that crashed with a run still going, and the instance that comes after both.
  const stateDir = mkdtempSync(join(tmpdir(), "archil-mcp-manual-"));
  const earlier = createHarness({ limits: { initialObservationSeconds: 0 }, stateDir });
  const crashed = createHarness({
    limits: { initialObservationSeconds: 0 },
    stateDir,
    instanceId: "srv-1111111111111111",
  });
  let later: ReturnType<typeof createHarness> | undefined;
  const orphan = new FakeProcess();
  try {
    earlier.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    const tests = String(
      (await earlier.manager.execCommand(execInput({ ...compact, operationId: "test-7", label: "unit tests" })))
        .executionId,
    );
    await until(async () => (await earlier.manager.readProcess(read(tests, {}))).status === "exited");
    earlier.serverless.onStart = () => new FakeProcess();
    const stopped = String((await earlier.manager.execCommand(execInput(compact))).executionId);
    await earlier.manager.shutdown(2000);
    earlier.dispose();
    crashed.serverless.onStart = () => orphan;
    const running = String((await crashed.manager.execCommand(execInput(compact))).executionId);
    await until(() => crashed.registry.records().some((entry) => entry.status === "running"));
    // A crash: the registry file stays as last written, and the process holding it is gone.
    crashed.registry.release();

    later = createHarness({ stateDir, instanceId: "srv-fedcba9876543210" });
    add("list_processes", {}, await later.manager.listProcesses(list({ operationId: "test-7" })));
    add("read_process", {}, await later.manager.readProcess(read(stopped, {})));
    add("read_process", {}, await later.manager.readProcess(read(running, {})));
  } finally {
    orphan.finish({ status: "completed", exitCode: 0, reason: null });
    await crashed.manager.shutdown(2000);
    crashed.dispose();
    await later?.manager.shutdown(2000);
    later?.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
  return rendered;
}

/**
 * The replies in the manual's transcripts: each `←` reply up to its
 * `Output:` line, with the transcript's indentation removed, and the kind of
 * the `→` call it answers.
 *
 * @param text - Manual text
 * @returns Each reply's lines before its output, with its call's kind
 */
function quotedReplies(text: string): { kind: string; reply: string }[] {
  const replies: { kind: string; reply: string }[] = [];
  for (const block of text.matchAll(/```text\n([\s\S]*?)```/gu)) {
    let kind = "";
    let current: string[] | undefined;
    const close = () => {
      if (current !== undefined) replies.push({ kind, reply: current.join("\n") });
      current = undefined;
    };
    for (const line of (block[1] ?? "").split("\n")) {
      if (line.startsWith("→ ")) {
        close();
        const [call] = exampleCalls(line);
        kind = call === undefined ? "" : callKind(call.tool, JSON.parse(call.json) as Record<string, unknown>);
      } else if (line.startsWith("← ")) {
        close();
        current = [line.slice(2)];
      } else if (current !== undefined && line.startsWith("  ") && !line.startsWith("  Output:")) {
        current.push(line.slice(2));
      } else close();
    }
    close();
  }
  return replies;
}

/**
 * Every parameter name the published tools accept, nested edit keys included.
 *
 * @returns The names, each once
 */
function parameterNames(): string[] {
  const names = new Set<string>(["oldText", "newText", "replaceAll"]);
  const schemas = buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 120 });
  for (const tool of TOOL_NAMES) {
    const schema = z.toJSONSchema(schemas[tool], { io: "input" }) as { properties?: Record<string, unknown> };
    for (const name of Object.keys(schema.properties ?? {})) names.add(name);
  }
  return [...names];
}

describe("the manual", () => {
  const files = manual();
  const all = files.map(({ text }) => text).join("\n");
  const inline = [...all.matchAll(/`([^`\n]+)`/gu)].map((match) => match[1] ?? "");

  it("links every supporting file from SKILL.md, and every relative link resolves to a bundled file", () => {
    const bundled = bundledFiles();
    const skill = files.find(({ file }) => file === "SKILL.md")?.text ?? "";
    const fromSkill = [...skill.matchAll(/\]\(([^)#\s]+\.md)\)/gu)].map((match) => match[1]);
    for (const file of bundled) if (file !== "SKILL.md") expect(fromSkill, file).toContain(file);
    for (const { file, text } of files) {
      for (const match of text.matchAll(/\]\(([^)#\s:]+)\)/gu)) {
        const target = posix.normalize(posix.join(posix.dirname(file), match[1] ?? ""));
        expect(bundled, `${file} links ${match[1]}`).toContain(target);
      }
    }
  });

  it("teaches the required tools, parameters and error codes, each as the contract spells it", () => {
    const parameters = parameterNames();
    const descriptions = JSON.stringify(
      z.toJSONSchema(buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 120 }).exec_command),
    );
    for (const tool of REQUIRED.tools) {
      expect(TOOL_NAMES, tool).toContain(tool);
      expect(inline, tool).toContain(tool);
    }
    for (const parameter of REQUIRED.parameters) {
      expect(parameters, parameter).toContain(parameter);
      expect(all, parameter).toContain(`\`${parameter}\``);
    }
    for (const code of REQUIRED.errorCodes) {
      expect(Object.keys(DEFAULT_RECOVERY), code).toContain(code);
      expect(inline, code).toContain(code);
    }
    for (const word of REQUIRED.contractWords) {
      expect(descriptions, word).toContain(word);
      expect(inline, word).toContain(word);
    }
  });

  it("names only tools and error codes that exist, and passes only accepted keys in its example calls", () => {
    const parameters = parameterNames();
    const codes = Object.keys(DEFAULT_RECOVERY);
    for (const token of inline) {
      if (/^[a-z]+(?:_[a-z]+)+$/u.test(token) && !NOT_TOOLS.includes(token)) expect(TOOL_NAMES, token).toContain(token);
      if (/^[A-Z]+(?:_[A-Z]+)+$/u.test(token)) expect(codes, token).toContain(token);
      const tool = /^mcp__archil__(\w+)$/u.exec(token)?.[1];
      if (tool !== undefined && tool !== "") expect(TOOL_NAMES, token).toContain(tool);
    }
    for (const match of all.matchAll(/"(\w+)":/gu)) expect(parameters, match[1]).toContain(match[1]);
    for (const token of inline)
      if (/^[a-z]+[A-Z][A-Za-z]*$/u.test(token) && !NOT_PARAMETERS.includes(token))
        expect(parameters, token).toContain(token);
  });

  it("writes every example call so that its tool's published schema accepts it", () => {
    for (const { file, text } of files) {
      const calls = exampleCalls(text);
      for (const call of calls) {
        expect(TOOL_NAMES, `${file}: ${call.tool}`).toContain(call.tool);
        const parsed = SCHEMAS[call.tool as ToolName].safeParse(JSON.parse(call.json));
        expect(parsed.success, `${file}: ${call.tool} ${call.json}: ${parsed.error?.message ?? ""}`).toBe(true);
      }
      // Every JSON object in the manual is an example call, so none escapes this check.
      for (const match of text.matchAll(/\{"/gu)) {
        const at = match.index ?? 0;
        expect(
          calls.some((call) => call.start <= at && at < call.end),
          `${file}: JSON at ${at} is not a <tool> {…} call`,
        ).toBe(true);
      }
    }
  });

  it("quotes only result text the server renders, with the handle lines and cursors it renders", async () => {
    const rendered = await renderedResults();
    // The PATH refusal is an argument error, so it is rendered by the server around the manager.
    const { client } = await connect();
    const refused = (await client.callTool({
      name: "exec_command",
      arguments: { command: "make", env: { PATH: "/mnt/archil/bin" } },
    })) as { content: { type: string; text: string }[] };
    rendered.push({ kind: "exec_command", text: refused.content.map((part) => part.text).join("\n") });
    for (const { kind, reply } of files.flatMap(({ text }) => quotedReplies(text))) {
      const pattern = new RegExp(`^${resultPattern(reply)}$`, "u");
      const headers = rendered
        .filter((result) => result.kind === kind)
        .map((result) => result.text.split("\nOutput:")[0] ?? "");
      expect(
        headers.some((header) => pattern.test(header)),
        `no rendered ${kind} result matches\n${reply}\nrendered:\n${headers.join("\n---\n")}`,
      ).toBe(true);
    }
    const resultText =
      /^(?:Execution exe-|next: |final result|Running for|Exited|Ended by signal|Killed by|\(the command ran|Outcome unknown|Failed to start|Durability|Output loss|Stopped|Operation |Executions on this server|Shown:|Run:|\[… |(?:expired|not found) on this server instance \(|<n> bytes after|the <n> earlier|quiet for|Error [A-Z_]+:|Extend PATH)/u;
    for (const token of inline.filter((token) => resultText.test(token))) {
      const pattern = new RegExp(resultPattern(token), "u");
      expect(
        rendered.some((result) => pattern.test(result.text)),
        `no rendered result contains ${token}`,
      ).toBe(true);
    }
  });

  it("teaches the shipped native reads: the tail mode and grep for a running job's log", () => {
    expect(TOOL_NAMES).toContain("grep");
    expect(Object.keys(SCHEMAS.read_file.shape)).toEqual(expect.arrayContaining(["from", "beforeByte"]));
    const skill = files.find(({ file }) => file === "SKILL.md")?.text ?? "";
    expect(skill).toMatch(/read_file \{[^}\n]*"from": "end"/u);
    expect(skill).toMatch(/grep \{"pattern"/u);
    expect(skill).toContain("SYMLINK_NOT_FOLLOWED");
  });

  it("claims no behaviour that has not shipped", () => {
    for (const { card, claim } of UNSHIPPED) expect(all, `${card}: ${claim.source}`).not.toMatch(claim);
  });

  it("teaches the shipped write guard: the Content MD5 as expectedEtag on both write tools, kept on refusal", () => {
    const keys = (tool: ToolName) =>
      Object.keys((z.toJSONSchema(SCHEMAS[tool], { io: "input" }) as { properties?: object }).properties ?? {}).sort();
    expect(keys("write_file")).toEqual(["checkoutWaitSeconds", "content", "encoding", "expectedEtag", "mode", "path"]);
    expect(keys("edit_file")).toContain("expectedEtag");
    expect(all).toMatch(/write_file \{[^}\n]*"expectedEtag"/u);
    expect(all).toMatch(/edit_file \{[^\n]*"expectedEtag"/u);
    expect(all).toContain("`Content MD5`");
    expect(all).toContain("sentMd5");
    expect(all).toContain("WRITE_NOT_APPLIED");
    // The manual never tells an agent to drop the guard to get past a refusal.
    expect(all).not.toMatch(/without `?expectedEtag`?|omit `?expectedEtag`?/u);
  });

  it("states main-24's shipped shell behaviour, which the server still has", () => {
    // pipefail is on for every command: the description says so and the launch runs Bash with it.
    expect(TOOL_DESCRIPTIONS.exec_command).toMatch(/pipefail on/u);
    const bootstrap = buildBootstrap({
      executionId: "exe-manual",
      command: "true",
      cwd: "/mnt/archil",
      envOverrides: {},
      stdinOpen: false,
      terminal: false,
      toolsDir: "/mnt/archil/.tools",
      mountRoot: "/mnt/archil",
    });
    expect(JSON.stringify(bootstrap)).toMatch(/-o pipefail/u);
    expect(all).toMatch(/`pipefail` on and `errexit` off/u);
    expect(all).toContain("`set +o pipefail`");
    // PATH in a call's env is refused before anything starts.
    expect(SCHEMAS.exec_command.safeParse({ command: "true", env: { PATH: "/x" } }).success).toBe(false);
  });

  it("carries no disk IDs, host paths or project names", () => {
    expect(all).not.toMatch(/\bdsk-[0-9a-z]/iu);
    expect(all).not.toMatch(/\/workspace\b/u);
    expect(all).not.toMatch(/agent-origin|kache|goodfoot/iu);
  });
});

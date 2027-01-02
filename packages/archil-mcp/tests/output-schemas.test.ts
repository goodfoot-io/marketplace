/**
 * Validates real tool results against the internal result schemas in
 * `contracts.ts`, so the result contract and the results cannot drift apart,
 * and asserts that `tools/list` publishes no `outputSchema`. Handlers run
 * through the same parsed inputs the MCP server passes them: file tools
 * against a fake object API and execution tools against the scripted provider
 * fakes. The MCP server test covers their plain-text surface.
 *
 * To cover another result shape, add a case to `CASES` under its tool name.
 *
 * @summary Conformance of tool results to the internal result schemas
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProviderError } from "../src/adapters/types.js";
import { DEFAULT_LIMITS } from "../src/config.js";
import { buildInputSchemas, OUTPUT_SCHEMAS, TOOL_NAMES, type ToolName } from "../src/contracts.js";
import { DomainError } from "../src/errors.js";
import { FileTools } from "../src/files.js";
import { ObjectClient } from "../src/object-client.js";
import { pathExists } from "../src/startup.js";
import { TokenCodec } from "../src/tokens.js";
import { FakeS3 } from "./helpers/fake-s3.js";
import { createHarness, FakeProcess, type Harness } from "./support/fakes.js";
import { closeConnections, connectServer } from "./support/mcp.js";

interface Case {
  /** What the case covers, shown in the test name. */
  label: string;
  /** Arguments, or a function that builds them from earlier results in the same tool's list. */
  args: Record<string, unknown> | ((context: CaseContext) => Promise<Record<string, unknown>>);
  /** The `resultKind`, or `error:<CODE>` for an error result. */
  expect: string;
  /** Fields the result must carry with a non-null value, so the case covers the shape it names. */
  has?: readonly string[];
}

interface CaseContext {
  call: (name: ToolName, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  harness: Harness;
}

const DEFAULT_PAGE_LINES = Array.from({ length: 3000 }, (_, index) => `line ${index}`).join("\n");

/** Result shapes to check, per tool. Each tool must have at least one case. */
const CASES: Readonly<Record<ToolName, readonly Case[]>> = {
  read_file: [
    { label: "a whole small text file", args: { path: "doc/a.txt" }, expect: "file" },
    {
      label: "a truncated page with line numbers",
      args: { path: "doc/long.txt", limit: 5, lineNumbers: true },
      expect: "file",
      has: ["nextOffset"],
    },
    { label: "a cut line", args: { path: "doc/minified.js" }, expect: "file", has: ["cutLine"] },
    { label: "base64", args: { path: "doc/bin", encoding: "base64" }, expect: "file" },
    {
      label: "a numbered tail page",
      args: { path: "doc/long.txt", from: "end", limit: 5, lineNumbers: true },
      expect: "file",
      has: ["previous", "startLine"],
    },
    { label: "invalid UTF-8", args: { path: "doc/bin" }, expect: "error:INVALID_ENCODING" },
    { label: "a missing file", args: { path: "doc/missing" }, expect: "error:NOT_FOUND" },
    {
      label: "base64 with a line range",
      args: { path: "doc/bin", encoding: "base64", offset: 2 },
      expect: "error:INVALID_ARGUMENT",
    },
  ],
  write_file: [
    { label: "a new file", args: { path: "out/new.txt", content: "hello\n" }, expect: "file" },
    { label: "a directory", args: { path: "doc", content: "x" }, expect: "error:IS_DIRECTORY" },
    {
      label: "a changed file",
      args: { path: "doc/a.txt", content: "x", expectedEtag: "00000000000000000000000000000000" },
      expect: "error:FILE_CHANGED",
    },
    {
      label: "a value that is not an MD5",
      args: { path: "doc/a.txt", content: "x", expectedEtag: "etag-0" },
      expect: "error:INVALID_ARGUMENT",
    },
  ],
  edit_file: [
    {
      label: "one replacement",
      args: { path: "doc/edit.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
      expect: "file",
    },
    {
      label: "no match",
      args: { path: "doc/edit.txt", edits: [{ oldText: "gamma", newText: "x" }] },
      expect: "error:EDIT_NO_MATCH",
    },
    {
      label: "an ambiguous match",
      args: { path: "doc/edit.txt", edits: [{ oldText: "a", newText: "x" }] },
      expect: "error:EDIT_AMBIGUOUS",
    },
    {
      label: "a changed file",
      args: {
        path: "doc/edit.txt",
        edits: [{ oldText: "alpha", newText: "x" }],
        expectedEtag: "00000000000000000000000000000000",
      },
      expect: "error:FILE_CHANGED",
    },
  ],
  delete_files: [
    { label: "a dry run", args: { paths: ["src"], recursive: true, dryRun: true }, expect: "deletion" },
    { label: "a file and a missing path", args: { paths: ["trash/a.txt", "nothing"] }, expect: "deletion" },
    { label: "a directory without recursive", args: { paths: ["doc"] }, expect: "error:IS_DIRECTORY" },
    { label: "the disk root", args: { paths: ["."], recursive: true }, expect: "error:INVALID_ARGUMENT" },
  ],
  stat_file: [
    { label: "a file", args: { path: "doc/a.txt" }, expect: "file" },
    { label: "a directory", args: { path: "doc" }, expect: "file" },
    { label: "the root", args: { path: "/mnt/archil" }, expect: "file" },
    { label: "a missing path", args: { path: "nothing" }, expect: "error:NOT_FOUND" },
    { label: "a symbolic link or special file", args: { path: "doc/fifo" }, expect: "file" },
  ],
  list_files: [
    { label: "an immediate listing", args: { path: "doc" }, expect: "files" },
    {
      label: "a recursive listing with exclusions",
      args: { path: ".", recursive: true },
      expect: "files",
      has: ["excluded"],
    },
    { label: "a continued listing", args: { path: "doc", limit: 1 }, expect: "files", has: ["continuationToken"] },
    { label: "a file", args: { path: "doc/a.txt" }, expect: "error:NOT_DIRECTORY" },
  ],
  glob: [
    { label: "matches with exclusions", args: { pattern: "**/*.js" }, expect: "files", has: ["excluded"] },
    { label: "no exclusions", args: { pattern: "**/*.txt", exclude: [] }, expect: "files" },
    { label: "an unsupported pattern", args: { pattern: "!x" }, expect: "error:INVALID_PATTERN" },
  ],
  grep: [
    {
      label: "a continued page of matches",
      args: { pattern: "line", directory: "doc", limit: 2 },
      expect: "matches",
      has: ["continuationToken", "stoppedBy"],
    },
    { label: "a complete search with exclusions", args: { pattern: "x" }, expect: "matches", has: ["excluded"] },
    { label: "an empty pattern", args: { pattern: "" }, expect: "error:INVALID_ARGUMENT" },
    {
      label: "a regular expression that does not compile",
      args: { pattern: "(", regex: true },
      expect: "error:INVALID_PATTERN",
    },
  ],
  exec_command: [
    { label: "a finished command", args: { command: "echo ok" }, expect: "execution" },
    { label: "a verbose record", args: { command: "echo ok", verbose: true }, expect: "execution" },
    { label: "invalid arguments", args: { command: "" }, expect: "error:INVALID_ARGUMENT" },
    {
      label: "a start failure naming a missing checkout path",
      args: async ({ harness }) => {
        const previous = harness.serverless.onStart;
        harness.serverless.onStart = () => {
          harness.serverless.onStart = previous;
          throw new ProviderError("invalid", "container_failed: Exec failed: initialization failed");
        };
        return { command: "true", checkoutPaths: ["doc", "no-such-dir"] };
      },
      expect: "execution",
      has: ["startError"],
    },
  ],
  read_process: [
    {
      label: "a finished execution",
      args: async ({ call }) => ({ executionId: (await call("exec_command", { command: "echo ok" })).executionId }),
      expect: "execution",
    },
    { label: "an unknown execution", args: { executionId: "exe-missing" }, expect: "error:EXECUTION_NOT_FOUND" },
  ],
  write_stdin: [
    {
      label: "input to an open execution",
      args: async ({ call, harness }) => {
        harness.serverless.onStart = () => new FakeProcess();
        const started = await call("exec_command", { command: "cat", stdin: true });
        return { executionId: started.executionId, data: "x\n" };
      },
      expect: "input",
    },
  ],
  terminate_process: [
    {
      label: "a stopped execution",
      args: async ({ call, harness }) => {
        harness.serverless.onStart = () => new FakeProcess().killDisconnects();
        const started = await call("exec_command", { command: "sleep 100", stdin: true });
        return { executionId: started.executionId, waitSeconds: 1 };
      },
      expect: "execution",
    },
  ],
  list_processes: [
    {
      label: "a listing with server information",
      args: { includeCompleted: true, includeServerInfo: true },
      expect: "listing",
    },
    {
      label: "full records with verbose",
      args: { includeCompleted: true, verbose: true },
      expect: "listing",
    },
    {
      label: "a compact operation lookup",
      args: async ({ call }) => {
        await call("exec_command", { command: "true", operationId: "schema-lookup", label: "lookup" });
        return { operationId: "schema-lookup" };
      },
      expect: "listing",
      has: ["operation"],
    },
    {
      label: "a verbose operation lookup",
      args: { operationId: "schema-lookup", verbose: true },
      expect: "listing",
      has: ["operation"],
    },
  ],
};

let s3: FakeS3;
let harness: Harness;
let files: FileTools;
const serverDefaults = { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 };
const schemas = buildInputSchemas(serverDefaults);

beforeAll(async () => {
  s3 = new FakeS3();
  await s3.start();
  s3.put("doc/a.txt", "hello\n");
  s3.put("doc/long.txt", DEFAULT_PAGE_LINES);
  s3.put("doc/minified.js", "m".repeat(50_000));
  s3.put("doc/bin", Buffer.from([0xff, 0xfe, 0x0a, 0x00]));
  s3.put("doc/edit.txt", "alpha\nbeta\n");
  s3.put("src/index.js", "x");
  s3.put("trash/a.txt", "x");
  s3.put("node_modules/dep/index.js", "x");
  s3.put(".git/HEAD", "x");
  s3.special.add("doc/fifo");
  // The disk check startup wires, against the fake object API.
  harness = createHarness({ pathExists: (path) => pathExists(files, path) });
  const objects = new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-test" });
  files = new FileTools(objects, DEFAULT_LIMITS, new TokenCodec());
  const { client } = await connectServer({
    harness,
    backend: async () => ({ manager: harness.manager, files }),
    defaults: serverDefaults,
  });
  for (const tool of (await client.listTools()).tools) expect(tool.outputSchema, tool.name).toBeUndefined();
});

afterAll(async () => {
  await closeConnections();
  await harness?.manager.shutdown(2000);
  harness?.dispose();
  await s3?.stop();
});

async function invoke(name: ToolName, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    switch (name) {
      case "exec_command":
        return await harness.manager.execCommand(schemas.exec_command.parse(args));
      case "read_process":
        return await harness.manager.readProcess(schemas.read_process.parse(args));
      case "write_stdin":
        return await harness.manager.writeStdin(schemas.write_stdin.parse(args));
      case "terminate_process":
        return await harness.manager.terminateProcess(schemas.terminate_process.parse(args));
      case "list_processes":
        return await harness.manager.listProcesses(schemas.list_processes.parse(args));
      case "read_file":
        return await files.readFile(schemas.read_file.parse(args));
      case "write_file":
        return await files.writeFile(schemas.write_file.parse(args));
      case "edit_file":
        return await files.editFile(schemas.edit_file.parse(args));
      case "delete_files":
        return await files.deleteFiles(schemas.delete_files.parse(args));
      case "list_files":
        return await files.listFiles(schemas.list_files.parse(args));
      case "stat_file":
        return await files.statFile(schemas.stat_file.parse(args));
      case "glob":
        return await files.glob(schemas.glob.parse(args));
      case "grep":
        return await files.grep(schemas.grep.parse(args));
    }
  } catch (error) {
    if (error instanceof DomainError) return error.result();
    if (typeof error === "object" && error !== null && "issues" in error)
      return new DomainError("INVALID_ARGUMENT", "The arguments are invalid.").result();
    throw error;
  }
}

async function call(name: ToolName, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await invoke(name, args);
  return { ...result, isError: result.resultKind === "error" };
}

describe("internal output schemas", () => {
  it("cover every tool, and every tool has a case", () => {
    expect(Object.keys(OUTPUT_SCHEMAS).sort()).toEqual([...TOOL_NAMES].sort());
    for (const name of TOOL_NAMES) expect(CASES[name].length, name).toBeGreaterThan(0);
  });

  describe.each(TOOL_NAMES)("%s", (name) => {
    it.each(CASES[name])("accepts $label", async (testCase) => {
      const args = typeof testCase.args === "function" ? await testCase.args({ call, harness }) : testCase.args;
      const { isError, ...result } = await call(name, args);
      const [kind, code] = testCase.expect.split(":");
      expect(result.resultKind, JSON.stringify(result)).toBe(kind);
      expect(isError).toBe(kind === "error");
      if (code !== undefined) expect((result.error as { code: string }).code).toBe(code);
      for (const field of testCase.has ?? []) expect(result[field] ?? null, field).not.toBeNull();
      const parsed = OUTPUT_SCHEMAS[name].safeParse(result);
      expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    });
  });

  it("accepts tail pages, grep matches and special entries", async () => {
    s3.put("logs/big.log", Buffer.alloc(DEFAULT_LIMITS.fileBytes + 10, 0x0a));
    s3.special.add("doc/link");
    s3.put("wide/min.js", `x\n${"z".repeat(DEFAULT_LIMITS.fileBytes + 10)}\n`);
    const results: [ToolName, Record<string, unknown>][] = [
      ["read_file", { path: "doc/long.txt", from: "end", limit: 5, lineNumbers: true }],
      ["read_file", { path: "doc/minified.js", from: "end" }],
      ["read_file", { path: "logs/big.log", from: "end", limit: 3 }],
      ["read_file", { path: "doc/long.txt", from: "end", offset: 3 }],
      ["grep", { pattern: "line 1", directory: "doc", limit: 2 }],
      ["grep", { pattern: "x", regex: true, exclude: [] }],
      ["grep", { pattern: "(", regex: true }],
      ["grep", { pattern: "x", directory: "wide" }],
      ["stat_file", { path: "doc/link" }],
      ["list_files", { path: "doc" }],
      ["glob", { pattern: "doc/*" }],
    ];
    for (const [name, args] of results) {
      const { isError: _isError, ...result } = await call(name, args);
      if (name === "grep" && args.directory === "wide") expect(result).toHaveProperty("unsearched");
      const parsed = OUTPUT_SCHEMAS[name].safeParse(result);
      expect(
        parsed.success,
        `${name} ${JSON.stringify(args)}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`,
      ).toBe(true);
    }
  });

  it("accepts contentMd5 on reads and writes, and a guarded write refused for a change", async () => {
    const results: [ToolName, Record<string, unknown>][] = [
      ["read_file", { path: "doc/a.txt" }],
      ["read_file", { path: "doc/a.txt", from: "end" }],
      ["read_file", { path: "doc/bin", encoding: "base64" }],
      ["write_file", { path: "out/md5.txt", content: "x" }],
      ["edit_file", { path: "out/md5.txt", edits: [{ oldText: "x", newText: "y" }] }],
    ];
    for (const [name, args] of results) {
      const { isError: _isError, ...result } = await call(name, args);
      expect(result, `${name} ${JSON.stringify(args)}`).toHaveProperty("contentMd5");
      const parsed = OUTPUT_SCHEMAS[name].safeParse(result);
      expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    }
    const { isError, ...refused } = await call("write_file", {
      path: "doc/a.txt",
      content: "x",
      expectedEtag: "00000000000000000000000000000000",
    });
    expect(isError).toBe(true);
    expect((refused.error as { code: string }).code).toBe("FILE_CHANGED");
    expect(OUTPUT_SCHEMAS.write_file.safeParse(refused).success).toBe(true);
  });

  it("accepts the checkout hold on entries and results and the holder listing in either state", () => {
    const listing = (extra: Record<string, unknown>) => ({
      resultKind: "listing",
      serverInstanceId: "srv",
      executions: [
        {
          executionId: "exe-1",
          commandSummary: "make",
          status: "exited",
          exitCode: 0,
          elapsedSeconds: 1,
          totalOutputBytes: 0,
          checkout: { paths: ["/mnt/archil/a"], hold: { state: "releasing", checkingUntil: "2026-12-18T00:20:00Z" } },
        },
      ],
      ...extra,
    });
    const listed = {
      status: "listed",
      entries: [
        { path: "/mnt/archil/a", state: "active", holder: { executionId: "exe-1", label: "build" } },
        { path: "inode 6 (path unresolved)", state: "orphaned", holder: "another client" },
      ],
      more: 0,
    };
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(listing({ checkouts: listed })).success).toBe(true);
    expect(
      OUTPUT_SCHEMAS.list_processes.safeParse(listing({ checkouts: { status: "unavailable", reason: "down" } }))
        .success,
    ).toBe(true);
    expect(
      OUTPUT_SCHEMAS.list_processes.safeParse(listing({ checkouts: { status: "listed", entries: [] } })).success,
    ).toBe(false);
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(listing({ checkouts: { status: "none" } })).success).toBe(false);
    const execution = (checkout: unknown) =>
      OUTPUT_SCHEMAS.exec_command.safeParse({
        resultKind: "execution",
        executionId: "exe-1",
        status: "exited",
        exitCode: 0,
        elapsedSeconds: 1,
        totalOutputBytes: 0,
        hasMoreOutput: false,
        nextCursor: "c",
        output: [],
        checkout,
      }).success;
    expect(execution({ paths: ["/mnt/archil/a"] })).toBe(true);
    expect(execution({ paths: ["/mnt/archil/a"], hold: { state: "released" } })).toBe(true);
    expect(execution({ paths: ["/mnt/archil/a"], hold: { state: "releaseUnconfirmed", reason: "still held" } })).toBe(
      true,
    );
    expect(execution({ paths: ["/mnt/archil/a"], hold: { state: "releaseUnconfirmed" } })).toBe(false);
    expect(execution({ paths: ["/mnt/archil/a"], hold: { state: "free" } })).toBe(false);
  });

  it("accepts real results that carry a checkout and a holder listing", async () => {
    harness.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    const executed = await call("exec_command", { command: "true", checkoutPaths: ["schema-checkout"] });
    expect(executed).toHaveProperty("checkout");
    const { isError: _executedError, ...execution } = executed;
    expect(OUTPUT_SCHEMAS.exec_command.safeParse(execution).success).toBe(true);
    for (const verbose of [false, true]) {
      const { isError: _isError, ...listing } = await call("list_processes", {
        includeCompleted: true,
        includeCheckouts: true,
        verbose,
      });
      expect(listing).toHaveProperty("checkouts");
      const parsed = OUTPUT_SCHEMAS.list_processes.safeParse(listing);
      expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    }
  });

  it("names the missing checkout path in startError, telling a directory that exists from one that does not", async () => {
    expect(await pathExists(files, "/mnt/archil/doc")).toBe(true);
    expect(await pathExists(files, "/mnt/archil/doc/a.txt")).toBe(true);
    expect(await pathExists(files, "/mnt/archil/no-such-dir")).toBe(false);
    const previous = harness.serverless.onStart;
    harness.serverless.onStart = () => {
      harness.serverless.onStart = previous;
      throw new ProviderError("invalid", "container_failed: Exec failed: initialization failed");
    };
    const { isError: _isError, ...result } = await call("exec_command", {
      command: "true",
      checkoutPaths: ["doc", "no-such-dir"],
    });
    expect(result.startError).toMatchObject({ code: "INVALID_ARGUMENT", missingCheckoutPath: "no-such-dir" });
    expect(OUTPUT_SCHEMAS.exec_command.safeParse(result).success).toBe(true);
  });

  it("rejects a result with a field outside the contract", () => {
    expect(
      OUTPUT_SCHEMAS.stat_file.safeParse({
        resultKind: "file",
        path: "/mnt/archil/a",
        kind: "file",
        sizeBytes: 1,
        etag: null,
        lastModified: null,
        contentType: null,
        unexpected: true,
      }).success,
    ).toBe(false);
  });
});

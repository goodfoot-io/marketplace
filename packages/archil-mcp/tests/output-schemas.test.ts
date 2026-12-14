/**
 * Validates real tool results against the `outputSchema` each tool publishes
 * in tools/list, with Ajv's JSON Schema 2020-12 validator, so the published
 * contract and the results cannot drift apart. Every result kind of the file
 * tools is produced through an in-memory MCP client against a fake object API;
 * the execution tools run against the scripted provider fakes.
 *
 * To cover another result shape, add a case to `CASES` under its tool name.
 *
 * @summary Conformance of tool results to the published output schemas
 */

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/config.js";
import { TOOL_NAMES, type ToolName } from "../src/contracts.js";
import { FileTools } from "../src/files.js";
import { ObjectClient } from "../src/object-client.js";
import { createServer } from "../src/server.js";
import { TokenCodec } from "../src/tokens.js";
import { FakeS3 } from "./helpers/fake-s3.js";
import { createHarness, FakeProcess, type Harness } from "./support/fakes.js";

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
      label: "a stale ETag",
      args: { path: "doc/edit.txt", edits: [{ oldText: "alpha", newText: "x" }], expectedEtag: "etag-0" },
      expect: "error:FILE_CHANGED",
    },
  ],
  stat_file: [
    { label: "a file", args: { path: "doc/a.txt" }, expect: "file" },
    { label: "a directory", args: { path: "doc" }, expect: "file" },
    { label: "the root", args: { path: "/mnt/archil" }, expect: "file" },
    { label: "a missing path", args: { path: "nothing" }, expect: "error:NOT_FOUND" },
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
  exec_command: [
    { label: "a finished command", args: { command: "echo ok" }, expect: "execution" },
    { label: "a verbose record", args: { command: "echo ok", verbose: true }, expect: "execution" },
    { label: "invalid arguments", args: { command: "" }, expect: "error:INVALID_ARGUMENT" },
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
let client: Client;
const validators = new Map<string, ValidateFunction>();

beforeAll(async () => {
  s3 = new FakeS3();
  await s3.start();
  s3.put("doc/a.txt", "hello\n");
  s3.put("doc/long.txt", DEFAULT_PAGE_LINES);
  s3.put("doc/minified.js", "m".repeat(50_000));
  s3.put("doc/bin", Buffer.from([0xff, 0xfe, 0x0a, 0x00]));
  s3.put("doc/edit.txt", "alpha\nbeta\n");
  s3.put("src/index.js", "x");
  s3.put("node_modules/dep/index.js", "x");
  s3.put(".git/HEAD", "x");
  harness = createHarness();
  const objects = new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-test" });
  const files = new FileTools(objects, DEFAULT_LIMITS, new TokenCodec());
  const server = createServer({
    backend: async () => ({ manager: harness.manager, files }),
    defaults: { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 300 },
    outgoingMessageBytes: 16 * 1024 * 1024,
    logger: harness.logger,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "schema-test", version: "1.0.0" });
  await client.connect(clientTransport);
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  for (const tool of (await client.listTools()).tools) {
    expect(tool.outputSchema, tool.name).toBeDefined();
    validators.set(tool.name, ajv.compile(tool.outputSchema ?? {}));
  }
});

afterAll(async () => {
  await client?.close();
  await harness?.manager.shutdown(2000);
  harness?.dispose();
  await s3?.stop();
});

async function call(name: ToolName, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  return { ...(result.structuredContent ?? {}), isError: result.isError === true };
}

describe("published output schemas", () => {
  it("compile for every tool, and every tool has a case", () => {
    expect([...validators.keys()].sort()).toEqual([...TOOL_NAMES].sort());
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
      const validate = validators.get(name);
      expect(validate?.(result), JSON.stringify(validate?.errors)).toBe(true);
    });
  });

  it("rejects a result with a field outside the contract", () => {
    const validate = validators.get("stat_file");
    expect(
      validate?.({
        resultKind: "file",
        path: "/mnt/archil/a",
        kind: "file",
        sizeBytes: 1,
        etag: null,
        lastModified: null,
        contentType: null,
        unexpected: true,
      }),
    ).toBe(false);
  });
});

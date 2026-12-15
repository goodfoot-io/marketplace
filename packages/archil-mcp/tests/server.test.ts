/**
 * Connects an in-memory MCP client to the server built over fake providers and checks initialization, tools/list annotations and schemas, and tools/call results.
 *
 * @summary Server tests over an in-memory MCP transport
 */

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { DEFAULT_LIMITS } from "../src/config.js";
import { TOOL_DESCRIPTIONS, TOOL_NAMES } from "../src/contracts.js";
import { DomainError } from "../src/errors.js";
import { FileTools } from "../src/files.js";
import { SERVER_INSTRUCTIONS } from "../src/instructions.js";
import { ObjectClient } from "../src/object-client.js";
import {
  createServer,
  MAX_RESULT_SIZE_CHARS,
  PROGRESS_DELAY_MS,
  progressMessage,
  RESULT_SIZE_CEILING,
  SERVER_NAME,
} from "../src/server.js";
import { TokenCodec } from "../src/tokens.js";
import { SERVER_VERSION } from "../src/version.js";
import { createHarness, FakeProcess, type Harness } from "./support/fakes.js";

interface Connected {
  client: Client;
  harness: Harness;
  requests: string[];
}

const open: Connected[] = [];
afterEach(async () => {
  for (const connection of open.splice(0)) {
    await connection.client.close();
    await connection.harness.manager.shutdown(2000);
    connection.harness.dispose();
  }
});

/**
 * Build the server over fakes and connect an in-memory client.
 *
 * @param options - Size bounds, an optional backend failure and optional configured instructions
 * @param options.outgoingMessageBytes - Bound on one serialized response
 * @param options.resultBytes - Bound on serialized structuredContent
 * @param options.instructions - The `instructions` setting passed to the server
 * @param options.backendFailure - When set, every backend request rejects with this error
 * @returns The connected client, the fakes and the recorded object requests
 */
async function connect(
  options: {
    outgoingMessageBytes?: number;
    resultBytes?: number;
    backendFailure?: DomainError;
    instructions?: string;
  } = {},
): Promise<Connected & { backendCalls: () => number }> {
  const harness = createHarness();
  const requests: string[] = [];
  // No file tool in these tests should need the object service; record any attempt.
  const objects = new ObjectClient({
    baseUrl: "https://s3.example.test",
    diskId: "dsk-test",
    apiKey: "key-secret-value",
    fetch: async (input) => {
      requests.push(String(input));
      return new Response(null, { status: 503 });
    },
  });
  const backend = { manager: harness.manager, files: new FileTools(objects, DEFAULT_LIMITS, new TokenCodec()) };
  let backendCalls = 0;
  const server = createServer({
    backend: async () => {
      backendCalls++;
      if (options.backendFailure !== undefined) throw options.backendFailure;
      return backend;
    },
    defaults: { vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 600 },
    ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
    outgoingMessageBytes: options.outgoingMessageBytes ?? 16 * 1024 * 1024,
    ...(options.resultBytes === undefined ? {} : { resultBytes: options.resultBytes }),
    logger: harness.logger,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  const connection = { client, harness, requests, backendCalls: () => backendCalls };
  open.push(connection);
  return connection;
}

interface ToolResult {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

/**
 * The text block must carry exactly the structured result.
 *
 * @param result - Tool call result expected to hold one text block that mirrors its structured content
 * @returns The structured content, or an empty object when absent
 */
function expectMirrored(result: ToolResult): Record<string, unknown> {
  expect(result.content).toHaveLength(1);
  expect(result.content[0]?.type).toBe("text");
  expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual(result.structuredContent);
  return result.structuredContent ?? {};
}

describe("initialize", () => {
  it("identifies the server by name and package version", async () => {
    const { client } = await connect();
    expect(client.getServerVersion()).toMatchObject({ name: SERVER_NAME, version: manifest.version });
    expect(SERVER_NAME).toBe("archil-mcp");
    expect(SERVER_VERSION).toBe(manifest.version);
  });
});

describe("preparation gate", () => {
  it("answers initialize and tools/list without awaiting the backend", async () => {
    const { client, backendCalls } = await connect();
    await client.listTools();
    expect(backendCalls()).toBe(0);
  });

  it("returns a failed Archil check as each tool's error result", async () => {
    const failure = new DomainError(
      "PROVIDER_REJECTED",
      "the Archil control service rejected the API key in aws-us-east-1. Check ARCHIL_API_KEY and the region.",
      { recovery: "Correct the configuration, then restart the server." },
    );
    const { client, backendCalls } = await connect({ backendFailure: failure });
    for (const [name, args] of [
      ["list_files", { path: "/mnt/archil" }],
      ["exec_command", { command: "true" }],
    ] as const) {
      const result = await call(client, name, args);
      expect(result.isError).toBe(true);
      expect(expectMirrored(result)).toMatchObject({
        resultKind: "error",
        error: { code: "PROVIDER_REJECTED", message: failure.message, recovery: failure.recovery },
      });
    }
    expect(backendCalls()).toBe(2);
  });

  it("rejects invalid arguments without awaiting the backend", async () => {
    const { client, backendCalls } = await connect();
    const result = await call(client, "read_file", {});
    expect(result.isError).toBe(true);
    expect(backendCalls()).toBe(0);
  });
});

describe("initialize instructions", () => {
  it("fit Claude Code's 4,096-character limit and lead with the words a tool search matches", async () => {
    const { client } = await connect();
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toBe(SERVER_INSTRUCTIONS);
    expect(instructions.length).toBeLessThan(4096);
    const opening = instructions.slice(0, 160).toLowerCase();
    for (const word of ["shell", "run commands", "remote", "sandbox", "files", "/mnt/archil"])
      expect(opening, word).toContain(word);
  });

  it("send the configured instructions after the built-in text and a blank line", async () => {
    const { client } = await connect({ instructions: "Run tests with yarn test from /mnt/archil/app." });
    expect(client.getInstructions()).toBe(`${SERVER_INSTRUCTIONS}\n\nRun tests with yarn test from /mnt/archil/app.`);
  });

  it("send configured text of any length whole", async () => {
    const long = "x".repeat(20_000);
    const { client } = await connect({ instructions: long });
    expect(client.getInstructions()).toBe(`${SERVER_INSTRUCTIONS}\n\n${long}`);
  });
});

describe("tools/list", () => {
  it("publishes a result-size threshold for every tool that returns output, content or listings", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const published = Object.fromEntries(
      tools.map((tool) => [
        tool.name,
        (tool._meta as Record<string, unknown> | undefined)?.["anthropic/maxResultSizeChars"],
      ]),
    );
    for (const name of [
      "exec_command",
      "read_process",
      "write_stdin",
      "terminate_process",
      "read_file",
      "list_files",
      "glob",
      "edit_file",
    ]) {
      expect(published[name], name).toBe(MAX_RESULT_SIZE_CHARS[name as keyof typeof MAX_RESULT_SIZE_CHARS]);
      expect(published[name], name).toBeLessThanOrEqual(RESULT_SIZE_CEILING);
    }
    // A base64 read of a 1 MiB file is larger than the ceiling, so read_file asks for the ceiling itself.
    expect(published.read_file).toBe(RESULT_SIZE_CEILING);
    // The largest execution page: 64 KiB of output, every byte escaped, plus event framing.
    expect(Number(published.exec_command)).toBeGreaterThan(6 * 65_536);
    expect(published.stat_file).toBeUndefined();
  });

  it("lists the eleven tools with documented descriptions, annotations and startup defaults", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    for (const tool of tools) {
      expect(tool.description).toBe(TOOL_DESCRIPTIONS[tool.name as keyof typeof TOOL_DESCRIPTIONS]);
      expect(tool.annotations?.openWorldHint).toBe(true);
      expect(tool.outputSchema).toBeUndefined();
    }
    const hints = Object.fromEntries(
      tools.map((tool) => [
        tool.name,
        [tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint, tool.annotations?.idempotentHint],
      ]),
    );
    expect(hints).toEqual({
      exec_command: [false, true, false],
      read_process: [true, false, true],
      write_stdin: [false, true, false],
      terminate_process: [false, true, true],
      list_processes: [true, false, true],
      read_file: [true, false, true],
      write_file: [false, true, true],
      edit_file: [false, true, false],
      list_files: [true, false, true],
      stat_file: [true, false, true],
      glob: [true, false, true],
    });
    // Claude Code shows `<server> - <annotations.title> (MCP)`, so the titles are short.
    expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations?.title]))).toEqual({
      exec_command: "Shell",
      read_process: "Read output",
      write_stdin: "Send input",
      terminate_process: "Stop execution",
      list_processes: "List executions",
      read_file: "Read file",
      write_file: "Write file",
      edit_file: "Edit file",
      list_files: "List files",
      stat_file: "Inspect file",
      glob: "Find files",
    });
    for (const tool of tools) expect(tool.title).toBe(tool.annotations?.title);
    const exec = tools.find((tool) => tool.name === "exec_command");
    // The label sits next to the command, so clients that show arguments in order show it early.
    expect(Object.keys(exec?.inputSchema.properties ?? {}).slice(0, 2)).toEqual(["command", "label"]);
    const properties = exec?.inputSchema.properties as Record<string, { default?: unknown }>;
    expect(properties.timeoutSeconds?.default).toBe(600);
    expect(exec?.inputSchema.additionalProperties).toBe(false);
    const write = tools.find((tool) => tool.name === "write_stdin");
    expect(write?.inputSchema.anyOf).toHaveLength(2);
  });
});

describe("tools/call", () => {
  it("returns an execution record in matching structured and text forms", async () => {
    const { client, harness } = await connect();
    harness.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "hello\n").finishLater({ status: "completed", exitCode: 7, reason: null });
    const result = await call(client, "exec_command", { command: "echo hello; exit 7", timeoutSeconds: 60 });
    expect(result.isError).toBeUndefined();
    const record = expectMirrored(result);
    // A nonzero exit is a successful observation of a failed command.
    expect(record).toMatchObject({ resultKind: "execution", status: "exited", exitCode: 7 });
  });

  it("returns a domain error with isError and the error contract", async () => {
    const { client } = await connect();
    const result = await call(client, "read_process", { executionId: "exe-0123456789ab-0011223344556677" });
    expect(result.isError).toBe(true);
    const error = expectMirrored(result);
    expect(error).toMatchObject({ resultKind: "error", error: { code: "EXECUTION_NOT_FOUND" } });
    expect(typeof (error.error as { recovery: unknown }).recovery).toBe("string");
  });

  it("carries error context such as the execution an error is about", async () => {
    const { client, harness } = await connect();
    const process = new FakeProcess();
    harness.serverless.onStart = () => process;
    const started = expectMirrored(await call(client, "exec_command", { command: "sleep 100", timeoutSeconds: 60 }));
    const result = await call(client, "write_stdin", { executionId: started.executionId, data: "x" });
    expect(result.isError).toBe(true);
    expect(expectMirrored(result)).toMatchObject({
      resultKind: "error",
      error: { code: "STDIN_UNAVAILABLE" },
      executionId: started.executionId,
    });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("stops a serverless command through terminate_process", async () => {
    const { client, harness } = await connect();
    const process = new FakeProcess().killDisconnects();
    harness.serverless.onStart = () => process;
    const started = expectMirrored(await call(client, "exec_command", { command: "sleep 100", timeoutSeconds: 60 }));
    const result = await call(client, "terminate_process", { executionId: started.executionId, waitSeconds: 2 });
    expect(result.isError).not.toBe(true);
    // A stopped command's writes are unconfirmed, which the compact result shows; cleanup was not required.
    expect(expectMirrored(result)).toMatchObject({
      status: "exited",
      stopReason: "user",
      exitCode: null,
      durability: { status: "unverified" },
    });
    expect(expectMirrored(result)).not.toHaveProperty("cleanup");
    expect(process.killed).toBe(1);
  });

  it("returns compact execution pages by default and the full record with verbose", async () => {
    const { client, harness } = await connect();
    harness.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "hi\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    const compact = expectMirrored(await call(client, "exec_command", { command: "echo hi", timeoutSeconds: 60 }));
    expect(compact).toMatchObject({ status: "exited", exitCode: 0, output: [{ stream: "stdout", data: "hi\n" }] });
    expect(compact).not.toHaveProperty("serverInstanceId");
    const verbose = expectMirrored(
      await call(client, "read_process", { executionId: compact.executionId, verbose: true }),
    );
    expect(verbose).toMatchObject({ serverInstanceId: harness.instanceId, completionConfirmed: true });
    const refused = await call(client, "read_process", {
      executionId: compact.executionId,
      cursor: compact.nextCursor,
      from: "end",
    });
    expect(expectMirrored(refused)).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  });

  it("serializes a default page of ordinary text to well under 40,000 characters", async () => {
    const { client, harness } = await connect();
    // Typical test-runner output: quotes, paths and newlines, which JSON escaping lengthens.
    const line = '  ✓ tests/server.test.ts > tools/call > returns "an execution" record (12 ms)\n';
    harness.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", line.repeat(2000))
        .finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = await call(client, "exec_command", { command: "npm test", timeoutSeconds: 60 });
    expect(expectMirrored(result).hasMoreOutput).toBe(true);
    expect(result.content[0]?.text.length).toBeLessThan(40_000);
  });

  it("delivers control characters sent as JSON string escapes byte for byte", async () => {
    const { client, harness } = await connect();
    const process = new FakeProcess();
    harness.serverless.onStart = () => process;
    const started = expectMirrored(
      await call(client, "exec_command", { command: "cat", terminal: true, timeoutSeconds: 60 }),
    );
    const sent = await call(client, "write_stdin", { executionId: started.executionId, data: "\u0003\u0004" });
    expect(expectMirrored(sent)).toMatchObject({ resultKind: "input", deliveryStatus: "handedOff" });
    expect(process.rawInputs.map((bytes) => [...bytes])).toEqual([[3, 4]]);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it.each([
    ["write_stdin", { executionId: "exe-x" }],
    ["list_processes", { operationId: "a", continuationToken: "b" }],
    ["exec_command", { command: "x", unexpected: 1 }],
    ["exec_command", { command: "x", vcpuCount: 0 }],
    ["exec_command", { command: "x", env: { ARCHIL_MCP_INTERNAL_X: "1" } }],
    ["exec_command", { command: "echo \ud800" }],
    ["exec_command", { command: "x", env: { NAME: "\udc00" } }],
    ["stat_file", { path: "a\ud83d" }],
  ])("reports %s %j as INVALID_ARGUMENT without side effects", async (name, args) => {
    const { client, harness, requests } = await connect();
    const result = await call(client, name, args);
    expect(result.isError).toBe(true);
    expect(expectMirrored(result)).toMatchObject({ resultKind: "error", error: { code: "INVALID_ARGUMENT" } });
    expect(harness.serverless.starts).toHaveLength(0);
    expect(harness.dedicated.creates).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("accepts a valid surrogate pair", async () => {
    const { client, harness } = await connect();
    const result = await call(client, "exec_command", { command: "echo 😀", timeoutSeconds: 60 });
    expect(result.isError).toBeUndefined();
    expect(harness.serverless.starts).toHaveLength(1);
  });

  it("replaces a response above the outgoing message bound with RESOURCE_UNAVAILABLE", async () => {
    const { client, harness } = await connect({ outgoingMessageBytes: 64 * 1024 });
    // Quotes double under JSON escaping, and the text block is escaped once more inside the message.
    harness.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", '"'.repeat(30_000))
        .finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = await call(client, "exec_command", { command: "big", timeoutSeconds: 60, maxOutputBytes: 65_536 });
    expect(result.isError).toBe(true);
    expect(expectMirrored(result)).toMatchObject({ error: { code: "RESOURCE_UNAVAILABLE" } });
  });

  it("replaces a response above the result byte bound with RESOURCE_UNAVAILABLE", async () => {
    const { client, harness } = await connect({ resultBytes: 4096 });
    harness.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", "x".repeat(5000))
        .finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = await call(client, "exec_command", { command: "big", timeoutSeconds: 60, maxOutputBytes: 65_536 });
    expect(result.isError).toBe(true);
    expect(expectMirrored(result)).toMatchObject({
      error: { code: "RESOURCE_UNAVAILABLE", message: expect.stringContaining("result limit") },
    });
  });

  it("serves file tools without compute", async () => {
    const { client, harness } = await connect();
    const result = await call(client, "stat_file", { path: "/mnt/archil" });
    expect(expectMirrored(result)).toMatchObject({ resultKind: "file", path: "/mnt/archil", kind: "directory" });
    expect(harness.serverless.starts).toHaveLength(0);
  });

  it("keeps the API key out of provider failures", async () => {
    const { client } = await connect();
    const result = await call(client, "read_file", { path: "notes.txt" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain("key-secret-value");
  });

  it("reports progress with the command while a call outlasts the delay", async () => {
    const { client, harness } = await connect();
    harness.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", "done\n")
        .finishLater({ status: "completed", exitCode: 0, reason: null }, PROGRESS_DELAY_MS + 400);
    const updates: { progress: number; message?: string }[] = [];
    const result = await client.callTool(
      { name: "exec_command", arguments: { command: "sleep 1\necho done", timeoutSeconds: 60 } },
      { onprogress: (update) => updates.push(update) },
    );
    expect(result.isError).toBeUndefined();
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(updates[0]).toMatchObject({ progress: 1, message: "$ sleep 1…" });
  });

  it("sends no progress for a call that finishes quickly", async () => {
    const { client } = await connect();
    const updates: unknown[] = [];
    await client.callTool(
      { name: "stat_file", arguments: { path: "/mnt/archil" } },
      { onprogress: (update) => updates.push(update) },
    );
    expect(updates).toEqual([]);
  });
});

describe("progressMessage", () => {
  it("prefers the label, then the command, for exec_command", () => {
    expect(progressMessage("exec_command", { command: "npm test", label: "Run the tests" })).toBe("Run the tests");
    expect(progressMessage("exec_command", { command: "  npm   test  " })).toBe("$ npm test");
    expect(progressMessage("exec_command", { command: "\ncd app\nmake" })).toBe("$ cd app…");
    expect(progressMessage("exec_command", {})).toBe("Running a command");
  });

  it("cuts long subjects to about 80 characters", () => {
    const message = progressMessage("exec_command", { command: "x".repeat(200) });
    expect(message).toBe(`$ ${"x".repeat(79)}…`);
  });

  it("names the execution or path for the other tools", () => {
    expect(progressMessage("read_process", { executionId: "exe-1" })).toBe("Waiting for exe-1");
    expect(progressMessage("read_file", { path: "notes.txt" })).toBe("Reading notes.txt");
    expect(progressMessage("edit_file", { path: "src/app.ts" })).toBe("Editing src/app.ts");
    expect(progressMessage("glob", { pattern: "**/*.ts" })).toBe("Matching **/*.ts");
    expect(progressMessage("list_files", null)).toBe("Listing files");
  });
});

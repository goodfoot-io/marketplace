/**
 * Connects an in-memory MCP client to the server built over fake providers and checks initialization, tools/list annotations and schemas, and tools/call results.
 *
 * @summary Server tests over an in-memory MCP transport
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { ProviderError } from "../src/adapters/types.js";
import { DEFAULT_LIMITS } from "../src/config.js";
import { contractVersion } from "../src/contract-version.js";
import { TOOL_DESCRIPTIONS, TOOL_NAMES } from "../src/contracts.js";
import { DomainError } from "../src/errors.js";
import { FileTools } from "../src/files.js";
import { CLIENT_INSTRUCTION_LIMIT, overBudgetNotice, SERVER_INSTRUCTIONS } from "../src/instructions.js";
import { ObjectClient } from "../src/object-client.js";
import { serveMcp } from "../src/serve.js";
import {
  MAX_RESULT_SIZE_CHARS,
  PROGRESS_DELAY_MS,
  progressMessage,
  RESULT_SIZE_CEILING,
  SERVER_NAME,
} from "../src/server.js";
import { TokenCodec } from "../src/tokens.js";
import { SERVER_VERSION } from "../src/version.js";
import { FakeS3 } from "./helpers/fake-s3.js";
import { createHarness, FakeProcess, SilentLogger, until } from "./support/fakes.js";
import {
  type Connection,
  type ConnectOptions,
  closeConnections,
  connectServer,
  discoverRequest,
  initializeRequest,
  startStdioServer,
} from "./support/mcp.js";

afterEach(closeConnections);

/**
 * Build the server over fakes through `serveMcp` and connect an in-memory legacy client.
 *
 * @param options - Server settings, plus an optional backend failure
 * @param options.backendFailure - When set, every backend request rejects with this error
 * @returns The connected client, the fakes, the recorded object requests and the backend call count
 */
async function connect(
  options: Omit<ConnectOptions, "backend"> & { backendFailure?: DomainError } = {},
): Promise<Connection> {
  const { backendFailure, ...rest } = options;
  return connectServer({
    ...rest,
    ...(backendFailure === undefined
      ? {}
      : {
          backend: async () => {
            throw backendFailure;
          },
        }),
  });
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
 * Assert the result is plain text only: one text block, no structured content.
 *
 * @param result - Tool call result from the MCP client
 * @returns The model-visible plain text
 */
function textOf(result: ToolResult): string {
  expect(result.content).toHaveLength(1);
  expect(result.content[0]?.type).toBe("text");
  expect(result.structuredContent).toBeUndefined();
  expect(typeof result.content[0]?.text).toBe("string");
  return result.content[0]?.text ?? "";
}

/**
 * Read an execution ID from a rendered plain-text result.
 *
 * @param text - Rendered tool result
 * @returns The execution ID on the first line
 */
function executionIdOf(text: string): string {
  const match = /^Execution:? (\S+)/mu.exec(text);
  expect(match, text).not.toBeNull();
  return match?.[1] ?? "";
}

describe("initialize", () => {
  it("identifies the server by name and package version", async () => {
    const { client } = await connect();
    expect(client.getServerVersion()).toMatchObject({ name: SERVER_NAME, version: manifest.version });
    expect(SERVER_NAME).toBe("archil");
    expect(SERVER_VERSION).toBe(manifest.version);
  });
});

describe("MCP SDK pins", () => {
  it("pin the server and client packages to the same exact version", () => {
    // The tasks extension is @experimental and may change in a minor release, so neither pin may float.
    const server = manifest.dependencies["@modelcontextprotocol/server"];
    const client = manifest.devDependencies["@modelcontextprotocol/client"];
    expect(server).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(client).toBe(server);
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
      const text = textOf(result);
      expect(text).toContain(`Error PROVIDER_REJECTED: ${failure.message}`);
      expect(text).toContain(`Recovery: ${failure.recovery}`);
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
  it("lead with the words a tool search matches", async () => {
    const { client } = await connect();
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toBe(SERVER_INSTRUCTIONS);
    const opening = instructions.slice(0, 160).toLowerCase();
    for (const word of ["shell", "run commands", "remote", "sandbox", "files", "/mnt/archil"])
      expect(opening, word).toContain(word);
  });

  it("name MCP tasks and keep the read_process guidance for clients without them", () => {
    for (const phrase of ["MCP tasks", "cancelling the task", "read_process", 'until: "exit"'])
      expect(SERVER_INSTRUCTIONS, phrase).toContain(phrase);
  });

  it("send the configured instructions after the built-in text and a blank line", async () => {
    const { client } = await connect({ instructions: "Run tests with yarn test from /mnt/archil/app." });
    expect(client.getInstructions()).toBe(`${SERVER_INSTRUCTIONS}\n\nRun tests with yarn test from /mnt/archil/app.`);
  });

  it("warn the operator only when the built-in and configured text pass Claude Code's limit", () => {
    expect(overBudgetNotice(undefined)).toBeUndefined();
    const fits = "x".repeat(CLIENT_INSTRUCTION_LIMIT - SERVER_INSTRUCTIONS.length - 2);
    expect(overBudgetNotice(fits)).toBeUndefined();
    const total = SERVER_INSTRUCTIONS.length + 2 + 3000;
    expect(total).toBeGreaterThan(CLIENT_INSTRUCTION_LIMIT);
    const notice = overBudgetNotice("x".repeat(3000)) ?? "";
    for (const fact of [String(total), "4096", "archil-mcp.json"]) expect(notice, fact).toContain(fact);
    expect(overBudgetNotice(`${fits}x`)).toContain(String(CLIENT_INSTRUCTION_LIMIT + 1));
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
      "grep",
      "edit_file",
    ]) {
      expect(published[name], name).toBe(MAX_RESULT_SIZE_CHARS[name as keyof typeof MAX_RESULT_SIZE_CHARS]);
      expect(published[name], name).toBeLessThanOrEqual(RESULT_SIZE_CEILING);
    }
    // A base64 read of a 1 MiB file is larger than the ceiling, so read_file asks for the ceiling itself.
    expect(published.read_file).toBe(RESULT_SIZE_CEILING);
    // The largest execution page: 64 KiB of output, plus event framing and metadata.
    expect(Number(published.exec_command)).toBeGreaterThan(65_536);
    expect(published.stat_file).toBeUndefined();
  });

  it("lists the twelve tools with documented descriptions, annotations and startup defaults", async () => {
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
      grep: [true, false, true],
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
      grep: "Search files",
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
  it("returns a plain-text execution result without structuredContent", async () => {
    const { client, harness } = await connect();
    harness.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "hello\n").finishLater({ status: "completed", exitCode: 7, reason: null });
    const result = await call(client, "exec_command", { command: "echo hello; exit 7", timeoutSeconds: 60 });
    expect(result.isError).toBeUndefined();
    const text = textOf(result);
    // A nonzero exit is a successful observation of a failed command.
    expect(text).toMatch(
      /^Execution \S+ is the handle for this run; final result; nothing after this page\nExited with code 7 in \d+(?:\.\d+)?s\nRun: \d+ vCPU, \d+ MiB; operationId \S+\nOutput:\nhello\n$/u,
    );
    expect(text).not.toMatch(/resultKind|"status"/u);
  });

  it("returns a domain error as concise plain text with isError", async () => {
    const { client } = await connect();
    const result = await call(client, "read_process", { executionId: "exe-0123456789ab-0011223344556677" });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain("Error EXECUTION_NOT_FOUND: ");
    expect(text).toContain("\nRecovery: ");
  });

  it("carries error context such as the execution an error is about", async () => {
    const { client, harness } = await connect();
    const process = new FakeProcess();
    harness.serverless.onStart = () => process;
    const started = textOf(await call(client, "exec_command", { command: "sleep 100", timeoutSeconds: 60 }));
    const executionId = executionIdOf(started);
    const result = await call(client, "write_stdin", { executionId, data: "x" });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain("Error STDIN_UNAVAILABLE: ");
    expect(text).toContain(`executionId: ${executionId}`);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("stops a serverless command through terminate_process", async () => {
    const { client, harness } = await connect();
    const process = new FakeProcess().killDisconnects();
    harness.serverless.onStart = () => process;
    const started = textOf(await call(client, "exec_command", { command: "sleep 100", timeoutSeconds: 60 }));
    const executionId = executionIdOf(started);
    const result = await call(client, "terminate_process", { executionId, waitSeconds: 2 });
    expect(result.isError).not.toBe(true);
    const text = textOf(result);
    // A stopped command's writes are unconfirmed, which the compact result shows; cleanup was not required.
    expect(text).toContain("Stopped on request after ");
    expect(text).toContain("Durability unverified: ");
    expect(text).not.toContain("Cleanup");
    expect(text).not.toContain("Next cursor");
    expect(text).toContain("is the handle for this run; final result; nothing after this page");
    expect(process.killed).toBe(1);
  });

  it("returns compact execution pages by default and the full record with verbose", async () => {
    const { client, harness } = await connect();
    harness.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "hi\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    const compact = textOf(await call(client, "exec_command", { command: "echo hi", timeoutSeconds: 60 }));
    expect(compact).toContain("Exited with code 0 in ");
    expect(compact).toContain("Output:\nhi\n");
    expect(compact).not.toContain("serverInstanceId");
    expect(compact).not.toContain("Next cursor");
    expect(compact).toContain("final result; nothing after this page");
    const executionId = executionIdOf(compact);
    const verbose = textOf(await call(client, "read_process", { executionId, from: "start", verbose: true }));
    expect(verbose).toContain(`server ${harness.instanceId}`);
    expect(verbose).toContain("completion confirmed");
    expect(verbose).not.toContain("State version");
    const refused = await call(client, "read_process", {
      executionId,
      cursor: "cursor-from-result",
      from: "end",
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Error INVALID_ARGUMENT: ");
    // The removed knownStateVersion is an unknown key like any other, not a tolerated no-op.
    const removed = await call(client, "read_process", { executionId, knownStateVersion: 1 });
    expect(removed.isError).toBe(true);
    expect(textOf(removed)).toContain("Error INVALID_ARGUMENT: ");
    expect(textOf(removed)).toContain('unknown key "knownStateVersion"');
    expect(textOf(removed)).not.toContain("did you mean");
  });

  it("keeps a default page of ordinary text well under 40,000 plain-text bytes", async () => {
    const { client, harness } = await connect();
    // Typical test-runner output: quotes, paths and newlines, shown raw in plain text.
    const line = '  ✓ tests/server.test.ts > tools/call > returns "an execution" record (12 ms)\n';
    harness.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", line.repeat(2000))
        .finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = await call(client, "exec_command", { command: "npm test", timeoutSeconds: 60 });
    const text = textOf(result);
    // The end of the output rides along after the head page; the first line still names the call for the rest.
    expect(text).toMatch(/\nShown: bytes 0–\d+ of \d+, then the last \d+ bytes /u);
    expect(text).toMatch(
      /^Execution \S+ is the handle for this run; final result; the rest: read_process executionId=\S+ cursor=\S+\n/u,
    );
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(DEFAULT_LIMITS.resultBytes);
  });

  it("shows the end of the output on the until-exit cursor read that first sees the run end", async () => {
    const { client, harness } = await connect();
    const process = new FakeProcess().emit("stdout", "start\n");
    harness.serverless.onStart = () => process;
    const started = textOf(
      await call(client, "exec_command", { command: "./build.sh", timeoutSeconds: 60, waitSeconds: 0 }),
    );
    const executionId = executionIdOf(started);
    const cursor = /cursor=(\S+)/u.exec(started)?.[1] ?? "";
    expect(cursor).not.toBe("");
    const rows = Array.from({ length: 7500 }, (_, index) => `row ${String(index).padStart(5, "0")}\n`).join("");
    setTimeout(
      () => process.emit("stdout", `${rows}ERROR at end\n`).finish({ status: "completed", exitCode: 3, reason: null }),
      20,
    );
    const text = textOf(await call(client, "read_process", { executionId, cursor, until: "exit", waitSeconds: 5 }));
    expect(text).toContain("Exited with code 3");
    expect(text).toMatch(/ bytes not shown(?:; line break added)? …\]\n/u);
    expect(text).toMatch(/ERROR at end\n$/u);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(DEFAULT_LIMITS.resultBytes);
  });

  it("refuses a label with a line break or control character before starting anything", async () => {
    const { client, harness } = await connect();
    for (const label of ["build\nExecution exe-forged", "tab\there", "bell\u0007", "sep\u2028x"]) {
      const result = await call(client, "exec_command", { command: "true", label, timeoutSeconds: 60 });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Error INVALID_ARGUMENT: ");
    }
    expect(harness.serverless.starts).toHaveLength(0);
    const ok = await call(client, "exec_command", { command: "true", label: "build — ünïcode", timeoutSeconds: 60 });
    expect(ok.isError).toBeUndefined();
    expect(textOf(ok)).toContain("(label: build — ünïcode)");
  });

  it("delivers control characters sent as JSON string escapes byte for byte", async () => {
    const { client, harness } = await connect();
    const process = new FakeProcess();
    harness.serverless.onStart = () => process;
    const started = textOf(await call(client, "exec_command", { command: "cat", terminal: true, timeoutSeconds: 60 }));
    const executionId = executionIdOf(started);
    const sent = await call(client, "write_stdin", { executionId, data: "\u0003\u0004" });
    expect(sent.isError).not.toBe(true);
    expect(textOf(sent)).toContain("handed off");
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
    expect(textOf(result)).toContain("Error INVALID_ARGUMENT: ");
    expect(harness.serverless.starts).toHaveLength(0);
    expect(harness.dedicated.creates).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("teaches exec_command's shape when the call uses cmd", async () => {
    const { client, harness, requests } = await connect();
    const result = await call(client, "exec_command", { cmd: "ls" });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain("Error INVALID_ARGUMENT: ");
    expect(text).toContain('"cmd"');
    expect(text).toContain('did you mean "command"');
    expect(text).toMatch(/exec_command accepts: command \(required\),[^.]*\bcheckoutPaths\b[^.]*\bwaitSeconds\b/u);
    expect(text).toContain('exec_command {"command":"ls"}');
    expect(harness.serverless.starts).toHaveLength(0);
    expect(harness.dedicated.creates).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("refuses PATH in env with a pointer to the path setting and starts nothing", async () => {
    const { client, harness, requests } = await connect();
    const result = await call(client, "exec_command", { command: "x", env: { PATH: "/x", BASH_ENV: "/y" } });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    // The refusal fits the teaching shape: the problem, then the accepted keys; the PATH advice leads the
    // recovery, and the example call still shows a valid shape.
    expect(text).toContain(
      "Error INVALID_ARGUMENT: env: cannot set PATH, which would hide the shared tool directories. exec_command accepts: command (required),",
    );
    expect(text).toContain(
      '\nRecovery: Extend PATH inside the command (export PATH=/dir:$PATH), or ask the operator to add directories with the path setting. Correct the arguments, for example: exec_command {"command":"ls"}',
    );
    expect(harness.serverless.starts).toHaveLength(0);
    expect(harness.dedicated.creates).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it("teaches edit_file's nested shape when the edits use old_string and new_string", async () => {
    const { client, requests } = await connect();
    const result = await call(client, "edit_file", {
      path: "notes.txt",
      edits: [{ old_string: "old", new_string: "new" }],
    });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain("Error INVALID_ARGUMENT: ");
    expect(text).toContain("edits.0");
    expect(text).toContain('did you mean "oldText"');
    expect(text).toContain('did you mean "newText"');
    expect(text).toContain("Each edits item accepts: oldText (required), newText (required), replaceAll.");
    expect(text).toContain('edit_file {"path":"notes.txt","edits":[{"oldText":"old","newText":"new"}]}');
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
    // The raw quotes fit the result budget, but escaping them inside the JSON-RPC text block exceeds the message bound.
    harness.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", '"'.repeat(35_000))
        .finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = await call(client, "exec_command", { command: "big", timeoutSeconds: 60, maxOutputBytes: 65_536 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Error RESOURCE_UNAVAILABLE: ");
    expect(textOf(result)).toContain("stdio message limit");
  });

  it("replaces a response above the result byte bound with RESOURCE_UNAVAILABLE", async () => {
    const { client, harness } = await connect({ resultBytes: 4096 });
    harness.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", "x".repeat(5000))
        .finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = await call(client, "exec_command", { command: "big", timeoutSeconds: 60, maxOutputBytes: 65_536 });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain("Error RESOURCE_UNAVAILABLE: ");
    expect(text).toContain("result limit");
  });

  it("serves file tools without compute", async () => {
    const { client, harness } = await connect();
    const result = await call(client, "stat_file", { path: "/mnt/archil" });
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toMatch(/^Directory \/mnt\/archil/iu);
    expect(harness.serverless.starts).toHaveLength(0);
  });

  it("keeps the API key out of provider failures", async () => {
    const { client } = await connect();
    const result = await call(client, "read_file", { path: "notes.txt" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain("key-secret-value");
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

describe("native read metrics", () => {
  it("adds what a grep page scanned and the byte range of a tail read to tool.call", async () => {
    const s3 = new FakeS3();
    await s3.start();
    try {
      s3.put("src/a.ts", "hit\nmiss\nhit\n");
      s3.put("logs/run.log", "one\ntwo\n");
      const objects = new ObjectClient({ baseUrl: s3.baseUrl, diskId: s3.diskId, apiKey: "key-test" });
      const files = new FileTools(objects, DEFAULT_LIMITS, new TokenCodec());
      const harness = createHarness();
      const { client } = await connectServer({ harness, backend: async () => ({ manager: harness.manager, files }) });
      expect((await call(client, "grep", { pattern: "hit", directory: "src", limit: 1 })).isError).not.toBe(true);
      expect((await call(client, "read_file", { path: "logs/run.log", from: "end" })).isError).not.toBe(true);
      expect((await call(client, "read_file", { path: "logs/run.log" })).isError).not.toBe(true);
      const calls = harness.logger.events.filter((event) => event.name === "tool.call").map((event) => event.fields);
      expect(calls).toEqual([
        {
          tool: "grep",
          outcome: "ok",
          code: null,
          elapsedMs: expect.any(Number),
          filesScanned: 1,
          bytesRead: 13,
          matches: 1,
          stoppedBy: "matchLimit",
        },
        {
          tool: "read_file",
          outcome: "ok",
          code: null,
          elapsedMs: expect.any(Number),
          from: "end",
          startByte: 0,
          endByte: 8,
        },
        { tool: "read_file", outcome: "ok", code: null, elapsedMs: expect.any(Number) },
      ]);
    } finally {
      await s3.stop();
    }
  });
});

describe("tool.call outcomes", () => {
  const toolCalls = (connection: Connection) =>
    connection.harness.logger.events.filter((event) => event.name === "tool.call").map((event) => event.fields);

  it("logs a start refused by a held checkout as an error with its code, execution and label", async () => {
    const connection = await connect();
    const { client, harness } = connection;
    harness.delegations.delegations = [
      { clientId: "holder", inodeId: 7, path: "project", isPending: false, isOrphaned: false },
    ];
    harness.serverless.onStart = () => {
      throw new ProviderError(
        "conflict",
        "invalid_request: Exec failed: Delegation checkout timed out. Server details: timed out after 5000 ms",
      );
    };
    const result = await call(client, "exec_command", {
      command: "make secret-command-marker",
      label: "Build the site",
      checkoutPaths: ["project"],
      timeoutSeconds: 60,
    });
    // The refused start is an execution result the caller reads, not a failed call.
    expect(result.isError).toBeUndefined();
    const executionId = executionIdOf(textOf(result));
    expect(toolCalls(connection)).toEqual([
      {
        tool: "exec_command",
        outcome: "error",
        code: "DELEGATION_CONFLICT",
        elapsedMs: expect.any(Number),
        executionId,
        label: "Build the site",
      },
    ]);
    expect(JSON.stringify(harness.logger.events)).not.toContain("secret-command-marker");
  });

  it("logs a successful start and a read by label with the resolved execution ID", async () => {
    const connection = await connect();
    const { client, harness } = connection;
    const process = new FakeProcess();
    harness.serverless.onStart = () => process;
    const started = textOf(
      await call(client, "exec_command", {
        command: "sleep 100",
        label: "watcher",
        timeoutSeconds: 60,
        waitSeconds: 0,
      }),
    );
    const executionId = executionIdOf(started);
    expect((await call(client, "read_process", { executionId: "watcher", waitSeconds: 0 })).isError).not.toBe(true);
    harness.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    const unlabelled = textOf(await call(client, "exec_command", { command: "true", timeoutSeconds: 60 }));
    expect(toolCalls(connection)).toEqual([
      { tool: "exec_command", outcome: "ok", code: null, elapsedMs: expect.any(Number), executionId, label: "watcher" },
      { tool: "read_process", outcome: "ok", code: null, elapsedMs: expect.any(Number), executionId, label: "watcher" },
      {
        tool: "exec_command",
        outcome: "ok",
        code: null,
        elapsedMs: expect.any(Number),
        executionId: executionIdOf(unlabelled),
      },
    ]);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("takes the execution from an error's context, and names none for an unknown handle", async () => {
    const connection = await connect();
    const { client, harness } = connection;
    const process = new FakeProcess();
    harness.serverless.onStart = () => process;
    const executionId = executionIdOf(
      textOf(await call(client, "exec_command", { command: "sleep 100", timeoutSeconds: 60, waitSeconds: 0 })),
    );
    expect((await call(client, "write_stdin", { executionId, data: "x" })).isError).toBe(true);
    expect((await call(client, "read_process", { executionId: "no-such-label" })).isError).toBe(true);
    expect(toolCalls(connection).slice(1)).toEqual([
      {
        tool: "write_stdin",
        outcome: "error",
        code: "STDIN_UNAVAILABLE",
        elapsedMs: expect.any(Number),
        executionId,
      },
      { tool: "read_process", outcome: "error", code: "EXECUTION_NOT_FOUND", elapsedMs: expect.any(Number) },
    ]);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("logs a call answered with a task with the execution the task follows", async () => {
    const connection = await connectServer({ era: "modern", declareTasks: true });
    const { harness, tasks } = connection;
    if (tasks === undefined) throw new Error("the client declares no tasks");
    const process = new FakeProcess();
    harness.serverless.onStart = () => process;
    const outcome = await tasks.callTool({
      name: "exec_command",
      arguments: { command: "sleep 30 # secret-command-marker", label: "slow", timeoutSeconds: 60, waitSeconds: 0 },
    });
    expect(outcome.kind).toBe("task");
    const created = harness.logger.events.find((event) => event.name === "task.created")?.fields;
    expect(created?.executionId).toEqual(expect.stringMatching(/^exe-/u));
    expect(toolCalls(connection)).toEqual([
      {
        tool: "exec_command",
        outcome: "task",
        code: null,
        elapsedMs: expect.any(Number),
        executionId: created?.executionId,
        label: "slow",
      },
    ]);
    expect(JSON.stringify(harness.logger.events)).not.toContain("secret-command-marker");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });
});

describe("write settlement logs", () => {
  it("records an unsettled write's error code in tool.call beside its write.settled event", async () => {
    const s3 = new FakeS3();
    await s3.start();
    try {
      s3.put("notes.txt", "old\n");
      s3.intercept = (_request, response, recorded) => {
        if (recorded.method !== "PUT") return false;
        s3.put("notes.txt", "theirs\n");
        response.writeHead(503, { "content-type": "application/xml" });
        response.end("<Error><Code>InternalError</Code><Message>failed</Message></Error>");
        return true;
      };
      const harness = createHarness();
      const objects = new ObjectClient({
        baseUrl: s3.baseUrl,
        diskId: s3.diskId,
        apiKey: "key-test",
        logger: harness.logger,
      });
      const files = new FileTools(objects, DEFAULT_LIMITS, new TokenCodec());
      const { client } = await connectServer({ harness, backend: async () => ({ manager: harness.manager, files }) });
      const result = await call(client, "write_file", { path: "notes.txt", content: "new\n" });
      expect(result.isError).toBe(true);
      const names = harness.logger.events.map((event) => event.name);
      expect(names.indexOf("write.settled")).toBeLessThan(names.indexOf("tool.call"));
      expect(harness.logger.events.find((event) => event.name === "write.settled")?.fields).toEqual({
        tool: "write_file",
        outcome: "unknown",
        resends: 0,
        statuses: "503",
        guarded: false,
        hadPrior: false,
      });
      expect(harness.logger.events.find((event) => event.name === "tool.call")?.fields).toMatchObject({
        tool: "write_file",
        outcome: "error",
        code: "OUTCOME_UNKNOWN",
      });
    } finally {
      await s3.stop();
    }
  });
});

describe("2025-era sessions", () => {
  it("initialize, list tools, resources and templates, and call a tool without errors", async () => {
    const { client, harness } = await connect();
    harness.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "hello\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    expect(client.getServerVersion()?.name).toBe(SERVER_NAME);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect((await client.listResources()).resources.length).toBeGreaterThan(0);
    expect(Array.isArray((await client.listResourceTemplates()).resourceTemplates)).toBe(true);
    const result = await call(client, "exec_command", { command: "echo hello", timeoutSeconds: 60 });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain("hello");
  });

  // Codes and isError are the contract; the message text may change.
  it.each<[string, string, (executionId: string) => Record<string, unknown>, string]>([
    ["invalid arguments", "exec_command", () => ({ command: "true", vcpuCount: 0 }), "INVALID_ARGUMENT"],
    [
      "an unknown execution",
      "read_process",
      () => ({ executionId: "exe-0123456789ab-0011223344556677" }),
      "EXECUTION_NOT_FOUND",
    ],
    [
      "another instance's execution",
      "read_process",
      () => ({ executionId: "exe-othertag-0011223344556677" }),
      "STALE_HANDLE",
    ],
    ["an object service failure", "stat_file", () => ({ path: "notes.txt" }), "RESOURCE_UNAVAILABLE"],
  ])("answer %s with an isError result carrying its code", async (_name, tool, args, code) => {
    const { client } = await connect();
    const result = await call(client, tool, args(""));
    expect(result.isError).toBe(true);
    expect(/^Error (\w+): /u.exec(result.content[0]?.text ?? "")?.[1]).toBe(code);
  });

  it("answer an unknown tool with a -32602 protocol error", async () => {
    const { client } = await connect();
    await expect(client.callTool({ name: "no_such_tool", arguments: {} })).rejects.toMatchObject({ code: -32602 });
  });

  it("answer tasks/get with -32601, since tasks exist only on 2026-07-28", async () => {
    const directory = mkdtempSync(join(tmpdir(), "archil-mcp-serve-"));
    try {
      const server = await startStdioServer(directory);
      server.io.write(initializeRequest(1));
      await server.io.next(1);
      server.io.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      server.io.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tasks/get", params: { taskId: "task-1" } }));
      const response = JSON.parse((await server.io.next(2)).at(-1) ?? "{}") as { error?: { code?: number } };
      expect(response.error?.code).toBe(-32601);
      server.stdin.end();
      expect(await server.running.closed).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("stdio lifecycle", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });
  const scratch = (): string => {
    const directory = mkdtempSync(join(tmpdir(), "archil-mcp-serve-"));
    directories.push(directory);
    return directory;
  };
  const names = (events: Record<string, unknown>[]): unknown[] => events.map((event) => event.event);
  const named = (events: Record<string, unknown>[], name: string) => events.filter((event) => event.event === name);

  it("logs ready, then shuts down when stdin ends and exits 0", async () => {
    const server = await startStdioServer(scratch());
    server.io.write(initializeRequest(1));
    await server.io.next(1);
    server.stdin.end();
    expect(await server.running.closed).toBe(0);
    const events = server.events();
    const order = names(events);
    expect(order.indexOf("server.ready")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("server.ready")).toBeLessThan(order.indexOf("server.shutdown"));
    expect(named(events, "server.ready")).toEqual([
      expect.objectContaining({
        contract: contractVersion(),
        instructionChars: SERVER_INSTRUCTIONS.length,
        configuredInstructionChars: 0,
      }),
    ]);
    expect(order.indexOf("server.shutdown")).toBeLessThan(order.indexOf("server.stopped"));
    expect(named(events, "server.shutdown")).toEqual([expect.objectContaining({ reason: "stdin closed" })]);
    expect(named(events, "server.stopped")).toEqual([expect.objectContaining({ unresolved: 0 })]);
  });

  it("logs the configured instruction length on ready", async () => {
    const server = await startStdioServer(scratch(), (config) => ({ ...config, instructions: "Use yarn." }));
    server.stdin.end();
    expect(await server.running.closed).toBe(0);
    expect(named(server.events(), "server.ready")).toEqual([
      expect.objectContaining({ configuredInstructionChars: "Use yarn.".length }),
    ]);
  });

  it("closes on a line over the incoming message bound, logs it and exits 0", async () => {
    const server = await startStdioServer(scratch(), (config) => ({
      ...config,
      limits: { ...config.limits, incomingMessageBytes: 1024 },
    }));
    server.stdin.write("x".repeat(2048));
    expect(await server.running.closed).toBe(0);
    const events = server.events();
    expect(named(events, "server.protocol_error")).toHaveLength(1);
    expect(named(events, "server.shutdown")).toEqual([expect.objectContaining({ reason: "stdin closed" })]);
  });

  it("falls back from a server/discover probe to initialize without shutting down", async () => {
    const server = await startStdioServer(scratch());
    server.io.write(discoverRequest(1));
    const [discovered] = await server.io.next(1);
    expect(JSON.parse(discovered ?? "{}")).toMatchObject({
      result: { capabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } } },
    });
    server.io.write(initializeRequest(2));
    const [initialized] = await server.io.next(2);
    expect(JSON.parse(initialized ?? "{}")).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
    server.io.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    server.io.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }));
    expect((await server.io.next(3)).at(-1)).toContain('"name":"exec_command"');
    // Discarding the probe instance closes it, but not the connection.
    expect(names(server.events())).not.toContain("server.shutdown");
    server.stdin.end();
    expect(await server.running.closed).toBe(0);
    expect(named(server.events(), "server.shutdown")).toHaveLength(1);
  });

  it("answers -32603, logs one factory failure and fails once when no instance can be built", async () => {
    const logger = new SilentLogger();
    const failures: string[] = [];
    const [client, server] = InMemoryTransport.createLinkedPair();
    const handle = serveMcp({
      build: () => {
        throw new Error("the catalog is gone");
      },
      transport: server,
      logger,
      fail: (reason) => failures.push(reason),
    });
    const responses: unknown[] = [];
    client.onmessage = (message) => responses.push(message);
    await client.start();
    await client.send(JSON.parse(initializeRequest(1)));
    await client.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await until(() => responses.length === 2);
    expect(responses).toEqual(
      [1, 2].map((id) => ({ jsonrpc: "2.0", id, error: { code: -32603, message: "Internal server error" } })),
    );
    expect(logger.events.filter((event) => event.name === "server.factory_failed")).toEqual([
      { name: "server.factory_failed", fields: { era: "legacy", reason: "the catalog is gone" } },
    ]);
    expect(failures).toEqual(["the catalog is gone"]);
    expect(logger.events.map((event) => event.name)).not.toContain("server.protocol_error");
    await handle.close();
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

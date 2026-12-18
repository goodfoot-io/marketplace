/**
 * The two protocol eras side by side through `serveMcp`: a 2025-era client
 * sees tools, resources and the Skills extension but no Tasks; a 2026-07-28
 * client discovers both the Tasks and the Skills extensions; and a modern client that does not declare tasks gets the same
 * content, `isError` and progress from every tool as a legacy client.
 *
 * Then `exec_command` tasks end to end over a client that declares the Tasks
 * extension: when a call becomes a task (rule 4), how its status and result
 * follow the execution record (rule 5), cancel (rule 6), not-found answers
 * (rule 7), the pin window and `ttlMs` (D10–D12), progress (rule 8) and the
 * diagnostics events (rule 9). Manager and store checks cover what the wire
 * cannot reach.
 *
 * @summary Era parity, extension discovery and exec_command tasks for the stdio server
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import type { CreateTaskResult, DetailedTask, TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import type { TaskStore } from "@modelcontextprotocol/server/ext/tasks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "../src/adapters/types.js";
import { DEFAULT_LIMITS } from "../src/config.js";
import { buildInputSchemas, type ToolName } from "../src/contracts.js";
import { DomainError } from "../src/errors.js";
import type { ExecutionManager, TaskView } from "../src/execution-manager.js";
import { renderStatusLine } from "../src/response-text.js";
import { PROGRESS_DELAY_MS, PROGRESS_INTERVAL_MS } from "../src/server.js";
import { BUNDLED_SKILL_URI } from "../src/skills.js";
import {
  ExecutionTaskStore,
  TASK_POLL_INTERVAL_MAX_MS,
  TASK_POLL_INTERVAL_MS,
  taskPollIntervalMs,
} from "../src/task-store.js";
import { createHarness, execInput, FakeProcess, type Harness, until } from "./support/fakes.js";
import { type Connection, type ConnectOptions, closeConnections, connectServer } from "./support/mcp.js";
import { normalizeNoise } from "./support/normalize.js";

afterEach(closeConnections);

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

describe("capabilities", () => {
  it("include tools, resources and the Skills extension, but not Tasks, for a 2025-era client", async () => {
    const { client } = await connectServer({ era: "legacy" });
    expect(client.getServerCapabilities()).toEqual({
      tools: { listChanged: true },
      resources: { listChanged: true },
      extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } },
    });
  });

  it("include both the Tasks and the Skills extensions for a 2026-07-28 client", async () => {
    const { client } = await connectServer({ era: "modern" });
    expect(client.getServerCapabilities()?.extensions).toEqual({
      "io.modelcontextprotocol/tasks": {},
      "io.modelcontextprotocol/skills": { directoryRead: true },
    });
  });

  it("serve skills/list and skills/get to a modern client that declares tasks", async () => {
    const { client } = await connectServer({ era: "modern", declareTasks: true });
    const skills = new SkillsClient(client);
    const listing = await skills.list();
    expect(listing.skills.map((skill) => skill.uri)).toEqual([BUNDLED_SKILL_URI]);
    expect((await skills.get(BUNDLED_SKILL_URI)).skill).toEqual(listing.skills[0]);
  });

  it("serve skills and an exec_command task round trip on one modern instance", async () => {
    const { client, tasks, harness } = await connectServer({ era: "modern", declareTasks: true });
    if (tasks === undefined) throw new Error("the client declares no tasks");
    const process = new FakeProcess();
    harness.serverless.onStart = () => process;
    const outcome = await tasks.callTool({
      name: "exec_command",
      arguments: { command: "sleep 30", timeoutSeconds: 60, waitSeconds: 0 },
    });
    if (outcome.kind !== "task") throw new Error("expected a task");
    expect((await new SkillsClient(client).list()).skills.map((skill) => skill.uri)).toEqual([BUNDLED_SKILL_URI]);
    process.finish({ status: "completed", exitCode: 0, reason: null });
    expect((await tasks.waitFor(outcome.task.taskId, { pollIntervalMs: 50 })).status).toBe("completed");
  });
});

// Arguments for one call of each tool. The execution tools act on the
// execution `exec_command` started first in the same session.
const CALLS: readonly (readonly [ToolName, (executionId: string) => Record<string, unknown>])[] = [
  ["exec_command", () => ({ command: "echo ok", timeoutSeconds: 60 })],
  ["read_process", (executionId) => ({ executionId, until: "exit" })],
  ["write_stdin", (executionId) => ({ executionId, data: "x" })],
  ["terminate_process", (executionId) => ({ executionId })],
  ["list_processes", () => ({})],
  ["read_file", () => ({ path: "notes.txt" })],
  ["write_file", () => ({ path: "notes.txt", content: "x" })],
  ["edit_file", () => ({ path: "notes.txt", edits: [{ oldText: "a", newText: "b" }] })],
  ["list_files", () => ({ path: "/mnt/archil" })],
  ["stat_file", () => ({ path: "/mnt/archil" })],
  ["glob", () => ({ pattern: "**/*.ts" })],
];

/**
 * Start one execution, then call `name` with its arguments.
 *
 * @param client - Connected client of either era
 * @param name - Tool to call after the execution has finished
 * @param args - Builds the tool's arguments from the execution ID
 * @returns The tool's content and `isError`, with execution IDs and elapsed seconds normalized
 */
async function callAfterExecution(
  client: Client,
  name: ToolName,
  args: (executionId: string) => Record<string, unknown>,
): Promise<{ text: string; isError: boolean | undefined }> {
  const started = (await client.callTool({ name: "exec_command", arguments: { command: "true" } })) as ToolResult;
  const executionId = /^Execution (\S+)/u.exec(started.content[0]?.text ?? "")?.[1] ?? "";
  const result = (await client.callTool({ name, arguments: args(executionId) })) as ToolResult;
  expect(result.content).toHaveLength(1);
  const [text] = normalizeNoise([started.content[0]?.text ?? "", result.content[0]?.text ?? ""]).slice(1);
  return { text: text ?? "", isError: result.isError };
}

describe("a modern client that does not declare tasks", () => {
  it.each(CALLS)("gets the same %s content and isError as a legacy client", async (name, args) => {
    const legacy = await connectServer({ era: "legacy" });
    const modern = await connectServer({ era: "modern" });
    expect(await callAfterExecution(modern.client, name, args)).toEqual(
      await callAfterExecution(legacy.client, name, args),
    );
  });

  it("receives the same progress notifications as a legacy client", async () => {
    const slow = (harness: Harness) => {
      harness.serverless.onStart = () =>
        new FakeProcess()
          .emit("stdout", "done\n")
          .finishLater({ status: "completed", exitCode: 0, reason: null }, PROGRESS_DELAY_MS + 400);
    };
    const progress = async (era: "legacy" | "modern") => {
      const { client, harness } = await connectServer({ era });
      slow(harness);
      const updates: { progress: number; message?: string }[] = [];
      const result = (await client.callTool(
        { name: "exec_command", arguments: { command: "sleep 1\necho done", timeoutSeconds: 60 } },
        { onprogress: (update) => updates.push(update) },
      )) as ToolResult;
      expect(result.isError).toBeUndefined();
      return updates[0];
    };
    const expected = { progress: 1, message: "$ sleep 1…" };
    expect(await progress("legacy")).toMatchObject(expected);
    expect(await progress("modern")).toMatchObject(expected);
  });
});

// ── exec_command tasks ──────────────────────────────────────────────────────

/** Window used where a test must see a pin lapse: long enough to set the scene, short enough to wait out. */
const SHORT_WINDOW_MS = 1500;

const textOf = (result: { content?: unknown }): string =>
  ((result.content as { text?: string }[] | undefined)?.[0]?.text ?? "") as string;

/**
 * A completed task's result text without the `Run:` line it adds as a first
 * result, for comparison with a later `read_process`, which leaves it out.
 *
 * @param text - Rendered task result
 * @returns The text without its `Run:` line
 */
const withoutRunLine = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !line.startsWith("Run: "))
    .join("\n");

/**
 * Make every serverless start in `harness` return one process that runs until the test ends it.
 *
 * @param harness - Fakes whose next start the process answers
 * @param output - Standard output the process emits at once
 * @returns The process, for the test to finish or break
 */
function running(harness: Harness, output = ""): FakeProcess {
  const process = new FakeProcess();
  if (output.length > 0) process.emit("stdout", output);
  harness.serverless.onStart = () => process;
  return process;
}

/**
 * Connect a 2026-07-28 client that declares the Tasks extension.
 *
 * @param options - Server and harness settings
 * @returns The connection, with its Tasks extension
 */
async function declared(options: ConnectOptions = {}): Promise<Connection & { tasks: TasksClientExtension }> {
  const connection = await connectServer({ era: "modern", declareTasks: true, ...options });
  const tasks = connection.tasks;
  if (tasks === undefined) throw new Error("the client declares no tasks");
  return { ...connection, tasks };
}

/**
 * Call exec_command through the Tasks extension and require a task.
 *
 * @param tasks - The client's Tasks extension
 * @param args - exec_command arguments over `timeoutSeconds: 60, waitSeconds: 0`
 * @returns The task handle the call answered with
 */
async function startTask(tasks: TasksClientExtension, args: Record<string, unknown> = {}): Promise<CreateTaskResult> {
  const outcome = await tasks.callTool({
    name: "exec_command",
    arguments: { command: "sleep 30", timeoutSeconds: 60, waitSeconds: 0, ...args },
  });
  if (outcome.kind !== "task") throw new Error(`expected a task, got ${textOf(outcome.result)}`);
  return outcome.task;
}

/**
 * Call exec_command through the Tasks extension and require an inline result.
 *
 * @param tasks - The client's Tasks extension
 * @param args - exec_command arguments over `timeoutSeconds: 60`
 * @returns The inline result
 */
async function startInline(tasks: TasksClientExtension, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const outcome = await tasks.callTool({ name: "exec_command", arguments: { timeoutSeconds: 60, ...args } });
  if (outcome.kind !== "result") throw new Error(`expected an inline result, got task ${outcome.task.taskId}`);
  return outcome.result as ToolResult;
}

/**
 * Poll `tasks/get` until the task reaches `status`.
 *
 * @param tasks - The client's Tasks extension
 * @param taskId - Task to poll
 * @param status - Status to wait for
 * @returns The first snapshot with that status
 */
async function pollUntil(tasks: TasksClientExtension, taskId: string, status: string): Promise<DetailedTask> {
  let snapshot: DetailedTask | undefined;
  await until(async () => {
    snapshot = await tasks.get(taskId);
    return snapshot.status === status;
  });
  if (snapshot === undefined) throw new Error("no snapshot");
  return snapshot;
}

/**
 * Poll `tasks/get` until the task completes.
 *
 * @param tasks - The client's Tasks extension
 * @param taskId - Task to poll
 * @returns The result inlined in the completed snapshot
 */
async function completedResult(tasks: TasksClientExtension, taskId: string): Promise<ToolResult> {
  const snapshot = await pollUntil(tasks, taskId, "completed");
  if (snapshot.status !== "completed") throw new Error(`the task is ${snapshot.status}`);
  return snapshot.result as unknown as ToolResult;
}

/**
 * Read an execution's verbose structured record without waiting.
 *
 * @param harness - Fakes holding the manager
 * @param executionId - Execution to read
 * @returns The `read_process` record
 */
async function record(harness: Harness, executionId: string): Promise<Record<string, unknown>> {
  return harness.manager.readProcess({ executionId, waitSeconds: 0, maxOutputBytes: 4096, raw: false, verbose: true });
}

const events = (harness: Harness, name: string) => harness.logger.events.filter((event) => event.name === name);

describe("rule 3: a task is its execution", () => {
  it("uses the execution ID as the task ID, which read_process, list_processes and terminate_process accept", async () => {
    const { client, tasks, harness } = await declared();
    const process = running(harness, "hello\n").killDisconnects();
    const task = await startTask(tasks);
    expect(task.taskId).toMatch(/^exe-0123456789ab-[0-9a-f]{16}$/u);
    const read = (await client.callTool({
      name: "read_process",
      arguments: { executionId: task.taskId },
    })) as ToolResult;
    expect(read.isError).toBeUndefined();
    expect(textOf(read)).toContain(`Execution ${task.taskId} is the handle for this run; next: `);
    const listed = (await client.callTool({ name: "list_processes", arguments: {} })) as ToolResult;
    expect(textOf(listed)).toContain(task.taskId);
    const stopped = (await client.callTool({
      name: "terminate_process",
      arguments: { executionId: task.taskId, waitSeconds: 2 },
    })) as ToolResult;
    expect(textOf(stopped)).toContain("Stopped on request after ");
    expect(process.killed).toBe(1);
  });
});

describe("rule 4: when exec_command returns a task", () => {
  it("returns a task for a declared call still running after waitSeconds: 1", async () => {
    const { tasks, harness } = await declared();
    running(harness);
    const task = await startTask(tasks, { waitSeconds: 1 });
    expect(task).toMatchObject({ status: "working", resultType: "task" });
  });

  it("returns a task for a declared call with waitSeconds: 0", async () => {
    const { tasks, harness } = await declared();
    running(harness);
    expect((await startTask(tasks, { waitSeconds: 0 })).status).toBe("working");
  });

  it("answers a modern call that does not declare tasks inline, exactly as a legacy call", async () => {
    const results: string[] = [];
    for (const era of ["modern", "legacy"] as const) {
      const { client, harness } = await connectServer({ era });
      running(harness);
      const result = (await client.callTool({
        name: "exec_command",
        arguments: { command: "sleep 30", timeoutSeconds: 60, waitSeconds: 0 },
      })) as ToolResult;
      expect(result.isError).toBeUndefined();
      results.push(normalizeNoise([textOf(result)])[0] ?? "");
      expect(events(harness, "task.created")).toEqual([]);
    }
    expect(results[0]).toMatch(
      /^Execution exe-#1 is the handle for this run; next: read_process executionId=exe-#1 cursor=<cursor> \(until: "exit" waits for the end\)\n(Starting|Running) for <s>/u,
    );
    expect(results[0]).toBe(results[1]);
  });

  it.each([
    ["stdin", { stdin: true }],
    ["terminal", { terminal: true }],
  ])("answers a declared call with %s inline", async (_name, args) => {
    const { tasks, harness } = await declared();
    running(harness);
    const result = await startInline(tasks, { command: "cat", waitSeconds: 0, ...args });
    expect(textOf(result)).toMatch(/^Execution \S+ is the handle for this run; next: [^\n]+\n(Starting|Running) for /u);
    expect(events(harness, "task.created")).toEqual([]);
  });

  it("answers a declared call that settles within the wait inline", async () => {
    const { tasks } = await declared();
    const result = await startInline(tasks, { command: "echo ok", waitSeconds: 2 });
    expect(textOf(result)).toMatch(
      /^Execution \S+ is the handle for this run; final result; nothing after this page\nExited with code 0 in /u,
    );
  });

  it("answers inline and logs task.declined when the task table is full", async () => {
    const { tasks, harness } = await declared({ harnessOptions: { taskLimit: 1 } });
    running(harness);
    await startTask(tasks);
    const result = await startInline(tasks, { command: "sleep 31", waitSeconds: 0 });
    expect(textOf(result)).toMatch(/^Execution \S+ is the handle for this run; next: [^\n]+\n(Starting|Running) for /u);
    expect(events(harness, "task.declined")).toEqual([
      { name: "task.declined", fields: { reason: "limit", outstanding: 1 } },
    ]);
  });

  // Cleanup "failed" is never set by the manager today; "unverified" takes the same resting-but-not-settled path.
  it("answers inline when the command exited but its dedicated cleanup is unverified at the end of the wait", async () => {
    const { tasks, harness } = await declared({ harnessOptions: { limits: { serverlessMaxSeconds: 0 } } });
    harness.dedicated.onCreate = (sandbox) => {
      sandbox.deleteIneffective = true;
    };
    const result = await startInline(tasks, { command: "true", waitSeconds: 2 });
    expect(textOf(result)).toContain("Cleanup unverified: ");
    expect(events(harness, "task.created")).toEqual([]);
  });

  it("answers inline when the outcome is unknown at the end of the wait", async () => {
    const { tasks, harness } = await declared();
    harness.serverless.onStart = () => {
      throw new ProviderError("transport", "connection reset");
    };
    const result = await startInline(tasks, { command: "true", waitSeconds: 2 });
    expect(textOf(result)).toContain("Outcome unknown after ");
    expect(events(harness, "task.created")).toEqual([]);
  });

  it.each<[string, (harness: Harness) => void | Promise<void>, Record<string, unknown>, ConnectOptions]>([
    ["INVALID_ARGUMENT", () => undefined, { command: "x", vcpuCount: 0 }, {}],
    [
      "CAPACITY_EXCEEDED",
      async (harness) => {
        running(harness);
        await harness.manager.execCommand(execInput({ command: "sleep 30", timeoutSeconds: 60 }));
      },
      { command: "sleep 31" },
      { harnessOptions: { config: { maxConcurrentExecutions: 1 } } },
    ],
    [
      "OPERATION_CONFLICT",
      async (harness) => {
        await harness.manager.execCommand(execInput({ command: "echo one", operationId: "op-shared" }));
      },
      { command: "echo two", operationId: "op-shared" },
      {},
    ],
    [
      "PROVIDER_REJECTED",
      () => undefined,
      { command: "true" },
      {
        backend: async () => {
          throw new DomainError("PROVIDER_REJECTED", "The API key was rejected.");
        },
      },
    ],
    [
      "RESOURCE_UNAVAILABLE",
      async (harness) => {
        await harness.manager.shutdown(0);
      },
      { command: "true" },
      {},
    ],
  ])(
    "answers a declared call failing with %s before the decision inline, as an undeclared call",
    async (code, prepare, args, options) => {
      const answers: ToolResult[] = [];
      for (const declare of [true, false]) {
        const { client, tasks, harness } = await connectServer({ era: "modern", declareTasks: declare, ...options });
        await prepare(harness);
        const call = { name: "exec_command", arguments: { timeoutSeconds: 60, waitSeconds: 0, ...args } };
        if (tasks === undefined) answers.push((await client.callTool(call)) as ToolResult);
        else {
          const outcome = await tasks.callTool(call);
          if (outcome.kind !== "result") throw new Error("a failing call returned a task");
          answers.push(outcome.result as ToolResult);
        }
      }
      expect(answers[0]?.isError).toBe(true);
      expect(textOf(answers[0] ?? {})).toContain(`Error ${code}: `);
      expect(normalizeNoise([textOf(answers[0] ?? {})])).toEqual(normalizeNoise([textOf(answers[1] ?? {})]));
    },
  );

  it("returns the same task for a replay while the execution runs, with its first page options", async () => {
    const { client, tasks, harness } = await declared();
    const process = running(harness, "x".repeat(2000));
    const first = await startTask(tasks, { operationId: "op-replay", maxOutputBytes: 100 });
    const again = await startTask(tasks, { operationId: "op-replay", maxOutputBytes: 4000 });
    expect(again.taskId).toBe(first.taskId);
    expect(again.createdAt).toBe(first.createdAt);
    expect(events(harness, "task.created")).toHaveLength(1);
    process.finish({ status: "completed", exitCode: 0, reason: null });
    const done = { result: await completedResult(tasks, first.taskId) };
    const read = (await client.callTool({
      name: "read_process",
      arguments: { executionId: first.taskId, until: "exit", waitSeconds: 0, maxOutputBytes: 100 },
    })) as ToolResult;
    expect(withoutRunLine(textOf(done.result))).toBe(textOf(read));
  });

  it("answers a replay after the execution rests with the inline replayed page", async () => {
    const { tasks, harness } = await declared();
    const process = running(harness);
    const task = await startTask(tasks, { operationId: "op-rested" });
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await pollUntil(tasks, task.taskId, "completed");
    const replayed = await startInline(tasks, { command: "sleep 30", operationId: "op-rested", waitSeconds: 0 });
    expect(textOf(replayed)).toMatch(
      new RegExp(
        `^Execution ${task.taskId} \\(replayed\\) is the handle for this run; final result; nothing after this page\\nExited with code 0`,
        "u",
      ),
    );
  });

  it("binds a first task when a declared replay finds an inline-started execution still running", async () => {
    const harness = createHarness();
    try {
      const plain = await connectServer({ era: "modern", harness });
      const withTasks = await declared({ harness });
      running(harness);
      const inline = (await plain.client.callTool({
        name: "exec_command",
        arguments: { command: "sleep 30", timeoutSeconds: 60, waitSeconds: 0, operationId: "op-late" },
      })) as ToolResult;
      const executionId = /^Execution (\S+)/u.exec(textOf(inline))?.[1];
      const task = await startTask(withTasks.tasks, { operationId: "op-late" });
      expect(task.taskId).toBe(executionId);
      expect(events(harness, "task.created")).toHaveLength(1);
    } finally {
      await closeConnections();
      await harness.manager.shutdown(2000);
      harness.dispose();
    }
  });

  it("answers an undeclared replay of a task-backed execution inline", async () => {
    const harness = createHarness();
    try {
      const withTasks = await declared({ harness });
      const plain = await connectServer({ era: "modern", harness });
      running(harness);
      const task = await startTask(withTasks.tasks, { operationId: "op-undeclared" });
      const inline = (await plain.client.callTool({
        name: "exec_command",
        arguments: { command: "sleep 30", timeoutSeconds: 60, waitSeconds: 0, operationId: "op-undeclared" },
      })) as ToolResult;
      expect(textOf(inline)).toMatch(
        new RegExp(`^Execution ${task.taskId} \\(replayed\\) is the handle for this run; next: `, "u"),
      );
    } finally {
      await closeConnections();
      await harness.manager.shutdown(2000);
      harness.dispose();
    }
  });
});

describe("the manager's task decision", () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const harness of harnesses.splice(0)) {
      await harness.manager.shutdown(2000);
      harness.dispose();
    }
  });
  const make = (options?: Parameters<typeof createHarness>[0]): Harness => {
    const harness = createHarness(options);
    harnesses.push(harness);
    return harness;
  };

  it("binds a task as it answers kind task, and never for an inline answer", async () => {
    const harness = make();
    const process = running(harness);
    const outcome = await harness.manager.execCommandOrTask(execInput({ command: "sleep 30", waitSeconds: 0 }));
    if (outcome.kind !== "task") throw new Error("expected a task");
    expect(harness.manager.taskView(outcome.executionId)).toMatchObject({ status: "working" });
    process.finish({ status: "completed", exitCode: 0, reason: null });
    harness.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "ok\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    for (const input of [
      execInput({ command: "echo settled", waitSeconds: 2 }),
      execInput({ command: "cat", stdin: true, waitSeconds: 0 }),
      execInput({ command: "cat", terminal: true, waitSeconds: 0 }),
    ]) {
      const inline = await harness.manager.execCommandOrTask(input);
      if (inline.kind !== "result") throw new Error("expected an inline result");
      expect(harness.manager.taskView(String(inline.result.executionId))).toBeUndefined();
    }
  });

  it("binds nothing for an aborted call", async () => {
    const harness = make();
    running(harness);
    const controller = new AbortController();
    controller.abort();
    const outcome = await harness.manager.execCommandOrTask(
      execInput({ command: "sleep 30", waitSeconds: 2 }),
      controller.signal,
    );
    if (outcome.kind !== "result") throw new Error("an aborted call returned a task");
    expect(harness.manager.taskView(String(outcome.result.executionId))).toBeUndefined();
    expect(events(harness, "task.created")).toEqual([]);
  });

  it("keeps a completed verdict when the cancelled stop's cleanup is confirmed after it", async () => {
    const harness = make({ limits: { serverlessMaxSeconds: 0 } });
    const process = new FakeProcess();
    harness.dedicated.onCreate = (sandbox) => {
      sandbox.deleteIneffective = true;
      sandbox.onRun = () => process;
    };
    const outcome = await harness.manager.execCommandOrTask(execInput({ command: "sleep 30", waitSeconds: 0 }));
    if (outcome.kind !== "task") throw new Error("expected a task");
    const { executionId } = outcome;
    await until(async () => (await record(harness, executionId)).status === "running");
    expect(harness.manager.cancelTask(executionId)).toBe(true);
    // Stopped on request but with cleanup unverified, the record rests without completion confirmed: completed.
    await until(() => harness.manager.taskView(executionId)?.status === "completed");
    expect(await record(harness, executionId)).toMatchObject({ stopReason: "user", cleanup: { status: "unverified" } });
    const sandbox = harness.dedicated.sandboxes[0];
    if (sandbox === undefined) throw new Error("no sandbox");
    sandbox.deleteIneffective = false;
    expect(harness.manager.cancelTask(executionId)).toBe(true);
    await until(async () => (await record(harness, executionId)).completionConfirmed === true);
    expect(harness.manager.taskView(executionId)?.status).toBe("completed");
    expect(events(harness, "task.completed")).toHaveLength(1);
  });
});

describe("rule 5: task status follows the record", () => {
  it("reports Starting and Running status lines, without the command, equal to the record's status line", async () => {
    const { tasks, harness } = await declared();
    let release: (process: FakeProcess) => void = () => undefined;
    harness.serverless.onStart = () =>
      new Promise<FakeProcess>((resolve) => {
        release = resolve;
      });
    const task = await startTask(tasks, { command: "sleep 30 # secret-marker" });
    const starting = await tasks.get(task.taskId);
    expect(starting.statusMessage).toMatch(/^Starting for \d+(\.\d+)?s$/u);
    release(new FakeProcess());
    const working = await pollUntil(tasks, task.taskId, "working");
    await until(async () => /^Running for /u.test((await tasks.get(task.taskId)).statusMessage ?? ""));
    for (const snapshot of [starting, working, task]) expect(snapshot.statusMessage).not.toContain("secret-marker");
    const view = harness.manager.taskView(task.taskId);
    expect(normalizeNoise([renderStatusLine(view?.state ?? {})])).toEqual(
      normalizeNoise([(await tasks.get(task.taskId)).statusMessage ?? ""]),
    );
  });

  it("reports a slow start with the record's status line", async () => {
    const { tasks, harness } = await declared();
    harness.serverless.onStart = () => new Promise<FakeProcess>(() => undefined);
    const established = Date.now();
    const task = await startTask(tasks);
    const clock = vi.spyOn(Date, "now").mockReturnValue(established + 31_000);
    try {
      const snapshot = await tasks.get(task.taskId);
      expect(snapshot.statusMessage).toMatch(/^Still starting after \d+(\.\d+)?s$/u);
      expect(snapshot.statusMessage).toBe(renderStatusLine(harness.manager.taskView(task.taskId)?.state ?? {}));
    } finally {
      clock.mockRestore();
    }
  });

  it.each<[string, (process: FakeProcess) => void, Record<string, unknown>]>([
    [
      "exit 0",
      (process) => process.emit("stdout", "done\n").finish({ status: "completed", exitCode: 0, reason: null }),
      {},
    ],
    [
      "exit 7",
      (process) => process.emit("stderr", "boom\n").finish({ status: "completed", exitCode: 7, reason: null }),
      { verbose: true },
    ],
    ["an unknown outcome after binding", (process) => process.emit("stdout", "partial\n").breakStream(), { raw: true }],
  ])("completes with exactly the read_process until-exit result after %s", async (_name, end, page) => {
    const { client, tasks, harness } = await declared();
    const process = running(harness);
    const task = await startTask(tasks, { maxOutputBytes: 2048, ...page });
    end(process);
    const done = { result: await completedResult(tasks, task.taskId) };
    const read = (await client.callTool({
      name: "read_process",
      arguments: { executionId: task.taskId, until: "exit", waitSeconds: 0, maxOutputBytes: 2048, ...page },
    })) as ToolResult;
    expect(withoutRunLine(textOf(done.result))).toBe(textOf(read));
    expect(done.result.content).toHaveLength(1);
    expect(done.result.isError).toBe(read.isError);
    expect(done.result.isError).toBeUndefined();
  });

  it("names the signal in the status message and the result of a task a signal ended", async () => {
    const { tasks, harness } = await declared();
    const process = running(harness);
    const task = await startTask(tasks, { maxOutputBytes: 2048 });
    process.finish({ status: "completed", exitCode: 135, reason: null });
    const reason = "Exited with code 135 in";
    const result = await completedResult(tasks, task.taskId);
    const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    expect(text).toContain(reason);
    expect(text).toContain(": Killed by SIGBUS (signal 7), reported as exit code 135");
    const status = (await tasks.get(task.taskId)).statusMessage ?? "";
    expect(status).toMatch(
      /^Exited with code 135 in \d+(\.\d+)?s: Killed by SIGBUS \(signal 7\), reported as exit code 135$/u,
    );
  });

  it("adds the run's facts to a completed task's result, which a later read_process leaves out", async () => {
    const { client, tasks, harness } = await declared();
    const process = running(harness);
    const task = await startTask(tasks, { maxOutputBytes: 2048, operationId: "op-task-facts" });
    process.emit("stdout", "done\n").finish({ status: "completed", exitCode: 0, reason: null });
    const done = textOf(await completedResult(tasks, task.taskId));
    const read = textOf(
      (await client.callTool({
        name: "read_process",
        arguments: { executionId: task.taskId, until: "exit", waitSeconds: 0, maxOutputBytes: 2048 },
      })) as ToolResult,
    );
    const runLine = "Run: 2 vCPU, 4096 MiB; operationId op-task-facts";
    expect(done.split("\n")).toContain(runLine);
    expect(read).not.toContain("Run:");
    expect(done.split("\n").filter((line) => line !== runLine)).toEqual(read.split("\n"));
  });

  it("completes with the read_process result when the command failed to start", async () => {
    const { client, tasks, harness } = await declared({ harnessOptions: { limits: { serverlessMaxSeconds: 0 } } });
    harness.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = -1;
    };
    const task = await startTask(tasks, { timeoutSeconds: 1 });
    const done = { result: await completedResult(tasks, task.taskId) };
    expect(textOf(done.result)).toContain("Failed to start: DEADLINE_EXCEEDED");
    const read = (await client.callTool({
      name: "read_process",
      arguments: { executionId: task.taskId, until: "exit", waitSeconds: 0 },
    })) as ToolResult;
    expect(withoutRunLine(textOf(done.result))).toBe(textOf(read));
    expect(done.result.isError).toBe(read.isError);
  });

  it("completes with the read_process result after its transcript was reclaimed", async () => {
    const { client, tasks, harness } = await declared({ harnessOptions: { globalSpoolBytes: 64 } });
    const process = running(harness, "x".repeat(40));
    const task = await startTask(tasks);
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await until(async () => (await record(harness, task.taskId)).completionConfirmed === true);
    harness.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "y".repeat(40)).finishLater({ status: "completed", exitCode: 0, reason: null });
    await harness.manager.execCommand(execInput({ command: "second", timeoutSeconds: 60 }));
    const done = { result: await completedResult(tasks, task.taskId) };
    expect(textOf(done.result)).toContain("reclaimed");
    const read = (await client.callTool({
      name: "read_process",
      arguments: { executionId: task.taskId, until: "exit", waitSeconds: 0 },
    })) as ToolResult;
    expect(withoutRunLine(textOf(done.result))).toBe(textOf(read));
  });

  it("delivers a completed task at once while a cleanup retry is in progress, with the page as it stands", async () => {
    const { client, tasks, harness } = await declared({ harnessOptions: { limits: { serverlessMaxSeconds: 0 } } });
    harness.dedicated.onCreate = (sandbox) => {
      sandbox.deleteIneffective = true;
    };
    const task = await startTask(tasks, { command: "true" });
    // The command exits 0 and deletion fails: the record rests with cleanup unverified and the verdict freezes.
    await until(() => events(harness, "task.completed").length === 1);
    expect(events(harness, "task.completed")[0]?.fields).toMatchObject({ status: "completed" });
    const sandbox = harness.dedicated.sandboxes[0];
    if (sandbox === undefined) throw new Error("no sandbox");
    sandbox.deleteIneffective = false;
    sandbox.deletingRefreshes = 1e6;
    // The retry stops resting: cleanup is in progress until a deletion that never confirms in this test.
    await client.callTool({ name: "terminate_process", arguments: { executionId: task.taskId, waitSeconds: 0 } });
    expect((await record(harness, task.taskId)).cleanup).toMatchObject({ status: "inProgress" });
    const started = Date.now();
    const delivered = await tasks.get(task.taskId);
    expect(Date.now() - started).toBeLessThan(500);
    expect(delivered.status).toBe("completed");
    if (delivered.status !== "completed") return;
    expect(textOf(delivered.result as unknown as ToolResult)).toContain("Cleanup in progress");
  });

  it("completes with RESOURCE_UNAVAILABLE and isError when the result exceeds resultBytes", async () => {
    const { tasks, harness } = await declared({ resultBytes: 4096 });
    const process = running(harness, "x".repeat(5000));
    const task = await startTask(tasks, { maxOutputBytes: 65_536 });
    process.finish({ status: "completed", exitCode: 0, reason: null });
    const done = { result: await completedResult(tasks, task.taskId) };
    expect(done.result.isError).toBe(true);
    expect(textOf(done.result)).toContain("Error RESOURCE_UNAVAILABLE: ");
  });
});

describe("the task store", () => {
  const view: TaskView = {
    executionId: "exe-0123456789ab-0011223344556677",
    status: "completed",
    createdAt: 1_000,
    lastUpdatedAt: 2_000,
    ttlMs: 1_000,
    page: { maxOutputBytes: 4096, raw: false, verbose: false },
    state: { status: "exited", exitCode: 0, elapsedSeconds: 1, totalOutputBytes: 0 },
  };
  const store = (manager: Partial<ExecutionManager>): TaskStore =>
    new ExecutionTaskStore({
      manager: async () => manager as ExecutionManager,
      readSchema: buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 600 }).read_process,
      limits: { resultBytes: DEFAULT_LIMITS.resultBytes, outgoingMessageBytes: 16 * 1024 * 1024 },
    });

  it.each([
    [0, TASK_POLL_INTERVAL_MS],
    [39_999, TASK_POLL_INTERVAL_MS],
    [60_000, 3000],
    [89_999, 4000],
    [300_000, 15_000],
    [600_000, TASK_POLL_INTERVAL_MAX_MS],
    [86_400_000, TASK_POLL_INTERVAL_MAX_MS],
  ])("suggests polling a task %d ms old every %d ms", (elapsedMs, interval) => {
    expect(taskPollIntervalMs(elapsedMs)).toBe(interval);
  });

  it("never suggests a shorter interval as a working task ages", async () => {
    const working: TaskView = { ...view, status: "working", createdAt: 0, state: { status: "running" } };
    const tasks = store({ taskPinWindowMs: 600_000, serveTask: () => working });
    const clock = vi.spyOn(Date, "now");
    const hints: number[] = [];
    try {
      for (let elapsed = 0; elapsed <= 900_000; elapsed += 7_000) {
        clock.mockReturnValue(elapsed);
        hints.push((await tasks.get(working.executionId))?.pollIntervalMs ?? Number.NaN);
      }
    } finally {
      clock.mockRestore();
    }
    expect(hints[0]).toBe(TASK_POLL_INTERVAL_MS);
    expect(hints.at(-1)).toBe(TASK_POLL_INTERVAL_MAX_MS);
    for (const [index, hint] of hints.entries()) expect(hint).toBeGreaterThanOrEqual(hints[index - 1] ?? 0);
  });

  it("keeps the polling hint at a quarter of the pin window, so every promise spans four polls", async () => {
    const working: TaskView = { ...view, status: "working", createdAt: 0, state: { status: "running" } };
    const tasks = store({ taskPinWindowMs: 30_000, serveTask: () => working });
    const clock = vi.spyOn(Date, "now").mockReturnValue(600_000);
    try {
      expect((await tasks.get(working.executionId))?.pollIntervalMs).toBe(7_500);
    } finally {
      clock.mockRestore();
    }
  });

  it("completes with an error result, never failed, when reading the result throws", async () => {
    const task = await store({
      taskPinWindowMs: 600_000,
      serveTask: () => view,
      readProcess: async () => {
        throw new Error("the transcript is gone");
      },
    }).get(view.executionId);
    expect(task).toMatchObject({ status: "completed", result: { isError: true } });
    expect(JSON.stringify(task)).toContain("Error OUTCOME_UNKNOWN: ");
  });

  it("refuses a task bound to a principal and answers a principal's request as not found", async () => {
    const tasks = store({
      taskPinWindowMs: 600_000,
      taskView: () => view,
      serveTask: () => view,
      cancelTask: () => true,
    });
    await expect(
      tasks.create({ ttlMs: 1000, principal: "client:user", context: { executionId: view.executionId } }),
    ).rejects.toThrow();
    expect(await tasks.get(view.executionId, { principal: "client:user" })).toBeUndefined();
    expect(await tasks.cancel(view.executionId, { principal: "client:user" })).toBe(false);
  });

  it("answers not found while the Archil checks fail", async () => {
    const failing: TaskStore = new ExecutionTaskStore({
      manager: async () => {
        throw new DomainError("PROVIDER_REJECTED", "The API key was rejected.");
      },
      readSchema: buildInputSchemas({ vcpuCount: 2, memSizeMib: 4096, timeoutSeconds: 600 }).read_process,
      limits: { resultBytes: DEFAULT_LIMITS.resultBytes, outgoingMessageBytes: 16 * 1024 * 1024 },
    });
    expect(await failing.get(view.executionId)).toBeUndefined();
    expect(await failing.cancel(view.executionId)).toBe(false);
  });
});

describe("rule 6: cancelling a task stops its command", () => {
  it("acknowledges, stays working until the stop is confirmed, then reports cancelled", async () => {
    const { client, tasks, harness } = await declared();
    const process = running(harness, "partial\n");
    process.onKill = () => undefined;
    const task = await startTask(tasks);
    await tasks.cancel(task.taskId);
    await until(() => process.killed === 1);
    expect((await tasks.get(task.taskId)).status).toBe("working");
    process.breakStream("Process is disconnected");
    const cancelled = await pollUntil(tasks, task.taskId, "cancelled");
    expect(cancelled.statusMessage).toMatch(/^Stopped on request after /u);
    const read = (await client.callTool({
      name: "read_process",
      arguments: { executionId: task.taskId, from: "start" },
    })) as ToolResult;
    expect(textOf(read)).toContain("partial");
  });

  it("reports completed when the command already exited", async () => {
    const { tasks, harness } = await declared();
    const process = running(harness);
    const task = await startTask(tasks);
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await until(async () => (await record(harness, task.taskId)).completionConfirmed === true);
    await tasks.cancel(task.taskId);
    expect((await tasks.get(task.taskId)).status).toBe("completed");
    expect(process.killed).toBe(0);
  });

  it("reports completed when the command exits on its own before the kill lands", async () => {
    const { tasks, harness } = await declared();
    const process = running(harness);
    process.onKill = () => process.finish({ status: "completed", exitCode: 3, reason: null });
    const task = await startTask(tasks);
    await tasks.cancel(task.taskId);
    const done = await completedResult(tasks, task.taskId);
    expect(textOf(done)).toContain("Exited with code 3");
  });

  it("reports completed when terminate_process, not a cancel, stopped the command", async () => {
    const { client, tasks, harness } = await declared();
    running(harness).killDisconnects();
    const task = await startTask(tasks);
    await client.callTool({ name: "terminate_process", arguments: { executionId: task.taskId, waitSeconds: 2 } });
    const done = await pollUntil(tasks, task.taskId, "completed");
    expect(done.statusMessage).toMatch(/^Stopped on request after /u);
  });

  it("sends one stop for a second cancel", async () => {
    const { tasks, harness } = await declared();
    const process = running(harness);
    process.onKill = () => undefined;
    const task = await startTask(tasks);
    await tasks.cancel(task.taskId);
    await tasks.cancel(task.taskId);
    process.breakStream("Process is disconnected");
    await pollUntil(tasks, task.taskId, "cancelled");
    expect(process.killed).toBe(1);
  });

  it("sends one stop when a cancel races terminate_process", async () => {
    const { client, tasks, harness } = await declared();
    const process = running(harness).killDisconnects();
    const task = await startTask(tasks);
    await Promise.all([
      tasks.cancel(task.taskId),
      client.callTool({ name: "terminate_process", arguments: { executionId: task.taskId, waitSeconds: 2 } }),
    ]);
    await pollUntil(tasks, task.taskId, "cancelled");
    expect(process.killed).toBe(1);
  });

  /**
   * Bring a task into a scenario, stop it through `terminate_process` or
   * `tasks/cancel`, and report what the providers saw.
   *
   * @param via - How the stop is requested
   * @param scenario - The resting-but-unsettled state the task is in when the stop arrives
   * @returns Provider call counts, the recorded stop request and the task status afterwards
   */
  async function twin(
    via: "terminate" | "cancel",
    scenario: "serverless unknown" | "dedicated unknown" | "cleanup unverified",
  ): Promise<{ kills: number; stops: number; deletes: number; stopRequested: unknown; status: string }> {
    const dedicated = scenario !== "serverless unknown";
    const { client, tasks, harness } = await declared(
      dedicated ? { harnessOptions: { limits: { serverlessMaxSeconds: 0 } } } : {},
    );
    const process = new FakeProcess();
    if (dedicated)
      harness.dedicated.onCreate = (sandbox) => {
        sandbox.onRun = () => process;
        if (scenario === "cleanup unverified") sandbox.deleteIneffective = true;
        else sandbox.stopFailure = new ProviderError("transport", "stop refused");
      };
    else harness.serverless.onStart = () => process;
    const task = await startTask(tasks);
    await until(async () => (await record(harness, task.taskId)).status === "running");
    if (scenario === "cleanup unverified") process.finish({ status: "completed", exitCode: 0, reason: null });
    else {
      // The dedicated environment fails with the stream, so no reattach is tried; its stop is then refused.
      const sandbox = harness.dedicated.sandboxes[0];
      if (dedicated && sandbox !== undefined) sandbox.status = "failed";
      process.breakStream("Process connection closed before exit");
    }
    await until(async () => {
      const state = await record(harness, task.taskId);
      return scenario === "cleanup unverified"
        ? (state.cleanup as { status: string }).status === "unverified"
        : state.status === "unknown" && (!dedicated || (state.cleanup as { status: string }).status === "unverified");
    }, 20_000);
    if (via === "terminate")
      await client.callTool({ name: "terminate_process", arguments: { executionId: task.taskId, waitSeconds: 0 } });
    else await tasks.cancel(task.taskId);
    const sandbox = harness.dedicated.sandboxes[0];
    if (scenario === "cleanup unverified") await until(() => sandbox?.deletes === 2);
    else if (dedicated) await until(() => process.killed === 1);
    else await until(async () => (await record(harness, task.taskId)).stopRequested === "user");
    const snapshot = await tasks.get(task.taskId);
    return {
      kills: process.killed,
      stops: sandbox?.stops ?? 0,
      deletes: sandbox?.deletes ?? 0,
      stopRequested: (await record(harness, task.taskId)).stopRequested,
      status: snapshot.status,
    };
  }

  // A dedicated cleanup that "failed" is never produced by the manager today; requestStop treats it as "unverified".
  // Retrying an unverified cleanup records no stop request, through either path.
  it.each<[string, "serverless unknown" | "dedicated unknown" | "cleanup unverified", string | null]>([
    ["serverless unknown", "serverless unknown", "user"],
    ["dedicated unknown with a live process", "dedicated unknown", "user"],
    ["dedicated cleanup unverified", "cleanup unverified", null],
  ])(
    "stops a task in the %s state exactly as terminate_process does, and keeps it completed",
    async (_name, scenario, stopRequested) => {
      const terminated = await twin("terminate", scenario);
      const cancelled = await twin("cancel", scenario);
      expect(cancelled).toEqual(terminated);
      expect(cancelled.status).toBe("completed");
      expect(cancelled.stopRequested).toBe(stopRequested);
    },
    40_000,
  );
});

describe("rule 7: unknown tasks fail closed", () => {
  const notFound = { code: -32602 };

  it.each([
    ["a random ID", async () => "exe-0123456789ab-0011223344556677"],
    ["another instance's ID", async () => "exe-othertag-0011223344556677"],
  ])("answers tasks/get and tasks/cancel for %s with -32602", async (_name, id) => {
    const { tasks } = await declared();
    const taskId = await id();
    await expect(tasks.get(taskId)).rejects.toMatchObject(notFound);
    await expect(tasks.cancel(taskId)).rejects.toMatchObject(notFound);
  });

  it("answers -32602 for an inline-started execution, retained or evicted", async () => {
    const { client, tasks } = await declared({ harnessOptions: { limits: { completedRecords: 1 } } });
    const first = await startInline(tasks, { command: "echo one", waitSeconds: 2 });
    const firstId = /^Execution (\S+)/u.exec(textOf(first))?.[1] ?? "";
    await expect(tasks.get(firstId)).rejects.toMatchObject(notFound);
    await expect(tasks.cancel(firstId)).rejects.toMatchObject(notFound);
    await startInline(tasks, { command: "echo two", waitSeconds: 2 });
    await startInline(tasks, { command: "echo three", waitSeconds: 2 });
    const gone = (await client.callTool({ name: "read_process", arguments: { executionId: firstId } })) as ToolResult;
    expect(textOf(gone)).toContain("Error EXECUTION_NOT_FOUND: ");
    await expect(tasks.get(firstId)).rejects.toMatchObject(notFound);
    await expect(tasks.cancel(firstId)).rejects.toMatchObject(notFound);
  });

  it("answers -32602 for a delivered task once its record is evicted", async () => {
    const { tasks, harness } = await declared({ harnessOptions: { limits: { completedRecords: 1 } } });
    const process = running(harness);
    const task = await startTask(tasks);
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await pollUntil(tasks, task.taskId, "completed");
    harness.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    await startInline(tasks, { command: "echo two", waitSeconds: 2 });
    await startInline(tasks, { command: "echo three", waitSeconds: 2 });
    await expect(tasks.get(task.taskId)).rejects.toMatchObject(notFound);
    await expect(tasks.cancel(task.taskId)).rejects.toMatchObject(notFound);
  });
});

describe("retention and ttl (D10–D12)", () => {
  it("promises one pin window at creation and extends the promise on each working poll", async () => {
    const { tasks, harness } = await declared();
    running(harness);
    const task = await startTask(tasks);
    expect(task.ttlMs).toBe(harness.manager.taskPinWindowMs);
    const before = Date.now();
    const snapshot = await tasks.get(task.taskId);
    const after = Date.now();
    const createdAt = Date.parse(snapshot.createdAt);
    expect(snapshot.ttlMs).toBeGreaterThanOrEqual(before + harness.manager.taskPinWindowMs - createdAt);
    expect(snapshot.ttlMs).toBeLessThanOrEqual(after + harness.manager.taskPinWindowMs - createdAt);
  });

  it("reports the post-delivery ttl in the delivering response itself and logs the release", async () => {
    const { tasks, harness } = await declared();
    const process = running(harness);
    const task = await startTask(tasks);
    process.finish({ status: "completed", exitCode: 0, reason: null });
    const delivered = await pollUntil(tasks, task.taskId, "completed");
    expect(delivered.ttlMs).toBe(Date.parse(delivered.lastUpdatedAt) - Date.parse(delivered.createdAt));
    expect(events(harness, "task.released")).toEqual([
      {
        name: "task.released",
        fields: { executionId: task.taskId, reason: "delivered", outstanding: 0, pinned: 0 },
      },
    ]);
  });

  it("keeps a cancelled task's record until its last promise, then releases it by the window", async () => {
    const { client, tasks, harness } = await declared({
      harnessOptions: { taskPinWindowMs: SHORT_WINDOW_MS, limits: { completedRecords: 1 } },
    });
    const process = running(harness);
    process.onKill = () => undefined;
    const task = await startTask(tasks);
    const promised = Date.parse(task.createdAt) + (task.ttlMs ?? 0);
    await tasks.cancel(task.taskId);
    // A working poll after the cancel repeats the last promise instead of extending it.
    const afterCancel = await tasks.get(task.taskId);
    expect(afterCancel.status).toBe("working");
    expect(Date.parse(afterCancel.createdAt) + (afterCancel.ttlMs ?? 0)).toBe(promised);
    process.breakStream("Process is disconnected");
    await until(async () => (await record(harness, task.taskId)).completionConfirmed === true);
    harness.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    await startInline(tasks, { command: "echo two", waitSeconds: 2 });
    await startInline(tasks, { command: "echo three", waitSeconds: 2 });
    expect(Date.now()).toBeLessThan(promised);
    const kept = (await client.callTool({
      name: "read_process",
      arguments: { executionId: task.taskId },
    })) as ToolResult;
    expect(kept.isError).toBeUndefined();
    await until(() => Date.now() >= promised + 10);
    await startInline(tasks, { command: "echo four", waitSeconds: 2 });
    expect(events(harness, "task.released")).toEqual([
      { name: "task.released", fields: { executionId: task.taskId, reason: "window", outstanding: 0, pinned: 0 } },
    ]);
    await expect(tasks.get(task.taskId)).rejects.toMatchObject({ code: -32602 });
  });

  it("releases an abandoned task by the window once it ends, after holding it while it ran", async () => {
    const { client, tasks, harness } = await declared({
      harnessOptions: { taskPinWindowMs: 300, limits: { completedRecords: 1 } },
    });
    const process = running(harness);
    const task = await startTask(tasks);
    harness.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    await until(() => Date.now() >= Date.parse(task.createdAt) + 600);
    await startInline(tasks, { command: "echo two", waitSeconds: 2 });
    await startInline(tasks, { command: "echo three", waitSeconds: 2 });
    // Running past its promise, the record is still held: a running record is never evicted.
    expect(
      ((await client.callTool({ name: "read_process", arguments: { executionId: task.taskId } })) as ToolResult)
        .isError,
    ).toBeUndefined();
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await until(() => events(harness, "task.released").length === 1);
    expect(events(harness, "task.released")[0]?.fields).toMatchObject({ executionId: task.taskId, reason: "window" });
    await startInline(tasks, { command: "echo four", waitSeconds: 2 });
    await expect(tasks.get(task.taskId)).rejects.toMatchObject({ code: -32602 });
  });

  it("declines a third concurrent task at a limit of two and counts outstanding tasks exactly", async () => {
    const { tasks, harness } = await declared({ harnessOptions: { taskLimit: 2 } });
    const processes: FakeProcess[] = [];
    harness.serverless.onStart = () => {
      const process = new FakeProcess();
      processes.push(process);
      return process;
    };
    const first = await startTask(tasks, { command: "sleep 1" });
    await startTask(tasks, { command: "sleep 2" });
    await startInline(tasks, { command: "sleep 3", waitSeconds: 0 });
    expect(events(harness, "task.created").map((event) => event.fields.outstanding)).toEqual([1, 2]);
    expect(events(harness, "task.declined")).toEqual([
      { name: "task.declined", fields: { reason: "limit", outstanding: 2 } },
    ]);
    processes[0]?.finish({ status: "completed", exitCode: 0, reason: null });
    await pollUntil(tasks, first.taskId, "completed");
    expect(events(harness, "task.released")[0]?.fields).toMatchObject({ outstanding: 1, pinned: 0 });
    await startTask(tasks, { command: "sleep 4" });
    expect(events(harness, "task.created").map((event) => event.fields.outstanding)).toEqual([1, 2, 2]);
  });
});

describe("rule 8: progress stops at a task", () => {
  it("sends no progress notifications after a task answer", async () => {
    const { tasks, harness } = await declared();
    running(harness);
    const updates: unknown[] = [];
    const outcome = await tasks.callTool(
      { name: "exec_command", arguments: { command: "sleep 30", timeoutSeconds: 60, waitSeconds: 1 } },
      { onprogress: (update) => updates.push(update) },
    );
    expect(outcome.kind).toBe("task");
    const seen = updates.length;
    await new Promise((resolve) => setTimeout(resolve, PROGRESS_INTERVAL_MS + 1000));
    expect(updates.length).toBe(seen);
  });
});

describe("rule 9: task events", () => {
  it("logs each task event with exactly its documented fields and never the command", async () => {
    const { tasks, harness } = await declared();
    const process = running(harness);
    const task = await startTask(tasks, { command: "sleep 30 # secret-marker" });
    process.onKill = () => process.breakStream("Process is disconnected");
    await tasks.cancel(task.taskId);
    await pollUntil(tasks, task.taskId, "cancelled");
    const keys = (name: string) => events(harness, name).map((event) => Object.keys(event.fields).sort());
    expect(keys("task.created")).toEqual([["executionId", "outstanding", "pinned"]]);
    expect(keys("task.cancel_requested")).toEqual([["executionId", "verdictOpen"]]);
    expect(keys("task.completed")).toEqual([["elapsedMs", "executionId", "status"]]);
    expect(keys("task.released")).toEqual([["executionId", "outstanding", "pinned", "reason"]]);
    expect(events(harness, "tool.call").find((event) => event.fields.outcome === "task")?.fields).toEqual({
      tool: "exec_command",
      outcome: "task",
      code: null,
      elapsedMs: expect.any(Number),
      executionId: events(harness, "task.created")[0]?.fields.executionId,
    });
    expect(events(harness, "task.completed")[0]?.fields).toMatchObject({ status: "cancelled" });
    expect(JSON.stringify(harness.logger.events.filter((event) => event.name.startsWith("task.")))).not.toContain(
      "secret-marker",
    );
  });

  it("logs task.completed once, also for a task nobody polls", async () => {
    const { tasks, harness } = await declared();
    const process = running(harness);
    const task = await startTask(tasks);
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await until(() => events(harness, "task.completed").length === 1);
    expect(events(harness, "task.completed")[0]?.fields).toMatchObject({
      executionId: task.taskId,
      status: "completed",
    });
    await tasks.get(task.taskId);
    await tasks.get(task.taskId);
    expect(events(harness, "task.completed")).toHaveLength(1);
  });
});

describe("tasks across a restart", () => {
  it("answers tasks/get for an earlier instance's execution as completed, with the read_process text", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "archil-mcp-state-"));
    const earlier = createHarness({ stateDir });
    try {
      earlier.serverless.onStart = () =>
        new FakeProcess().emit("stdout", "built\n").finishLater({ status: "completed", exitCode: 2, reason: null });
      const done = await earlier.manager.execCommand(execInput({ command: "make", verbose: false }));
      const executionId = String(done.executionId);
      await earlier.manager.shutdown(2000);
      earlier.registry.release();

      const { client, tasks } = await declared({ harnessOptions: { stateDir, instanceId: "srv-fedcba9876543210" } });
      const task = await tasks.get(executionId);
      expect(task).toMatchObject({ taskId: executionId, status: "completed" });
      const read = (await client.callTool({
        name: "read_process",
        arguments: { executionId, until: "exit", waitSeconds: 0 },
      })) as ToolResult;
      expect((task as DetailedTask & { result: ToolResult }).result.content).toEqual(read.content);
      expect(textOf(read)).toContain("code 2");
      // The task is known, so a cancel is acknowledged; it changes nothing.
      await tasks.cancel(executionId);
      expect((await tasks.get(executionId)).status).toBe("completed");
      // Tasks stay exact: a suffix of the same ID is not a task.
      await expect(tasks.get(executionId.slice(-8))).rejects.toMatchObject({ code: -32602 });
      await expect(tasks.get("exe-0123456789ab-0011223344556677")).rejects.toMatchObject({ code: -32602 });
    } finally {
      earlier.dispose();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("answers a live instance's running execution as working, then completed once that instance has exited", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "archil-mcp-state-"));
    const earlier = createHarness({ stateDir });
    const process = new FakeProcess();
    try {
      earlier.serverless.onStart = () => process;
      const started = await earlier.manager.execCommand(execInput({ command: "make", verbose: false }));
      const executionId = String(started.executionId);
      await until(() => earlier.registry.records().some((entry) => entry.status === "running"));
      earlier.registry.flush();

      // A reconnect: the new server starts while the old one still runs the command.
      const { tasks } = await declared({ harnessOptions: { stateDir, instanceId: "srv-fedcba9876543210" } });
      expect(await tasks.get(executionId)).toMatchObject({ taskId: executionId, status: "working" });
      // The cancel is acknowledged, but no stop reaches another instance's command: the task keeps working.
      await tasks.cancel(executionId);
      expect(process.killed).toBe(0);
      expect((await tasks.get(executionId)).status).toBe("working");

      process.finish({ status: "completed", exitCode: 0, reason: null });
      await earlier.manager.shutdown(2000);
      earlier.registry.release();
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2001 });
      expect(await tasks.get(executionId)).toMatchObject({ taskId: executionId, status: "completed" });
    } finally {
      vi.useRealTimers();
      earlier.dispose();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

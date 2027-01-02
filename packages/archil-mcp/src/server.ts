/**
 * Registers the thirteen tools on an MCP server with their annotations and
 * progress notifications. Each result is rendered to bounded plain text by
 * tool-result.ts. Domain failures are returned as error results rather than
 * thrown to the protocol layer.
 *
 * @summary MCP registration for the thirteen-tool Archil surface
 */

import {
  McpServer,
  type ServerContext,
  type ServerExtension,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import type { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { declaresTasksExtension, TasksExtension, type TaskToolResult } from "@modelcontextprotocol/server/ext/tasks";
import type { z } from "zod";
import { DEFAULT_LIMITS } from "./config.js";
import { buildInputSchemas, type StartupDefaults, TOOL_DESCRIPTIONS, type ToolName } from "./contracts.js";
import { DomainError, errorMessage } from "./errors.js";
import type { ExecutionManager } from "./execution-manager.js";
import type { FileTools } from "./files.js";
import { composeInstructions } from "./instructions.js";
import { createArgumentGuide } from "./invalid-arguments.js";
import type { Logger } from "./logging.js";
import { ExecutionTaskStore } from "./task-store.js";
import { type ToolResultLimits, toCallToolResult, toErrorResult } from "./tool-result.js";
import { SERVER_VERSION } from "./version.js";

export const SERVER_NAME = "archil";

export interface Annotation {
  title: string;
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
}

/**
 * MCP tool annotations published in tools/list. Claude Code labels a call
 * `<server> - <annotations.title> (MCP)(<arguments>)`, so titles stay short.
 */
export const ANNOTATIONS: Readonly<Record<ToolName, Annotation>> = Object.freeze({
  exec_command: { title: "Shell", readOnly: false, destructive: true, idempotent: false },
  read_process: { title: "Read output", readOnly: true, destructive: false, idempotent: true },
  write_stdin: { title: "Send input", readOnly: false, destructive: true, idempotent: false },
  terminate_process: { title: "Stop execution", readOnly: false, destructive: true, idempotent: true },
  list_processes: { title: "List executions", readOnly: true, destructive: false, idempotent: true },
  read_file: { title: "Read file", readOnly: true, destructive: false, idempotent: true },
  write_file: { title: "Write file", readOnly: false, destructive: true, idempotent: true },
  edit_file: { title: "Edit file", readOnly: false, destructive: true, idempotent: false },
  delete_files: { title: "Delete files", readOnly: false, destructive: true, idempotent: true },
  list_files: { title: "List files", readOnly: true, destructive: false, idempotent: true },
  stat_file: { title: "Inspect file", readOnly: true, destructive: false, idempotent: true },
  glob: { title: "Find files", readOnly: true, destructive: false, idempotent: true },
  grep: { title: "Search files", readOnly: true, destructive: false, idempotent: true },
});

/** Largest client-side result threshold Claude Code accepts in `anthropic/maxResultSizeChars`. */
export const RESULT_SIZE_CEILING = 500_000;

/**
 * Characters of the largest execution page: 64 KiB of output, up to 256
 * events with their text framing, and the record's other fields.
 */
const EXECUTION_PAGE_CHARS = 65_536 + 256 * 128 + 16_384;

/**
 * Per-tool `anthropic/maxResultSizeChars`, published in each tool's `_meta`.
 * Claude Code moves a result larger than this many characters out of the
 * conversation into a file, so each value covers the largest page the tool can
 * be asked for, up to the client's ceiling. Tools whose results are always
 * small keep the client default.
 */
export const MAX_RESULT_SIZE_CHARS: Readonly<Partial<Record<ToolName, number>>> = Object.freeze({
  exec_command: EXECUTION_PAGE_CHARS,
  read_process: EXECUTION_PAGE_CHARS,
  write_stdin: EXECUTION_PAGE_CHARS,
  terminate_process: EXECUTION_PAGE_CHARS,
  // A base64 read of a 1 MiB file is about 1.4 million characters.
  read_file: RESULT_SIZE_CEILING,
  // An edit result or its no-match error quotes at most a few kilobytes.
  edit_file: 50_000,
  // Up to 1,000 entries whose paths may each be 4 KiB long.
  list_files: RESULT_SIZE_CEILING,
  glob: RESULT_SIZE_CEILING,
  // Up to 1,000 match lines of 240 characters with their paths.
  grep: RESULT_SIZE_CEILING,
});

/** The services tool calls need; obtained per call, so the server can answer before Archil is checked. */
export interface ToolBackend {
  manager: ExecutionManager;
  files: FileTools;
}

export interface ServerDependencies {
  /**
   * Resolves with the execution manager and file tools once the Archil checks
   * pass; rejects with a `DomainError` that becomes the tool's error result.
   */
  backend: () => Promise<ToolBackend>;
  defaults: StartupDefaults;
  /** The `instructions` setting, sent after the built-in instructions; undefined when unset. */
  instructions?: string;
  outgoingMessageBytes: number;
  /** Largest rendered plain-text result accepted; defaults to {@link DEFAULT_LIMITS.resultBytes}. */
  resultBytes?: number;
  logger: Logger;
  /** The bundled skill catalog, loaded once at startup and served by every instance. */
  skills: SkillsExtension;
}

/** The protocol era an instance serves: `legacy` for 2025-era `initialize` sessions, `modern` for 2026-07-28. */
export type ServerEra = "legacy" | "modern";

/**
 * What a handler records about its call beyond its answer: the execution a
 * task handle follows, which the handle itself does not carry.
 */
interface CallNote {
  taskExecutionId?: string;
}

/** A tool's handler: a structured result to render, or a task handle returned to the client as is. */
type Handler = (
  input: unknown,
  ctx: ServerContext,
  note: CallNote,
) => Promise<Record<string, unknown> | TaskToolResult>;

/**
 * Builds the MCP server for one protocol era and registers every tool. Each
 * call validates its arguments, then awaits the backend (execution manager
 * and file tools); a failed Archil check becomes that call's error result.
 * Both eras serve the bundled skill; only a modern instance carries the Tasks
 * extension, so a 2025-era session never sees a task.
 *
 * @param deps - Backend accessor, startup defaults, size bounds, logger and the bundled skill catalog
 * @param era - The protocol era the instance will serve
 * @returns A configured server, not yet connected to a transport
 */
export function createServer(deps: ServerDependencies, era: ServerEra): McpServer {
  const schemas = buildInputSchemas(deps.defaults);
  const labelSchema = schemas.exec_command.shape.label;
  const guideFor = createArgumentGuide(schemas);
  const limits: ToolResultLimits = {
    resultBytes: deps.resultBytes ?? DEFAULT_LIMITS.resultBytes,
    outgoingMessageBytes: deps.outgoingMessageBytes,
  };
  // Arguments are validated before the backend is awaited, so a bad call fails without waiting on Archil.
  const manager = async (): Promise<ExecutionManager> => (await deps.backend()).manager;
  const files = async (): Promise<FileTools> => (await deps.backend()).files;
  const tasks =
    era === "modern"
      ? new TasksExtension(new ExecutionTaskStore({ manager, readSchema: schemas.read_process, limits }))
      : null;
  const extensions: ServerExtension[] = tasks === null ? [deps.skills] : [tasks, deps.skills];
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: composeInstructions(deps.instructions),
      extensions,
    },
  );

  const handlers: Record<ToolName, Handler> = {
    exec_command: async (input, ctx, note) => {
      const parsed = schemas.exec_command.parse(input);
      const executions = await manager();
      // Only a request that declares the Tasks extension may be answered with a task.
      if (tasks === null || !declaresTasksExtension(ctx)) return executions.execCommand(parsed, ctx.mcpReq.signal);
      const outcome = await executions.execCommandOrTask(parsed, ctx.mcpReq.signal);
      if (outcome.kind === "result") return outcome.result;
      note.taskExecutionId = outcome.executionId;
      return tasks.create(ctx, { context: { executionId: outcome.executionId } });
    },
    read_process: async (input, ctx) => {
      const parsed = schemas.read_process.parse(input);
      return (await manager()).readProcess(parsed, ctx.mcpReq.signal);
    },
    write_stdin: async (input, ctx) => {
      const parsed = schemas.write_stdin.parse(input);
      return (await manager()).writeStdin(parsed, ctx.mcpReq.signal);
    },
    terminate_process: async (input, ctx) => {
      const parsed = schemas.terminate_process.parse(input);
      return (await manager()).terminateProcess(parsed, ctx.mcpReq.signal);
    },
    list_processes: async (input) => {
      const parsed = schemas.list_processes.parse(input);
      return (await manager()).listProcesses(parsed);
    },
    read_file: async (input) => {
      const parsed = schemas.read_file.parse(input);
      return (await files()).readFile(parsed);
    },
    write_file: async (input, ctx) => {
      const parsed = schemas.write_file.parse(input);
      return (await files()).writeFile(parsed, ctx.mcpReq.signal);
    },
    edit_file: async (input, ctx) => {
      const parsed = schemas.edit_file.parse(input);
      return (await files()).editFile(parsed, ctx.mcpReq.signal);
    },
    delete_files: async (input, ctx) => {
      const parsed = schemas.delete_files.parse(input);
      return (await files()).deleteFiles(parsed, ctx.mcpReq.signal);
    },
    list_files: async (input) => {
      const parsed = schemas.list_files.parse(input);
      return (await files()).listFiles(parsed);
    },
    stat_file: async (input) => {
      const parsed = schemas.stat_file.parse(input);
      return (await files()).statFile(parsed);
    },
    glob: async (input) => {
      const parsed = schemas.glob.parse(input);
      return (await files()).glob(parsed);
    },
    grep: async (input) => {
      const parsed = schemas.grep.parse(input);
      return (await files()).grep(parsed);
    },
  };

  for (const name of Object.keys(handlers) as ToolName[]) {
    const annotation = ANNOTATIONS[name];
    const handler = handlers[name];
    const maxResultSizeChars = MAX_RESULT_SIZE_CHARS[name];
    const guide = guideFor(name);
    server.registerTool(
      name,
      {
        title: annotation.title,
        description: TOOL_DESCRIPTIONS[name],
        inputSchema: publishOnly(schemas[name]),
        annotations: {
          title: annotation.title,
          readOnlyHint: annotation.readOnly,
          destructiveHint: annotation.destructive,
          idempotentHint: annotation.idempotent,
          openWorldHint: true,
        },
        ...(maxResultSizeChars === undefined ? {} : { _meta: { "anthropic/maxResultSizeChars": maxResultSizeChars } }),
      },
      async (input: unknown, ctx) => {
        const started = Date.now();
        let answer: Record<string, unknown> | TaskToolResult;
        let isError = false;
        const note: CallNote = {};
        const token = ctx.mcpReq._meta?.progressToken;
        const stopProgress =
          token === undefined
            ? () => {}
            : startProgress(
                (params) =>
                  ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, ...params } }),
                progressMessage(name, input),
                deps.logger,
              );
        try {
          const surrogate = unpairedSurrogatePath(input, []);
          if (surrogate !== null)
            throw new DomainError("INVALID_ARGUMENT", `${surrogate} contains an unpaired Unicode surrogate.`);
          answer = await handler(input, ctx, note);
        } catch (error) {
          isError = true;
          answer = toErrorResult(error, guide);
        } finally {
          // A task answer ends progress too: the client follows the task from here.
          stopProgress();
        }
        const requestedLabel = name === "exec_command" ? labelSchema.safeParse(labelOf(input)).data : undefined;
        if (isTaskResult(answer)) {
          deps.logger.event("tool.call", {
            tool: name,
            elapsedMs: Date.now() - started,
            ...callOutcome(name, { kind: "task", executionId: note.taskExecutionId }, requestedLabel),
          });
          return answer;
        }
        const rendered = toCallToolResult(answer, isError, limits);
        deps.logger.event("tool.call", {
          tool: name,
          elapsedMs: Date.now() - started,
          ...callOutcome(name, { kind: "result", result: answer, code: rendered.code }, requestedLabel),
          ...(rendered.code === null ? callMetrics(name, answer) : {}),
        });
        return rendered.result;
      },
    );
  }
  return server;
}

/** Tools whose calls concern one execution, so their `tool.call` record names it. */
const EXECUTION_TOOLS: ReadonlySet<ToolName> = new Set([
  "exec_command",
  "read_process",
  "write_stdin",
  "terminate_process",
]);

/** How a call was answered, as {@link callOutcome} reads it. */
export type CallAnswer =
  | {
      kind: "result";
      /** The structured result or error result the handler produced. */
      result: Record<string, unknown>;
      /** The error code the rendered result carries, or null for a success. */
      code: string | null;
    }
  | {
      kind: "task";
      /** The execution the task handle follows. */
      executionId: string | undefined;
    };

/**
 * The `tool.call` fields that say how a call ended and which execution it
 * concerned. `outcome` is `error` when the rendered result carries a code,
 * and also when `exec_command` answers with an execution that failed to
 * start, whose `startError.code` becomes the code: the call returned a
 * result, but the command never ran. Reading an already-failed execution
 * later succeeds as a call and stays `ok`. For the four execution tools,
 * `executionId` and `label` come from the answer (an error result carries
 * its context at the top level), the label otherwise from the validated
 * `exec_command` input; a task names the execution it follows. Only these
 * fields are read, so the command text and other input never reach the log.
 *
 * @param name - Tool that was called
 * @param answer - The handler's result and its rendered code, or the task it answered with
 * @param requestedLabel - The `exec_command` label, once validated; undefined for other tools or none
 * @returns `outcome` and `code`, plus `executionId` and `label` when known
 */
export function callOutcome(
  name: ToolName,
  answer: CallAnswer,
  requestedLabel: string | undefined,
): Record<string, unknown> {
  if (answer.kind === "task")
    return {
      outcome: "task",
      code: null,
      ...(answer.executionId === undefined ? {} : { executionId: answer.executionId }),
      ...(requestedLabel === undefined ? {} : { label: requestedLabel }),
    };
  const { result } = answer;
  const failedStart = name === "exec_command" && result.status === "failedToStart";
  const fields: Record<string, unknown> = {
    outcome: answer.code !== null || failedStart ? "error" : "ok",
    code: answer.code ?? (failedStart ? (stringField(result.startError, "code") ?? null) : null),
  };
  if (!EXECUTION_TOOLS.has(name)) return fields;
  const executionId = stringField(result, "executionId");
  const label = stringField(result, "label") ?? requestedLabel;
  return {
    ...fields,
    ...(executionId === undefined ? {} : { executionId }),
    ...(label === undefined ? {} : { label }),
  };
}

/**
 * A string field of a value that may not be an object.
 *
 * @param value - Object to read, or anything else
 * @param key - Field name
 * @returns The field when it is a string, else undefined
 */
function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
}

/**
 * The raw `label` argument of a call, before validation.
 *
 * @param input - The call's arguments
 * @returns The `label` field, or undefined
 */
function labelOf(input: unknown): unknown {
  return typeof input === "object" && input !== null ? (input as Record<string, unknown>).label : undefined;
}

/**
 * Per-tool fields a `tool.call` log record adds for a successful result:
 * what a grep page scanned and why it stopped, what a deletion removed, and
 * the byte range a tail read returned. Every field is already in the result the caller sees.
 *
 * @param name - Tool that was called
 * @param answer - The structured result the call produced
 * @returns Fields to add to the record; empty for other tools and other reads
 */
export function callMetrics(name: ToolName, answer: Record<string, unknown>): Record<string, unknown> {
  if (name === "grep" && answer.resultKind === "matches")
    return {
      filesScanned: answer.filesScanned,
      bytesRead: answer.bytesRead,
      matches: Array.isArray(answer.matches) ? answer.matches.length : 0,
      stoppedBy: answer.stoppedBy,
    };
  if (name === "delete_files")
    return {
      files: answer.files,
      directories: answer.directories,
      complete: answer.complete,
      dryRun: answer.dryRun,
      stoppedBy: answer.stoppedBy,
    };
  if (name === "read_file" && answer.from === "end")
    return { from: "end", startByte: answer.startByte, endByte: answer.endByte };
  return {};
}

/**
 * Whether a handler answered with a task handle rather than a result to render.
 *
 * @param answer - What the handler resolved with
 * @returns True for the Tasks extension's `resultType: "task"` handle
 */
function isTaskResult(answer: Record<string, unknown> | TaskToolResult): answer is TaskToolResult {
  return answer.resultType === "task";
}

/** A call that finishes sooner than this sends no progress at all. */
export const PROGRESS_DELAY_MS = 500;
/** Interval between progress notifications once a call has outlasted the delay. */
export const PROGRESS_INTERVAL_MS = 2000;
const PROGRESS_SUBJECT_CHARS = 80;

/** The fields of one progress notification other than its token. */
export interface ProgressUpdate {
  progress: number;
  message: string;
}

/**
 * Sends progress for a call that is still running: the first update after
 * {@link PROGRESS_DELAY_MS}, then one every {@link PROGRESS_INTERVAL_MS}.
 * Claude Code shows the latest message under its "Calling <server>" line;
 * the count only ever increases, as the protocol requires.
 *
 * @param send - Sends one update tied to the request's progress token
 * @param message - Text that says what the call is doing
 * @param logger - Records an update that could not be sent; the call itself is unaffected
 * @returns A function that stops further updates
 */
export function startProgress(
  send: (update: ProgressUpdate) => Promise<void>,
  message: string,
  logger: Logger,
): () => void {
  let count = 0;
  let interval: NodeJS.Timeout | undefined;
  const tick = (): void => {
    count++;
    send({ progress: count, message }).catch((error: unknown) =>
      logger.event("progress.failed", { reason: errorMessage(error) }),
    );
  };
  const delay = setTimeout(() => {
    tick();
    interval = setInterval(tick, PROGRESS_INTERVAL_MS);
    interval.unref();
  }, PROGRESS_DELAY_MS);
  delay.unref();
  return () => {
    clearTimeout(delay);
    if (interval !== undefined) clearInterval(interval);
  };
}

/**
 * The progress text for a call, built from its raw arguments: the command or
 * its label for exec_command, the execution or path for the others.
 *
 * @param name - Tool being called
 * @param input - Raw, not yet validated, call arguments
 * @returns One line of at most about 80 characters
 */
export function progressMessage(name: ToolName, input: unknown): string {
  const args = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const text = (key: string): string | null => {
    const value = args[key];
    return typeof value === "string" && value.length > 0 ? shorten(value) : null;
  };
  switch (name) {
    case "exec_command": {
      const label = text("label");
      if (label !== null) return label;
      const command = text("command");
      return command === null ? "Running a command" : `$ ${command}`;
    }
    case "read_process":
      return `Waiting for ${text("executionId") ?? "an execution"}`;
    case "write_stdin":
      return `Sending input to ${text("executionId") ?? "an execution"}`;
    case "terminate_process":
      return `Stopping ${text("executionId") ?? "an execution"}`;
    case "list_processes":
      return "Listing executions";
    case "read_file":
      return `Reading ${text("path") ?? "a file"}`;
    case "write_file":
      return `Writing ${text("path") ?? "a file"}`;
    case "edit_file":
      return `Editing ${text("path") ?? "a file"}`;
    case "delete_files": {
      const first = Array.isArray(args.paths) ? (args.paths as unknown[])[0] : undefined;
      return `${args.dryRun === true ? "Counting" : "Deleting"} ${typeof first === "string" && first.length > 0 ? shorten(first) : "files"}`;
    }
    case "list_files":
      return `Listing ${text("path") ?? "files"}`;
    case "stat_file":
      return `Inspecting ${text("path") ?? "a path"}`;
    case "glob":
      return `Matching ${text("pattern") ?? "a pattern"}`;
    case "grep":
      return `Searching ${text("pattern") ?? "files"}`;
  }
}

/**
 * The first line of `value` with runs of whitespace collapsed, cut to a short width.
 *
 * @param value - Argument text, possibly several lines long
 * @returns The shortened line, ending in "…" when anything was dropped
 */
function shorten(value: string): string {
  const lines = value.split("\n");
  const first = (lines.find((line) => line.trim().length > 0) ?? "").replace(/\s+/gu, " ").trim();
  const cut = first.length > PROGRESS_SUBJECT_CHARS ? first.slice(0, PROGRESS_SUBJECT_CHARS - 1) : first;
  return cut.length < first.length || lines.filter((line) => line.trim().length > 0).length > 1 ? `${cut}…` : cut;
}

/**
 * The argument path of the first string holding an unpaired UTF-16 surrogate, or null.
 *
 * @param value - Argument value to scan recursively through arrays and objects, including property names
 * @param path - Property path of `value` within the arguments, empty at the root
 * @returns Dotted path of the offending value, or null when every string is well formed
 */
function unpairedSurrogatePath(value: unknown, path: readonly string[]): string | null {
  const here = () => (path.length === 0 ? "the arguments" : path.join("."));
  if (typeof value === "string") return hasUnpairedSurrogate(value) ? here() : null;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = unpairedSurrogatePath(item, [...path, String(index)]);
      if (found !== null) return found;
    }
    return null;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (hasUnpairedSurrogate(key)) return `${[...path, "<name>"].join(".")} (a property name)`;
      const found = unpairedSurrogatePath(item, [...path, key]);
      if (found !== null) return found;
    }
  }
  return null;
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index++;
      else return true;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

/**
 * Advertise a schema's JSON Schema in tools/list while passing arguments
 * through unvalidated. The handler parses them itself, so a validation
 * failure becomes an INVALID_ARGUMENT result under the error contract rather
 * than the SDK's unstructured protocol text.
 *
 * @param schema - Zod schema whose JSON Schema is published to clients
 * @returns A standard schema that advertises that JSON Schema and accepts any value
 */
function publishOnly(schema: z.ZodType): StandardSchemaWithJSON {
  const standard = schema["~standard"];
  return {
    "~standard": {
      version: 1,
      vendor: "archil-mcp",
      validate: (value: unknown) => ({ value }),
      jsonSchema: standard.jsonSchema,
    },
  };
}

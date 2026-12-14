/**
 * Registers the eleven tools on an MCP server, attaching annotations, structured
 * and text results, and the bound on outgoing result size. Domain failures are
 * returned as error results rather than thrown to the protocol layer.
 *
 * @summary MCP registration for the eleven-tool Archil surface
 */

import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { z } from "zod";
import {
  buildInputSchemas,
  OUTPUT_SCHEMAS,
  type StartupDefaults,
  TOOL_DESCRIPTIONS,
  type ToolName,
} from "./contracts.js";
import { DomainError, errorMessage } from "./errors.js";
import type { ExecutionManager } from "./execution-manager.js";
import type { FileTools } from "./files.js";
import type { Logger } from "./logging.js";
import { SERVER_VERSION } from "./version.js";

export const SERVER_NAME = "archil-mcp";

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
  list_files: { title: "List files", readOnly: true, destructive: false, idempotent: true },
  stat_file: { title: "Inspect file", readOnly: true, destructive: false, idempotent: true },
  glob: { title: "Find files", readOnly: true, destructive: false, idempotent: true },
});

/** Largest client-side result threshold Claude Code accepts in `anthropic/maxResultSizeChars`. */
export const RESULT_SIZE_CEILING = 500_000;

/**
 * Characters of the largest execution page: 64 KiB of output in which every
 * byte may need a six-character JSON escape, up to 256 events with their
 * framing, and the record's other fields.
 */
const EXECUTION_PAGE_CHARS = 6 * 65_536 + 256 * 128 + 16_384;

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
});

/**
 * Server instructions sent at initialization. Clients that search their tools
 * match against these words, so the ones a search would use come first.
 * Kept under the 4,096 characters Claude Code accepts.
 */
export const SERVER_INSTRUCTIONS = [
  "Shell and files on a remote Archil disk: run commands (Bash) in a cloud sandbox, and read, write, edit, list and search files at /mnt/archil.",
  "Run a command with exec_command. Each command starts in a fresh environment, so only files under /mnt/archil persist between commands; follow a command that is still running with read_process.",
  "The file tools (read_file, edit_file, write_file, list_files, glob, stat_file) start no compute. Their relative paths resolve from /mnt/archil, never from a command's cwd.",
  "read_file returns a page of lines: continue from nextOffset when truncated is true. Change part of a file with edit_file rather than rewriting it with write_file.",
  "Recursive list_files and glob skip .git and node_modules unless exclude says otherwise, and report skipped directories in excluded.",
  "Reuse operationId, writeId and cursors exactly when recovering a lost response.",
].join(" ");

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
  outgoingMessageBytes: number;
  logger: Logger;
}

type Handler = (input: unknown, signal: AbortSignal) => Promise<Record<string, unknown>>;

/**
 * Builds the MCP server and registers every tool. Each call validates its
 * arguments, then awaits the backend (execution manager and file tools); a
 * failed Archil check becomes that call's error result.
 *
 * @param deps - Backend accessor, startup defaults, outgoing size bound and logger used by the tool handlers
 * @returns A configured server, not yet connected to a transport
 */
export function createServer(deps: ServerDependencies): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );
  const schemas = buildInputSchemas(deps.defaults);
  // Arguments are validated before the backend is awaited, so a bad call fails without waiting on Archil.
  const manager = async (): Promise<ExecutionManager> => (await deps.backend()).manager;
  const files = async (): Promise<FileTools> => (await deps.backend()).files;

  const handlers: Record<ToolName, Handler> = {
    exec_command: async (input, signal) => {
      const parsed = schemas.exec_command.parse(input);
      return (await manager()).execCommand(parsed, signal);
    },
    read_process: async (input, signal) => {
      const parsed = schemas.read_process.parse(input);
      return (await manager()).readProcess(parsed, signal);
    },
    write_stdin: async (input, signal) => {
      const parsed = schemas.write_stdin.parse(input);
      return (await manager()).writeStdin(parsed, signal);
    },
    terminate_process: async (input, signal) => {
      const parsed = schemas.terminate_process.parse(input);
      return (await manager()).terminateProcess(parsed, signal);
    },
    list_processes: async (input) => {
      const parsed = schemas.list_processes.parse(input);
      return (await manager()).listProcesses(parsed);
    },
    read_file: async (input) => {
      const parsed = schemas.read_file.parse(input);
      return (await files()).readFile(parsed);
    },
    write_file: async (input) => {
      const parsed = schemas.write_file.parse(input);
      return (await files()).writeFile(parsed);
    },
    edit_file: async (input) => {
      const parsed = schemas.edit_file.parse(input);
      return (await files()).editFile(parsed);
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
  };

  for (const name of Object.keys(handlers) as ToolName[]) {
    const annotation = ANNOTATIONS[name];
    const handler = handlers[name];
    const maxResultSizeChars = MAX_RESULT_SIZE_CHARS[name];
    server.registerTool(
      name,
      {
        title: annotation.title,
        description: TOOL_DESCRIPTIONS[name],
        inputSchema: publishOnly(schemas[name]),
        outputSchema: OUTPUT_SCHEMAS[name] as StandardSchemaWithJSON,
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
        let result: Record<string, unknown>;
        let isError = false;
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
          result = await handler(input, ctx.mcpReq.signal);
        } catch (error) {
          isError = true;
          result = toErrorResult(error);
        } finally {
          stopProgress();
        }
        let text = JSON.stringify(result);
        // Structured and text forms carry the same JSON; bound the whole serialized response.
        // A UTF-16 unit is at most three UTF-8 bytes, and the text form at most doubles in escaping:
        // a small result is far under the bound without being serialized again to measure it.
        if (
          text.length * 9 + ENVELOPE_BYTES > deps.outgoingMessageBytes &&
          serializedBytes(text, result) > deps.outgoingMessageBytes
        ) {
          isError = true;
          result = new DomainError(
            "RESOURCE_UNAVAILABLE",
            "The response would exceed the 16 MiB stdio message limit.",
            { recovery: "Request less output, or read the content in smaller pieces with a shell command." },
          ).result();
          text = JSON.stringify(result);
        }
        deps.logger.event("tool.call", {
          tool: name,
          outcome: isError ? "error" : "ok",
          code: isError ? String((result.error as { code?: unknown } | undefined)?.code ?? "") : null,
          elapsedMs: Date.now() - started,
        });
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: result,
          ...(isError ? { isError: true } : {}),
        };
      },
    );
  }
  return server;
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
    case "list_files":
      return `Listing ${text("path") ?? "files"}`;
    case "stat_file":
      return `Inspecting ${text("path") ?? "a path"}`;
    case "glob":
      return `Matching ${text("pattern") ?? "a pattern"}`;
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

/** Room for the JSON-RPC envelope around a tool result: jsonrpc, id and result keys. */
const ENVELOPE_BYTES = 1024;

/**
 * Bytes of the JSON-RPC response that will carry this result, including both of its forms.
 *
 * @param text - Text content form of the result
 * @param result - Structured content form of the result
 * @returns UTF-8 size of both forms plus a fixed allowance for the JSON-RPC envelope
 */
function serializedBytes(text: string, result: Record<string, unknown>): number {
  const body = JSON.stringify({ content: [{ type: "text", text }], structuredContent: result });
  return Buffer.byteLength(body, "utf8") + ENVELOPE_BYTES;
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

function toErrorResult(error: unknown): Record<string, unknown> {
  if (error instanceof DomainError) return error.result();
  if (isZodError(error)) return new DomainError("INVALID_ARGUMENT", formatIssues(error.issues)).result();
  return new DomainError("OUTCOME_UNKNOWN", `The request failed unexpectedly: ${errorMessage(error)}`).result();
}

interface ZodLikeError {
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>;
}

function isZodError(error: unknown): error is ZodLikeError {
  return (
    typeof error === "object" &&
    error !== null &&
    "issues" in error &&
    Array.isArray((error as { issues: unknown }).issues)
  );
}

function formatIssues(issues: ZodLikeError["issues"]): string {
  return issues
    .slice(0, 5)
    .map((issue) => (issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

/**
 * Public tool contracts. `yarn run docs` renders them into README.md and docs/tools.json.
 *
 * These definitions are the source of truth for what clients see in
 * tools/list. The resource and timeout defaults come from the resolved startup
 * options.
 * Runtime checks beyond JSON Schema (UTF-8 byte lengths, environment size,
 * cross-field rules) run in the handlers.
 *
 * @summary Tool names, descriptions and input and output schemas published to MCP clients
 */

import { z } from "zod";

export const TOOL_NAMES = [
  "exec_command",
  "read_process",
  "write_stdin",
  "terminate_process",
  "list_processes",
  "read_file",
  "write_file",
  "list_files",
  "stat_file",
  "glob",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_DESCRIPTIONS: Readonly<Record<ToolName, string>> = Object.freeze({
  exec_command:
    "Run a shell command in the shared workspace. Return its result or an execution handle for subsequent observation and input.",
  read_process: "Observe an execution and retrieve retained output without consuming it.",
  write_stdin: "Send text to an active execution or finish its standard input.",
  terminate_process: "Request that an execution stop and report whether termination has been confirmed.",
  list_processes: "List active executions and inspect retained execution results.",
  read_file: "Read the complete contents of a file in the shared workspace.",
  write_file: "Create or replace a file in the shared workspace.",
  list_files: "List files and directories in the shared workspace.",
  stat_file: "Inspect metadata for a file or directory in the shared workspace.",
  glob: "Find paths matching a glob pattern in the shared workspace.",
});

export interface StartupDefaults {
  vcpuCount: number;
  memSizeMib: number;
  timeoutSeconds: number;
}

const identity = (description: string) => z.string().min(1).max(128).describe(description);
const executionId = (description: string) => z.string().min(1).max(128).describe(description);
const outputBytes = z
  .number()
  .int()
  .min(4)
  .max(65_536)
  .default(32_768)
  .describe(
    "Maximum UTF-8 output bytes returned in this response. Retained output remains available through a cursor.",
  );
const waitSeconds = z
  .number()
  .int()
  .min(0)
  .max(60)
  .default(10)
  .describe(
    "Maximum seconds to wait for a relevant state change. Zero returns immediately. Clamped to the startup maximum; does not extend the execution deadline.",
  );
const continuationToken = z
  .string()
  .min(1)
  .max(4096)
  .describe(
    "Opaque continuation token from the preceding matching request. Repeat all other query arguments unchanged; tokens expire with this server instance.",
  );
const encoding = z
  .enum(["utf8", "base64"])
  .default("utf8")
  .describe("Represent the complete file as strict UTF-8 text or standard padded base64.");

/**
 * Build the input schema of every tool. Defaults for resource and timeout
 * arguments come from the resolved startup options so tools/list advertises
 * the values that will actually apply.
 *
 * @param defaults - Startup resource and timeout defaults embedded in the schemas
 * @returns Zod object schema per tool name
 */
export function buildInputSchemas(defaults: StartupDefaults) {
  return {
    exec_command: z
      .object({
        command: z
          .string()
          .min(1)
          .max(65_536)
          .describe(
            "Bash source to execute once. At most 65,536 UTF-8 bytes; a fresh shell is used for each new execution.",
          ),
        label: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            'Optional short description of what the command does, such as "Run the test suite". Shown in execution listings and in the client\'s progress display while the command runs.',
          ),
        cwd: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe(
            "Working directory for the command. Omission uses the startup workdir, initially /mnt/archil. Relative paths start at /mnt/archil; absolute paths use the command's filesystem.",
          ),
        env: z
          .record(z.string().regex(/^(?!ARCHIL_MCP_INTERNAL_)[A-Za-z_][A-Za-z0-9_]*$/u), z.string())
          .refine((value) => Object.keys(value).length <= 128, { message: "env allows at most 128 entries." })
          .meta({ maxProperties: 128 })
          .default({})
          .describe(
            "Explicit string environment overrides for this command. The MCP host's environment is not forwarded. Overrides also replace shared-tool defaults if their names match. At most 128 entries and 65,536 UTF-8 bytes in total; ARCHIL_MCP_INTERNAL_ names are reserved.",
          ),
        vcpuCount: z
          .number()
          .int()
          .min(1)
          .max(32)
          .default(defaults.vcpuCount)
          .describe(
            "Allocated vCPUs. Omission uses the startup default, initially 2. The account and region must support the requested size.",
          ),
        memSizeMib: z
          .number()
          .int()
          .min(256)
          .max(65_536)
          .default(defaults.memSizeMib)
          .describe(
            "Allocated memory in MiB. Omission uses the startup default, initially 4096. The account and region must support the requested size.",
          ),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(86_400)
          .default(defaults.timeoutSeconds)
          .describe(
            "Finite execution budget and host deadline from acceptance, including setup. Omission uses the startup default, initially 300. The provider receives the remaining runtime at submission; in-flight startup and network delays can extend actual remote completion. Polling never renews the budget.",
          ),
        stdin: z
          .boolean()
          .default(false)
          .describe(
            "Keep standard input available for later writes. False closes nonterminal input before the command runs.",
          ),
        terminal: z
          .boolean()
          .default(false)
          .describe(
            "Allocate a pseudo-terminal for terminal-aware programs. Implies open standard input and combines output into a terminal channel.",
          ),
        cancellable: z
          .boolean()
          .default(false)
          .describe(
            "Guarantee that explicit cancellation can be requested while the command is running. Actual termination is reported only after confirmation.",
          ),
        operationId: identity(
          "Optional caller-chosen retry identity. Reusing it with the same execution arguments returns the existing execution; conflicting arguments fail. A new identity is generated when omitted.",
        ).optional(),
        maxOutputBytes: outputBytes,
      })
      .strict(),
    read_process: z
      .object({
        executionId: executionId("Execution handle returned by exec_command in this server instance."),
        cursor: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe(
            "Output position returned by a previous execution response. Omission begins at the earliest retained output; any earlier output loss is reported explicitly.",
          ),
        waitSeconds,
        maxOutputBytes: outputBytes,
        knownStateVersion: z
          .number()
          .int()
          .min(0)
          .max(Number.MAX_SAFE_INTEGER)
          .optional()
          .describe(
            "Last observed state version. Return immediately when a newer state is already known, even when there is no new output.",
          ),
      })
      .strict(),
    write_stdin: z
      .object({
        executionId: executionId("Execution handle whose standard input is still open."),
        data: z
          .string()
          .max(65_536)
          .default("")
          .describe(
            "UTF-8 text to send, including any desired newline or terminal control characters. At most 65,536 encoded bytes.",
          ),
        closeStdin: z
          .boolean()
          .default(false)
          .describe(
            "After sending the text, close nonterminal standard input. Closing a terminal this way is unsupported and rejects the whole write before any bytes are sent.",
          ),
        writeId: identity(
          "Optional caller-chosen identity for this input mutation. Repeating it with identical text and close intent recovers its acknowledgment without another write.",
        ).optional(),
      })
      .strict()
      .refine((value) => value.data.length > 0 || value.closeStdin, {
        message: "Supply nonempty data or closeStdin: true.",
      })
      .meta({
        anyOf: [
          { required: ["data"], properties: { data: { minLength: 1, type: "string" } }, type: "object" },
          { required: ["closeStdin"], properties: { closeStdin: { const: true, type: "boolean" } }, type: "object" },
        ],
      }),
    terminate_process: z
      .object({
        executionId: executionId("Execution handle to terminate. A completed execution is an idempotent no-op."),
        waitSeconds,
      })
      .strict(),
    list_processes: z
      .object({
        includeCompleted: z
          .boolean()
          .default(false)
          .describe("Include recently completed executions in addition to active or unresolved executions."),
        operationId: identity(
          "Look up one retry identity, including its retained completed result regardless of includeCompleted. A missing result does not prove that the command never ran.",
        ).optional(),
        limit: z.number().int().min(1).max(100).default(100).describe("Maximum execution records to return."),
        continuationToken: continuationToken.optional(),
      })
      .strict()
      .refine((value) => value.operationId === undefined || value.continuationToken === undefined, {
        message: "operationId cannot be combined with continuationToken.",
      })
      .meta({
        not: {
          required: ["operationId", "continuationToken"],
          type: "object",
          properties: { operationId: {}, continuationToken: {} },
        },
      }),
    read_file: z
      .object({
        path: z
          .string()
          .min(1)
          .max(4096)
          .describe(
            "File path, relative to /mnt/archil or absolute within /mnt/archil. Paths outside the shared workspace are unsupported.",
          ),
        encoding,
      })
      .strict(),
    write_file: z
      .object({
        path: z
          .string()
          .min(1)
          .max(4096)
          .describe(
            "Destination file path, relative to /mnt/archil or absolute within /mnt/archil. Paths outside the shared workspace are unsupported.",
          ),
        content: z
          .string()
          .max(1_398_104)
          .describe(
            "Complete replacement contents in the selected encoding. At most 1,048,576 decoded bytes; empty content creates an empty file.",
          ),
        encoding,
        mode: z
          .number()
          .int()
          .min(0)
          .max(511)
          .default(420)
          .describe(
            "Unix permission bits as a decimal integer, such as 420 for 0644 or 493 for 0755. The replacement receives these permissions; existing permissions are not preserved.",
          ),
      })
      .strict(),
    list_files: z
      .object({
        path: z
          .string()
          .min(1)
          .max(4096)
          .default(".")
          .describe("Directory to list, relative to /mnt/archil or absolute within it."),
        recursive: z.boolean().default(false).describe("Include descendant entries. False returns immediate children."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(1000)
          .describe("Maximum returned entries, counting both object entries and directories."),
        continuationToken: continuationToken.optional(),
      })
      .strict(),
    stat_file: z
      .object({
        path: z
          .string()
          .min(1)
          .max(4096)
          .describe("File or directory path, relative to /mnt/archil or absolute within it."),
      })
      .strict(),
    glob: z
      .object({
        pattern: z
          .string()
          .min(1)
          .max(4096)
          .describe(
            "Relative glob pattern beneath directory. Supports *, **, ?, character classes, and brace alternatives. Absolute patterns are accepted only within /mnt/archil when directory is omitted or '.', and are anchored at that root.",
          ),
        directory: z
          .string()
          .min(1)
          .max(4096)
          .default(".")
          .describe(
            "Search root relative to /mnt/archil, or an absolute directory within it. Absolute patterns require the default search root.",
          ),
        limit: z.number().int().min(1).max(1000).default(1000).describe("Maximum matching object paths to return."),
        continuationToken: continuationToken.optional(),
      })
      .strict(),
  };
}

export type InputSchemas = ReturnType<typeof buildInputSchemas>;
export type ExecInput = z.output<InputSchemas["exec_command"]>;
export type ReadInput = z.output<InputSchemas["read_process"]>;
export type WriteInput = z.output<InputSchemas["write_stdin"]>;
export type TerminateInput = z.output<InputSchemas["terminate_process"]>;
export type ListInput = z.output<InputSchemas["list_processes"]>;

const errorResult = z
  .object({
    resultKind: z.literal("error"),
    error: z.object({ code: z.string(), message: z.string(), recovery: z.string() }),
  })
  .passthrough();

const executionResult = z
  .object({
    resultKind: z.literal("execution"),
    executionId: z.string(),
    serverInstanceId: z.string(),
    status: z.enum(["starting", "running", "exited", "failedToStart", "unknown"]),
    stateVersion: z.number().int(),
  })
  .passthrough();

export const OUTPUT_SCHEMAS: Readonly<Record<ToolName, z.ZodType>> = Object.freeze({
  exec_command: z.union([executionResult, errorResult]),
  read_process: z.union([executionResult, errorResult]),
  terminate_process: z.union([executionResult, errorResult]),
  write_stdin: z.union([
    z
      .object({
        resultKind: z.literal("input"),
        executionId: z.string(),
        writeId: z.string(),
        deliveryStatus: z.enum(["queued", "handedOff", "failed", "indeterminate"]),
      })
      .passthrough(),
    errorResult,
  ]),
  list_processes: z.union([
    z
      .object({ resultKind: z.literal("listing"), serverInstanceId: z.string(), executions: z.array(z.unknown()) })
      .passthrough(),
    errorResult,
  ]),
  read_file: z.union([z.object({ resultKind: z.literal("file"), path: z.string() }).passthrough(), errorResult]),
  write_file: z.union([z.object({ resultKind: z.literal("file"), path: z.string() }).passthrough(), errorResult]),
  stat_file: z.union([z.object({ resultKind: z.literal("file"), path: z.string() }).passthrough(), errorResult]),
  list_files: z.union([z.object({ resultKind: z.literal("files"), path: z.string() }).passthrough(), errorResult]),
  glob: z.union([z.object({ resultKind: z.literal("files"), directory: z.string() }).passthrough(), errorResult]),
});

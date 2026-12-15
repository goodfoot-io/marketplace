/**
 * Public tool contracts. `yarn run docs` renders them into README.md and docs/tools.json.
 *
 * These definitions are the source of truth for what clients see in
 * tools/list. The resource and timeout defaults come from the resolved startup
 * options.
 * Runtime checks beyond JSON Schema (UTF-8 byte lengths, environment size,
 * cross-field rules) run in the handlers.
 *
 * @summary Tool names, descriptions and input schemas published to MCP clients, plus internal result schemas
 */

import { z } from "zod";
import { DEFAULT_LIMITS } from "./config.js";

export const TOOL_NAMES = [
  "exec_command",
  "read_process",
  "write_stdin",
  "terminate_process",
  "list_processes",
  "read_file",
  "write_file",
  "edit_file",
  "list_files",
  "stat_file",
  "glob",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_DESCRIPTIONS: Readonly<Record<ToolName, string>> = Object.freeze({
  exec_command:
    'Run a Bash command in the shared workspace at /mnt/archil. Every command starts in a fresh environment: no working directory, variables or background processes carry over, and only files under /mnt/archil persist between commands. The call waits up to 10 seconds for the command to finish and returns its output and exit code. If status is still starting or running, call read_process with nextCursor until it has exited. With stdin or terminal set, the call waits only about a second for the program\'s first output, so that input can be sent. A page holds the first maxOutputBytes of output; when hasMoreOutput is true, failures and summaries are usually at the end, so read_process with from "end" before paging through the rest. The first command with a new image or after a long idle period can take tens of seconds to start; while status is starting after 30 seconds, startingForSeconds reports how long Archil has not confirmed the start. Commands run as root unless the server is set to run them as the owner of the files it writes; list_processes with includeServerInfo reports the account as defaults.user ("root" or "uid:gid"). On the disk, a symbolic link can report a size of 4096 in commands after the one that created it, so git status may list an unchanged symlink as modified while git diff is empty; readlink is unaffected.',
  read_process:
    'Wait for output or a state change from an execution and return a page of its output. A read with no cursor returns its page from the earliest retained output but waits for output that arrives after the call begins; a cursor read returns at once when unread output already follows the cursor and otherwise waits for output past it; from "end" waits for output past the current end. Once new output arrives, the call keeps collecting until the output has been quiet for about a second, the page is full, the wait ends or the execution finishes, so one call usually returns a whole burst. Reading does not consume output: pass the previous response\'s nextCursor to receive only what is new, or from "end" to read the last part of the output, where failures and summaries usually are. When more output is retained after the page, unreadBytes gives how many bytes are waiting; a read with no cursor that returns a full first page with a large unreadBytes has only shown the beginning, so follow it with nextCursor or read from "end". Once the command has ended, the call returns when cleanup and durability are final.',
  write_stdin:
    "Send text to an execution started with stdin or terminal, or close its standard input, then wait briefly and return the output that follows, so one call covers one exchange with an interactive program. Use read_process for output that comes later.",
  terminate_process:
    "Stop a running execution and report whether the stop is confirmed. The stop is immediate, with no grace signal, so the command cannot clean up. Returns a page of output as read_process does: from cursor when one is given, otherwise the last part of the output. With waitSeconds 0 the result can still show running; stopRequested shows the stop was accepted.",
  list_processes:
    "List active executions and inspect retained execution results. Each entry gives the execution's status, exit code, elapsed time and output size, with stop, start-failure, cleanup and durability details only when they are not the expected outcome; set verbose for full records. Set includeServerInfo to also get the server's defaults, image capabilities and limits.",
  read_file:
    "Read a text file from the shared workspace at /mnt/archil, a page of lines at a time: up to limit lines (default 2,000) and about 36,000 characters per call. When truncated is true, call again with offset set to nextOffset. totalLines is the file's line count; it is null only when the file is over 1 MiB and the read stopped before its end. lineNumbers prefixes each line with its number and a tab, which are not part of the file. With encoding base64 the whole file, at most 1 MiB, is returned instead, for binary data. Pass the returned etag to edit_file as expectedEtag; Archil does not refresh an ETag after an in-place write through the mount, so edit_file verifies expectedEtag against the content's MD5 and refuses a file whose content no longer matches it. A symbolic link, or a path that passes through one in a parent directory, is not followed: the read fails instead, and the error names the link; read the link's target path or use a shell command.",
  write_file:
    "Create or replace a file in the shared workspace. Missing parent directories are created. The file and any directories created for it are owned by the user and group the server is configured with, root by default; replacing a file resets its owner to that user. Writing to a path that is a symbolic link replaces the link with a regular file. If a running command has the file open for writing, its later writes through that open file never reach the new file: they are lost or fail with an I/O error. When the object service fails ambiguously (a 5xx, transport failure or exhausted budget), the server reads the file back: it reports success if the new content landed, resends once if the file proves the write did not apply, and otherwise returns OUTCOME_UNKNOWN or, when proven not applied, WRITE_NOT_APPLIED.",
  edit_file:
    "Replace exact text in a UTF-8 file of at most 1 MiB in the shared workspace, without rewriting the rest by hand. Each oldText must match the file exactly, byte for byte: the same whitespace, indentation and line endings (a file with CRLF line endings needs \\r\\n), without the line-number prefixes read_file adds. It must occur exactly once, unless replaceAll is set. Edits apply in order, each to the text the previous ones produced, and either all apply or nothing is written; a miss reports the nearest lines. Pass the etag from read_file as expectedEtag to refuse the edit if the file has changed since: the current ETag must match and the content's MD5 must equal it, so an ETag left stale by an in-place write through the mount is refused, and an ETag that is not an MD5 content hash (as on a file created through the mount) cannot be verified and is refused; omit expectedEtag to edit such a file. The check and the write are separate requests, so a write that lands between them is overwritten. A path that passes through a symbolic link in a parent directory is not followed and returns UNSUPPORTED_FILE_TYPE naming the link; use the link's target path or a shell command. When the write fails ambiguously, the server reads the file back and resends once only if the file still matches the content that was read; otherwise it returns OUTCOME_UNKNOWN or WRITE_NOT_APPLIED. The file is written whole, owned by the user and group the server is configured with (root by default), and the object API cannot report its current owner or permissions: without mode, a file that begins with #! is written as 0755 and any other as 0644.",
  list_files:
    "List the files and directories directly inside a workspace directory, or every file beneath it with recursive. A recursive listing leaves out .git and node_modules directories unless exclude says otherwise, and its excluded field lists the directories it left out. A symbolic link or special file is listed as an empty file.",
  stat_file:
    "Inspect metadata for a file or directory in the shared workspace. Symbolic links are not supported by the file tools, whether the path is the link itself or passes through one in a parent directory; the error names the link. Inspect it with exec_command.",
  glob: "Find files matching a glob pattern in the shared workspace. .git and node_modules directories are not searched unless exclude says otherwise or the pattern names them in its literal leading part; the excluded field lists the directories that were skipped. Directories are never returned; a symbolic link is matched as if it were an empty file.",
});

export interface StartupDefaults {
  vcpuCount: number;
  memSizeMib: number;
  timeoutSeconds: number;
}

/**
 * Longest wait one observation call may request; `--max-wait-seconds` can only
 * lower it. MCP clients commonly cancel a request after about 60 seconds.
 */
export const MAX_WAIT_SECONDS = 50;

const identity = (description: string) => z.string().min(1).max(128).describe(description);
const executionId = (description: string) => z.string().min(1).max(128).describe(description);
const outputBytes = z
  .number()
  .int()
  .min(4)
  .max(DEFAULT_LIMITS.outputMaxBytes)
  .default(DEFAULT_LIMITS.outputDefaultBytes)
  .describe(
    "Maximum output bytes returned in this response. The default keeps a page of ordinary text small enough for MCP clients to show inline; ask for more only when needed. Retained output remains available through a cursor.",
  );
const waitSeconds = (defaultSeconds: number, subject: string) =>
  z
    .number()
    .int()
    .min(0)
    .max(MAX_WAIT_SECONDS)
    .default(defaultSeconds)
    .describe(
      `Longest time in seconds to wait for ${subject}. Once output arrives, the call keeps collecting until it has been quiet for about a second, the page is full or this wait ends. Zero returns immediately. A server started with a lower maximum uses that instead. Waiting never extends the execution deadline.`,
    );
const outputCursor = z
  .string()
  .min(1)
  .max(4096)
  .optional()
  .describe(
    "Short opaque output cursor from this server for this execution, normally the previous response's nextCursor. Unread output already past it is returned at once; otherwise the call waits for output past it. Omitting cursor begins at the earliest retained output, repeating output already returned, and waits for output that arrives after the call begins; any earlier output loss is reported explicitly.",
  );
const readFrom = z
  .enum(["start", "end"])
  .optional()
  .describe(
    'Where to read when no cursor is given. "start", the default, begins at the earliest retained output and waits for output that arrives after the call begins. "end" returns the last maxOutputBytes of retained output, beginning at a line boundary when there is one, which is where errors and summaries usually are; it waits for output past the current end, skippedBytes reports the earlier output left out, and nextCursor points at the end. Cannot be combined with cursor.',
  );
const stopCursor = z
  .string()
  .min(1)
  .max(4096)
  .optional()
  .describe(
    "Short opaque output cursor from this server for this execution, normally the previous response's nextCursor, so the result holds only output not yet seen. Omission returns the last part of the output; see from.",
  );
const stopFrom = z
  .enum(["start", "end"])
  .optional()
  .describe(
    'Where to read when no cursor is given. "end", the default for a stop, returns the last maxOutputBytes of retained output, beginning at a line boundary when there is one; skippedBytes reports the earlier output left out. "start" begins at the earliest retained output, repeating output already returned. Cannot be combined with cursor.',
  );
const raw = z
  .boolean()
  .default(false)
  .describe(
    "For an execution with a terminal, return the output exactly as received. By default terminal output is cleaned: escape sequences are removed and each line shows only its final state after carriage-return redraws. Cursors and byte counts always refer to the raw output. Executions without a terminal are never altered.",
  );
const verbose = z
  .boolean()
  .default(false)
  .describe(
    "Return the full execution record: timestamps, resources, retention, all cursors, the state version, event offsets, and cleanup and durability detail. By default the result keeps only what is needed to act on it.",
  );

/**
 * Reject a read that names both a cursor and a `from` position.
 *
 * @param value - Parsed read arguments
 * @param value.cursor - Output position to read from, when given
 * @param value.from - Named starting point, when given
 * @returns True when at most one of the two is present
 */
const oneStart = (value: { cursor?: string | undefined; from?: "start" | "end" | undefined }): boolean =>
  value.cursor === undefined || value.from === undefined;
const oneStartMeta = {
  not: { required: ["cursor", "from"], type: "object", properties: { cursor: {}, from: {} } },
};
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
 * A file-tool path parameter.
 *
 * @param role - What the path names, starting the description
 * @returns The string schema with the shared path rules in its description
 */
const workspacePath = (role: string) =>
  z
    .string()
    .min(1)
    .max(4096)
    .describe(
      `${role}, relative to /mnt/archil or absolute within it. Relative paths resolve from /mnt/archil, never from a command's cwd; paths outside /mnt/archil are unsupported.`,
    );
const fileMode = (effect: string) =>
  z
    .number()
    .int()
    .min(0)
    .max(511)
    .default(420)
    .describe(`Unix permission bits as a decimal integer, such as 420 for 0644 or 493 for 0755. ${effect}`);
/** Directory names a recursive listing or glob leaves out by default. */
export const DEFAULT_EXCLUDE: readonly string[] = Object.freeze([".git", "node_modules"]);
const exclude = (scope: string) =>
  z
    .array(z.string().min(1).max(255))
    .max(64)
    .default([...DEFAULT_EXCLUDE])
    .describe(
      `Directory names whose subtrees are left out, at any depth below the searched directory. A name may use *, ? and character classes, such as *.egg-info. An empty list leaves nothing out. Excluded subtrees are skipped without being read; the result's excluded field lists those met. ${scope}`,
    );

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
            "Explicit string environment overrides for this command. The MCP host's environment is not forwarded. Overrides also replace the server's configured defaults and shared-tool defaults if their names match. At most 128 entries and 65,536 UTF-8 bytes in total, counting the configured defaults; ARCHIL_MCP_INTERNAL_ names are reserved.",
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
            "Seconds the command may take, counted from acceptance and including environment startup. Omission uses the startup default, initially 120. A budget over 1800 seconds runs in a dedicated environment that takes a few seconds to create and remove. The provider enforces the remaining time from the moment the command starts, so a slow start can let the command run past deadlineAt. Polling never renews the budget.",
          ),
        stdin: z
          .boolean()
          .default(false)
          .describe(
            "Keep standard input open so write_stdin can send text. The call then waits only about a second for the program's first output. False closes nonterminal input before the command runs.",
          ),
        terminal: z
          .boolean()
          .default(false)
          .describe(
            "Allocate a pseudo-terminal for terminal-aware programs. Implies open standard input, so the call waits only about a second for first output, and combines output into a terminal channel, which results show cleaned of escape sequences unless raw is set. A program ended by Ctrl-C usually reports exitCode -1, which means a signal ended it.",
          ),
        operationId: identity(
          "Optional caller-chosen retry identity. Reusing it with the same execution arguments returns the existing execution; conflicting arguments fail. A new identity is generated when omitted.",
        ).optional(),
        maxOutputBytes: outputBytes,
        raw,
        verbose,
      })
      .strict(),
    read_process: z
      .object({
        executionId: executionId("Execution handle returned by exec_command in this server instance."),
        cursor: outputCursor,
        from: readFrom,
        waitSeconds: waitSeconds(10, "output new to this call or a state change"),
        maxOutputBytes: outputBytes,
        knownStateVersion: z
          .number()
          .int()
          .min(0)
          .max(Number.MAX_SAFE_INTEGER)
          .optional()
          .describe(
            "Last observed stateVersion, from a verbose result. The wait ends early when the state changes past this version; a value older than the version at the call's start is treated as the starting version, so it does not end the wait before a new change.",
          ),
        raw,
        verbose,
      })
      .strict()
      .refine(oneStart, { message: "cursor cannot be combined with from." })
      .meta(oneStartMeta),
    write_stdin: z
      .object({
        executionId: executionId("Execution handle whose standard input is still open."),
        data: z
          .string()
          .max(87_384)
          .default("")
          .describe(
            "Text to send, including any newline the program expects. For terminal control characters such as Ctrl-C, prefer encoding base64: many clients strip or rewrite control characters in strings. At most 65,536 bytes after decoding.",
          ),
        encoding: z
          .enum(["utf8", "base64"])
          .default("utf8")
          .describe(
            "How data is encoded. Use base64 for terminal control characters and for bytes that are not valid UTF-8: Aw== is Ctrl-C and BA== is Ctrl-D. A control character that does arrive intact in a utf8 string, such as U+0003, is delivered as that byte.",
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
        cursor: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe(
            "Short opaque output cursor from this server for this execution, normally the previous response's nextCursor; the page starts there. Omission begins at the output position when this input was accepted, so the page holds the program's response.",
          ),
        waitSeconds: waitSeconds(1, "the program's response after the input is handed off"),
        maxOutputBytes: outputBytes,
        raw,
        verbose,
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
        cursor: stopCursor,
        from: stopFrom,
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_WAIT_SECONDS)
          .default(10)
          .describe(
            "Longest time in seconds to wait for the stop and any cleanup to be confirmed. Zero returns immediately after requesting the stop. A server started with a lower maximum uses that instead.",
          ),
        maxOutputBytes: outputBytes,
        raw,
        verbose,
      })
      .strict()
      .refine(oneStart, { message: "cursor cannot be combined with from." })
      .meta(oneStartMeta),
    list_processes: z
      .object({
        includeCompleted: z
          .boolean()
          .default(false)
          .describe(
            "Include recently completed executions in addition to active or unresolved executions. Executions are listed oldest first.",
          ),
        includeServerInfo: z
          .boolean()
          .default(false)
          .describe(
            "Also return the workspace root, the defaults applied to new commands (directory, tools directory, size, time budget, image, and the account commands run as), input and terminal support, and the server's limits.",
          ),
        operationId: identity(
          "Look up one retry identity, including its retained completed result regardless of includeCompleted. A missing result does not prove that the command never ran.",
        ).optional(),
        limit: z.number().int().min(1).max(100).default(100).describe("Maximum execution records to return."),
        continuationToken: continuationToken.optional(),
        verbose: z
          .boolean()
          .default(false)
          .describe(
            "Return each execution's full record: operationId, timestamps, directory, resources, deadline, retention, state version, and cleanup and durability detail. By default each entry keeps only what is needed to choose an execution and act on it.",
          ),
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
        path: workspacePath("File path"),
        encoding,
        offset: z
          .number()
          .int()
          .min(1)
          .max(100_000_000)
          .optional()
          .describe("First line to return, counting from 1. Default 1. Text reads only."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100_000)
          .optional()
          .describe(
            "Most lines to return. Default 2,000. A page also ends before it would exceed about 36,000 characters. Text reads only.",
          ),
        lineNumbers: z
          .boolean()
          .optional()
          .describe("Prefix each line with its number and a tab, as cat -n does. Default false. Text reads only."),
      })
      .strict()
      .refine(
        (value) =>
          value.encoding === "utf8" ||
          (value.offset === undefined && value.limit === undefined && value.lineNumbers === undefined),
        { message: "offset, limit and lineNumbers apply only to encoding utf8; a base64 read returns the whole file." },
      ),
    write_file: z
      .object({
        path: workspacePath("Destination file path"),
        content: z
          .string()
          .max(1_398_104)
          .describe(
            "Complete replacement contents in the selected encoding. At most 1,048,576 decoded bytes; empty content creates an empty file.",
          ),
        encoding,
        mode: fileMode("The replacement receives these permissions; existing permissions are not preserved."),
      })
      .strict(),
    edit_file: z
      .object({
        path: workspacePath("File to edit"),
        edits: z
          .array(
            z
              .object({
                oldText: z
                  .string()
                  .min(1)
                  .max(1_048_576)
                  .describe(
                    "Exact text to replace, matched byte for byte, including whitespace and line endings. It must occur exactly once unless replaceAll is true.",
                  ),
                newText: z.string().max(1_048_576).describe("Replacement text. Empty deletes oldText."),
                replaceAll: z
                  .boolean()
                  .default(false)
                  .describe("Replace every occurrence of oldText instead of requiring exactly one."),
              })
              .strict(),
          )
          .min(1)
          .max(100)
          .describe(
            "Replacements, applied in order, each to the text the previous ones produced. Either all apply or nothing is written.",
          ),
        expectedEtag: z
          .string()
          .min(1)
          .max(256)
          .optional()
          .describe(
            "ETag from read_file or stat_file. The edit is refused with FILE_CHANGED when the file's current ETag differs or its content's MD5 no longer matches it; a non-MD5 ETag is refused because the content cannot be verified.",
          ),
        mode: z
          .number()
          .int()
          .min(0)
          .max(511)
          .optional()
          .describe(
            "Unix permission bits for the edited file as a decimal integer, such as 420 for 0644 or 493 for 0755. The file's current permissions cannot be read through the object API, so omission writes 493 (0755) when the edited text begins with #!, as a script does, and 420 (0644) otherwise. Pass 493 to keep any other executable file executable.",
          ),
      })
      .strict(),
    list_files: z
      .object({
        path: workspacePath("Directory to list").default("."),
        recursive: z
          .boolean()
          .default(false)
          .describe(
            "List every file beneath the directory. A recursive listing holds files only; their paths imply the directories. False returns the immediate children, directories included.",
          ),
        limit: z.number().int().min(1).max(1000).default(200).describe("Maximum returned entries."),
        exclude: exclude("Applies only to a recursive listing."),
        continuationToken: continuationToken.optional(),
      })
      .strict(),
    stat_file: z
      .object({
        path: workspacePath("File or directory path"),
      })
      .strict(),
    glob: z
      .object({
        pattern: z
          .string()
          .min(1)
          .max(4096)
          .describe(
            "Glob pattern relative to directory, or an absolute pattern within /mnt/archil. Supports *, ** (whole path segments), ?, character classes and brace alternatives. Dotfiles match like any other name.",
          ),
        directory: z
          .string()
          .min(1)
          .max(4096)
          .default(".")
          .describe(
            "Directory to search, relative to /mnt/archil or absolute within it; relative paths resolve from /mnt/archil, never from a command's cwd. Leave it out when the pattern is absolute.",
          ),
        limit: z.number().int().min(1).max(1000).default(200).describe("Maximum matching file paths to return."),
        exclude: exclude(
          "Directories named in the pattern's literal leading part, such as node_modules in node_modules/**/*.js, are searched anyway.",
        ),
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

const count = z.number().int().min(0);

/** The limits `list_processes` reports with `includeServerInfo`, in their published order. */
export const SERVER_LIMIT_NAMES = [
  "maxConcurrentExecutions",
  "activeExecutions",
  "maxWaitSeconds",
  "initialObservationSeconds",
  "commandBytes",
  "envEntries",
  "envBytes",
  "outputDefaultBytes",
  "outputMaxBytes",
  "inputBytes",
  "fileBytes",
  "listingResults",
  "globScanEntries",
  "completedRecords",
  "retentionSeconds",
  "transcriptBytesPerExecution",
] as const;
const executionStatus = z.enum(["starting", "running", "exited", "failedToStart", "unknown"]);
const stopReason = z.enum(["user", "timeout", "shutdown", "interrupted"]);
const outputStream = z.enum(["stdout", "stderr", "terminal"]);
const cleanupState = z
  .object({
    status: z.enum(["notRequired", "notRequested", "inProgress", "confirmed", "unverified", "failed"]),
    detail: z.string(),
  })
  .strict();
const durabilityState = z
  .object({ status: z.enum(["pending", "confirmed", "notApplicable", "unverified", "failed"]), detail: z.string() })
  .strict();
const outputLoss = z
  .object({
    reason: z.enum(["transcriptLimit", "globalLimit", "spoolWriteFailed", "reclaimed"]),
    droppedBytes: count,
    exact: z.boolean(),
  })
  .strict();
const startError = z.object({ code: z.string(), message: z.string() }).strict();

const startingForSeconds = z
  .number()
  .min(0)
  .optional()
  .describe(
    "Present while status is starting and the start has taken 30 seconds or more: seconds since the execution was accepted. Archil has not confirmed that the command started, so a start this slow is likely a provider fault rather than a bad request.",
  );
/**
 * State fields of the default, compact execution page and listing entry, in
 * the order they are returned. Optional fields
 * appear only when they say something: a stop, a reached deadline, a start
 * failure, a slow start, an unknown outcome, open input, or cleanup and
 * durability that have not reached their expected outcome.
 */
const compactState = {
  status: executionStatus,
  exitCode: z
    .number()
    .int()
    .nullable()
    .describe(
      "The command's exit status, or null while it runs and after a stop. -1 means a signal ended the command, such as Ctrl-C sent to a terminal; the provider does not say which signal.",
    ),
  stopRequested: stopReason.optional(),
  stopReason: stopReason.optional(),
  timeoutReached: z.literal(true).optional(),
  startError: startError.optional(),
  exitReason: z.string().optional(),
  stdinOpen: z.boolean().optional(),
  elapsedSeconds: z.number().min(0),
  startingForSeconds,
  cleanup: cleanupState.optional(),
  durability: durabilityState.optional(),
  outputLoss: outputLoss.optional(),
  totalOutputBytes: count,
};
const unreadBytes = count
  .optional()
  .describe(
    "Retained bytes after this page that it did not return; pass nextCursor to read them. A read with no cursor always starts at the earliest retained output, so a large unreadBytes on a full first page means later output is already waiting.",
  );
const compactPage = {
  ...compactState,
  skippedBytes: count.optional(),
  unreadBytes,
  hasMoreOutput: z.boolean(),
  nextCursor: z.string(),
  output: z.array(z.object({ stream: outputStream, data: z.string() }).strict()),
};

/**
 * One entry of a default `list_processes` result: what identifies the
 * execution, then the same state fields as a compact page, without output.
 */
const compactSummary = z
  .object({
    executionId: z.string(),
    label: z.string().optional(),
    commandSummary: z.string(),
    ...compactState,
  })
  .strict();

/** Every field of an execution record without its output page, as `list_processes` reports it. */
const executionSummary = {
  resultKind: z.literal("execution"),
  executionId: z.string(),
  operationId: z.string(),
  serverInstanceId: z.string(),
  accepted: z.literal(true),
  status: executionStatus,
  label: z.string().nullable(),
  commandSummary: z.string(),
  cwd: z.string(),
  resources: z.object({ vcpuCount: z.number().int(), memSizeMib: z.number().int() }).strict(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  exitedAt: z.string().nullable(),
  deadlineAt: z.string(),
  elapsedSeconds: z.number().min(0),
  startingForSeconds,
  timeoutSeconds: z.number().int(),
  timeoutReached: z.boolean(),
  stopRequested: stopReason.nullable(),
  stopReason: stopReason.nullable(),
  exitCode: z
    .number()
    .int()
    .nullable()
    .describe(
      "The command's exit status, or null while it runs and after a stop. -1 means a signal ended the command, such as Ctrl-C sent to a terminal; the provider does not say which signal.",
    ),
  signal: z.null(),
  exitReason: z.string().nullable(),
  startError: startError.nullable(),
  stdinOpen: z.boolean(),
  terminal: z.boolean(),
  stateVersion: count,
  outputClosed: z.boolean(),
  totalOutputBytes: count,
  outputLoss: outputLoss.nullable(),
  invalidUtf8Observed: z.boolean(),
  cleanup: cleanupState,
  durability: durabilityState,
  completionConfirmed: z.boolean(),
  retention: z.object({ targetSeconds: count, expiresAt: z.string().nullable(), expired: z.boolean() }).strict(),
};

/** The output page fields a verbose execution result adds to the summary. */
const verbosePage = {
  readFromCursor: z.string(),
  nextCursor: z.string(),
  earliestCursor: z.string(),
  latestCursor: z.string(),
  outputBytes: count,
  skippedBytes: count.optional(),
  unreadBytes,
  hasMoreOutput: z.boolean(),
  effectiveWaitSeconds: count,
  observationComplete: z.boolean(),
  output: z.array(z.object({ sequence: count, offset: count, stream: outputStream, data: z.string() }).strict()),
};

const compactExecution = z
  .object({
    resultKind: z.literal("execution"),
    executionId: z.string(),
    replayed: z.literal(true).optional(),
    ...compactPage,
  })
  .strict();
const verboseExecution = z.object({ ...executionSummary, replayed: z.boolean().optional(), ...verbosePage }).strict();
const deliveryStatus = z.enum(["queued", "handedOff", "failed", "indeterminate"]);
const compactInput = z
  .object({
    resultKind: z.literal("input"),
    executionId: z.string(),
    writeId: z.string(),
    deliveryStatus,
    replayed: z.literal(true).optional(),
    detail: z.string().optional(),
    ...compactPage,
  })
  .strict();
const summaryState = z.object(executionSummary).omit({ resultKind: true, executionId: true }).shape;
const verboseInput = z
  .object({
    resultKind: z.literal("input"),
    executionId: z.string(),
    writeId: z.string(),
    replayed: z.boolean(),
    bytesAccepted: count,
    closeStdin: z.boolean(),
    deliveryStatus,
    detail: z.string(),
    ...summaryState,
    ...verbosePage,
  })
  .strict();
/**
 * A `list_processes` result whose execution entries have the given shape:
 * compact by default, full records with `verbose`.
 *
 * @param entry - Schema of one execution entry
 * @returns The strict listing schema
 */
function listingOf<Entry extends z.ZodType>(entry: Entry) {
  return z
    .object({
      resultKind: z.literal("listing"),
      serverInstanceId: z.string(),
      workspaceRoot: z.string().optional(),
      defaults: z
        .object({
          cwd: z.string(),
          toolsDir: z.string(),
          vcpuCount: z.number().int(),
          memSizeMib: z.number().int(),
          timeoutSeconds: z.number().int(),
          image: z.union([z.object({ baseImage: z.string() }).strict(), z.object({ imageId: z.string() }).strict()]),
          user: z.string(),
        })
        .strict()
        .optional(),
      capabilities: z
        .object({
          stdin: z.boolean(),
          terminal: z.object({ supported: z.boolean(), cols: z.number().int(), rows: z.number().int() }).strict(),
        })
        .strict()
        .optional(),
      limits: z
        .object(
          Object.fromEntries(SERVER_LIMIT_NAMES.map((name) => [name, count])) as Record<
            (typeof SERVER_LIMIT_NAMES)[number],
            typeof count
          >,
        )
        .strict()
        .optional(),
      executions: z.array(entry),
      operation: z
        .object({
          operationId: z.string(),
          status: z.enum(["found", "notFound", "expired"]),
          execution: entry.optional(),
        })
        .strict()
        .optional(),
      continuationToken: z.string().optional(),
    })
    .strict();
}

const fileStamp = { etag: z.string().nullable(), lastModified: z.string().nullable() };
const textPage = z
  .object({
    resultKind: z.literal("file"),
    path: z.string(),
    encoding: z.literal("utf8"),
    content: z.string(),
    /** Null only when the service declared no size and the read stopped before the end. */
    sizeBytes: count.nullable(),
    ...fileStamp,
    startLine: z.number().int().min(1),
    endLine: count,
    totalLines: count.nullable(),
    truncated: z.boolean(),
    nextOffset: z.number().int().min(1).optional(),
    cutLine: z.number().int().min(1).optional(),
  })
  .strict();
const wholeFile = z
  .object({
    resultKind: z.literal("file"),
    path: z.string(),
    encoding: z.literal("base64"),
    content: z.string(),
    sizeBytes: count,
    ...fileStamp,
  })
  .strict();
const writtenFile = {
  resultKind: z.literal("file"),
  path: z.string(),
  sizeBytes: count,
  mode: z.number().int().min(0).max(511),
  etag: z.string().nullable(),
};
const statResult = z.union([
  z
    .object({
      resultKind: z.literal("file"),
      path: z.string(),
      kind: z.literal("file"),
      sizeBytes: count,
      ...fileStamp,
      contentType: z.string().nullable(),
    })
    .strict(),
  z
    .object({
      resultKind: z.literal("file"),
      path: z.string(),
      kind: z.literal("directory"),
      sizeBytes: z.null(),
      etag: z.null(),
      lastModified: z.string().nullable(),
    })
    .strict(),
]);
/** Present only when exclusions left something out of this page. */
const excludedReport = z
  .object({ count: z.number().int().min(1), directories: z.array(z.string()) })
  .strict()
  .optional();
const fileListing = z
  .object({
    resultKind: z.literal("files"),
    path: z.string(),
    recursive: z.boolean(),
    entries: z.array(
      z
        .object({
          path: z.string(),
          kind: z.enum(["file", "directory"]),
          sizeBytes: count.nullable(),
          lastModified: z.string().nullable(),
        })
        .strict(),
    ),
    excluded: excludedReport,
    continuationToken: z.string().optional(),
  })
  .strict();
const globMatches = z
  .object({
    resultKind: z.literal("files"),
    directory: z.string(),
    pattern: z.string(),
    paths: z.array(z.string()),
    scannedEntries: count,
    scanLimitReached: z.boolean(),
    excluded: excludedReport,
    continuationToken: z.string().optional(),
  })
  .strict();

/**
 * Internal result schemas used by tests to validate tool results. They are not
 * published as `outputSchema` in `tools/list`; Codex does not consume published
 * output schemas and the manifest is much smaller without them.
 */
export const OUTPUT_SCHEMAS: Readonly<Record<ToolName, z.ZodType>> = Object.freeze({
  exec_command: z.union([compactExecution, verboseExecution, errorResult]),
  read_process: z.union([compactExecution, verboseExecution, errorResult]),
  terminate_process: z.union([compactExecution, verboseExecution, errorResult]),
  write_stdin: z.union([compactInput, verboseInput, errorResult]),
  list_processes: z.union([listingOf(compactSummary), listingOf(z.object(executionSummary).strict()), errorResult]),
  read_file: z.union([textPage, wholeFile, errorResult]),
  write_file: z.union([z.object(writtenFile).strict(), errorResult]),
  edit_file: z.union([
    z
      .object({
        ...writtenFile,
        replacements: z.number().int().min(1),
        changedLines: z.array(z.tuple([z.number().int().min(1), z.number().int().min(1)])),
      })
      .strict(),
    errorResult,
  ]),
  stat_file: z.union([statResult, errorResult]),
  list_files: z.union([fileListing, errorResult]),
  glob: z.union([globMatches, errorResult]),
});

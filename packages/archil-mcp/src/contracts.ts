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
import { CHECKOUT_QUEUE_MS, MAX_CHECKOUT_WAIT_SECONDS } from "./checkout.js";
import { DEFAULT_LIMITS } from "./config.js";
import { MIN_SUFFIX_LENGTH } from "./execution-handles.js";
import { PATH_OVERRIDE_RECOVERY, PATH_REFUSAL_REASON } from "./runtime.js";

export const TOOL_NAMES = [
  "exec_command",
  "read_process",
  "write_stdin",
  "terminate_process",
  "list_processes",
  "read_file",
  "write_file",
  "edit_file",
  "delete_files",
  "list_files",
  "stat_file",
  "glob",
  "grep",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** The write guard both write tools take, compared with the content's MD5 rather than the stored ETag. */
const EXPECTED_ETAG =
  "The Content MD5 that read_file, write_file or edit_file last reported for this file, not its ETag, which can be stale. If the content changed since or the file is gone, the call fails with FILE_CHANGED and nothing is written: read it again and retry with the Content MD5 it reports. Retrying with the same value after WRITE_NOT_APPLIED or OUTCOME_UNKNOWN is safe. There is no conditional write, so another client's write landing just before this one, or after a resend whose first attempt lands late, is overwritten.";

export const TOOL_DESCRIPTIONS: Readonly<Record<ToolName, string>> = Object.freeze({
  exec_command:
    'Run a Bash command in a fresh sandbox; only /mnt/archil persists. Returns output, or an execution ID while it runs (a client with MCP tasks gets a task). Continue a partial page with read_process and its cursor; from: "end" usually holds failures and summaries. Durability unverified means its writes may not have landed: check the files before relying on them. Runs in non-login Bash with pipefail on (set +o pipefail to turn it off); chain dependent steps with &&. At most maxConcurrentExecutions (list_processes includeServerInfo) hold a slot at once; a slot frees once the command has ended, its output is closed and its cleanup confirmed, or 60 s after the deadline of an execution whose outcome is unknown. Reading the result does not matter. CAPACITY_EXCEEDED names the holders.',
  read_process: "Wait for output or a state change from an execution and return a page; reading consumes nothing.",
  write_stdin: "Send input to an execution started with stdin or terminal and return the output that follows.",
  terminate_process: "Stop an execution immediately with no signal it can handle and return a page of its output.",
  list_processes:
    "List executions with status, exit code, output size, timing and checkout hold; includeServerInfo adds defaults, limits and the contract version; includeCheckouts adds every checkout hold on the disk and its holder.",
  read_file:
    'Read a UTF-8 text file a page of lines at a time (the result names the call that continues), from the start or, with from: "end", the end (a log tail that pages back), or binary as base64 chunks up to 1 MiB. Symlinks are not followed: a path through a symlinked directory fails with SYMLINK_NOT_FOLLOWED naming the link; use exec_command (readlink, or cat, which follows links).',
  write_file:
    "Create or replace a file up to 1 MiB, creating parent directories; a symlink is replaced, not followed. A running command that has the file open keeps writing to the old file. expectedEtag (the Content MD5 from read_file or a write result) refuses with FILE_CHANGED if the content changed since. Use edit_file for partial changes.",
  edit_file:
    "Replace exact text in a UTF-8 file up to 1 MiB; all edits apply or none. expectedEtag (the Content MD5 from read_file or a write result) refuses with FILE_CHANGED if the content changed since. Symlinks are not followed: use exec_command.",
  delete_files:
    "Delete files and, with recursive, whole directories without starting compute; prefer it to rm -rf. Permanent: dryRun counts first. Every path is checked before anything is deleted, and the result is confirmed by listing. Symlinks are deleted, never followed. A call that runs out of time reports Incomplete: make the same call again to continue. For trees of over about 50,000 files, run rm -rf in exec_command with checkoutPaths on the directory.",
  list_files:
    "List a directory's entries; recursive lists only files and skips .git and node_modules unless exclude says otherwise. Use it instead of ls or find. Symlinks and special files are marked as such and not followed; a symlinked directory as path fails with SYMLINK_NOT_FOLLOWED: inspect links with exec_command (readlink).",
  stat_file:
    "Return a file's or directory's metadata, including its ETag, without reading it; expectedEtag takes the Content MD5 that read_file reports, not this ETag. A symlink or special file is reported as kind special, not followed: use exec_command (readlink).",
  glob: "Find files matching a glob pattern, skipping .git and node_modules unless exclude says otherwise; use it instead of find. Returns files only, marking symlinks and special files without following them; a symlinked directory fails with SYMLINK_NOT_FOLLOWED: use exec_command.",
  grep: "Search file contents under a directory for a literal or regular-expression pattern without starting compute; returns path:line:text, searches large files in ranges, skips build output and binary files, and reports what it scanned, skipped or could not search in full.",
});

/**
 * A minimal valid call per tool, shown in the recovery of an `INVALID_ARGUMENT`
 * error as `<tool> <JSON body>`. Each body must pass its tool's input schema.
 */
export const TOOL_EXAMPLES: Readonly<Record<ToolName, Readonly<Record<string, unknown>>>> = Object.freeze({
  exec_command: { command: "ls" },
  read_process: { executionId: "<id>" },
  write_stdin: { executionId: "<id>", data: "y\n" },
  terminate_process: { executionId: "<id>" },
  list_processes: {},
  read_file: { path: "notes.txt" },
  write_file: { path: "notes.txt", content: "text" },
  edit_file: { path: "notes.txt", edits: [{ oldText: "old", newText: "new" }] },
  delete_files: { paths: ["build"], recursive: true },
  list_files: { path: "." },
  stat_file: { path: "notes.txt" },
  glob: { pattern: "**/*.ts" },
  grep: { pattern: "TODO" },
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
/** How every tool that takes an execution reference says which forms it accepts. */
const HANDLE_FORMS = `its full ID, its exact label, or a unique ID suffix of at least ${MIN_SUFFIX_LENGTH} characters; a reference that matches more than one execution fails with EXECUTION_AMBIGUOUS and lists the candidates`;
const executionId = (description: string) => z.string().min(1).max(128).describe(description);
const outputBytes = z
  .number()
  .int()
  .min(4)
  .max(DEFAULT_LIMITS.outputMaxBytes)
  .default(DEFAULT_LIMITS.outputDefaultBytes)
  .describe("Maximum output bytes in this page.");
/** The cap every observation wait states. */
const WAIT_CAP = `at most ${MAX_WAIT_SECONDS} (the server's --max-wait-seconds can lower it)`;
const waitSeconds = (defaultSeconds: number, description: string) =>
  z.number().int().min(0).max(MAX_WAIT_SECONDS).default(defaultSeconds).describe(description);
/**
 * Text without control characters or line breaks, which would split a
 * rendered line. Explicit ranges rather than `\p{Cc}`, so the published JSON
 * Schema pattern works in validators without the `u` flag.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the pattern exists to reject them
const ONE_LINE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/;
const outputCursor = z
  .string()
  .min(1)
  .max(4096)
  .optional()
  .describe(
    'Cursor to continue from, usually the one on the latest result\'s first line (in a verbose result, next on its Page: line). Without cursor or from, the read starts at the current end and returns only output that arrives during the call; with until: "exit" it returns the end of the output instead.',
  );
const readFrom = z
  .enum(["start", "end"])
  .optional()
  .describe(
    '"start" reads from the earliest retained output; "end" reads the last part of it. Omit both this and cursor to read only output new to the call, or, with until: "exit", the end of the output.',
  );
const stopCursor = z.string().min(1).max(4096).optional().describe("Output cursor from a previous result.");
const stopFrom = z
  .enum(["start", "end"])
  .optional()
  .describe(
    'Where the returned page starts without a cursor: "end" is the latest output, "start" the earliest retained; defaults to "end".',
  );
const raw = z
  .boolean()
  .default(false)
  .describe("Return output exactly as received, including escapes and carriage-return redraws.");
const verbose = z.boolean().default(false).describe("Return the full execution record.");
/**
 * The file-tool wait behind another client's checkout.
 *
 * @param tool - The write tool the description is for
 * @returns The integer schema, 0 to {@link MAX_WAIT_SECONDS}, defaulting to 0
 */
const fileCheckoutWait = (tool: "write_file" | "edit_file") =>
  z
    .number()
    .int()
    .min(0)
    .max(MAX_WAIT_SECONDS)
    .default(0)
    .describe(
      `Seconds to keep retrying while a checkout holds the path (DELEGATION_CONFLICT); defaults to 0, which fails at once, at most ${MAX_WAIT_SECONDS}. The first retry comes 1 s after the conflict and pauses then double up to 4 s, so 1 never retries; retrying stops with 10 s of the ${MAX_WAIT_SECONDS} s total left, so values above ${MAX_WAIT_SECONDS - 10} wait no longer than ${MAX_WAIT_SECONDS - 10}. Each retry reads the file again, so ${
        tool === "write_file" ? "expectedEtag is" : "expectedEtag and the edits are"
      } checked against the content the holder left. ${
        tool === "write_file"
          ? "Without expectedEtag a write that waits overwrites whatever the holder wrote; pass expectedEtag to keep it."
          : "Pass expectedEtag to refuse if the holder changed the file."
      }`,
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
const previousPageToken = z
  .string()
  .min(1)
  .max(4096)
  .describe("Previous page token; repeat all other arguments unchanged.");
const base64ContinuationToken = z
  .string()
  .min(1)
  .max(4096)
  .describe("Continue a base64 read from the previous chunk; repeat other arguments unchanged.");
const encoding = (description: string) => z.enum(["utf8", "base64"]).default("utf8").describe(description);
/**
 * A file-tool path parameter.
 *
 * @param role - What the path names, starting the description
 * @returns The string schema with the shared path rules in its description
 */
const workspacePath = (role: string) =>
  z.string().min(1).max(4096).describe(`${role} relative to /mnt/archil, or absolute within it.`);
const fileMode = (effect: string) =>
  z
    .number()
    .int()
    .min(0)
    .max(511)
    .default(420)
    .describe(`Unix permission bits in decimal (420 = 0644, 493 = 0755); ${effect}`);
/** A per-call environment name: a shell variable name outside the server's reserved prefix. */
const ENV_NAME_BODY = "(?!ARCHIL_MCP_INTERNAL_)[A-Za-z_][A-Za-z0-9_]*";
/** Directory names a recursive listing or glob leaves out by default. */
export const DEFAULT_EXCLUDE: readonly string[] = Object.freeze([".git", "node_modules"]);
/**
 * Directory names grep leaves out by default: {@link DEFAULT_EXCLUDE} plus
 * common generated and cached output. Passing `exclude` replaces the list.
 */
export const GREP_DEFAULT_EXCLUDE: readonly string[] = Object.freeze([
  ...DEFAULT_EXCLUDE,
  ".wrangler",
  "dist",
  "build",
  "target",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
]);
const exclude = (description: string, defaults: readonly string[] = DEFAULT_EXCLUDE) =>
  z
    .array(z.string().min(1).max(255))
    .max(64)
    .default([...defaults])
    .describe(description);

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
          .describe("Bash source to execute; runs with pipefail on and errexit off."),
        label: z
          .string()
          .min(1)
          .max(128)
          .regex(ONE_LINE, "label must not contain control characters or line breaks.")
          .optional()
          .describe(
            "Short label shown with the execution ID on the first line of compact results and in list_processes entries, verbose records, progress notifications and a DELEGATION_CONFLICT that names this execution as the holder; one line of text. It is also a handle: read_process, write_stdin and terminate_process accept it in place of the executionId. Labels are kept in the server's state directory, so never put a secret in one.",
          ),
        cwd: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe("Defaults to the configured workdir; relative paths resolve from /mnt/archil."),
        env: z
          .record(z.string().regex(new RegExp(`^${ENV_NAME_BODY}$`, "u")), z.string())
          .refine((value) => Object.keys(value).length <= 128, { message: "env allows at most 128 entries." })
          // A refine rather than the key pattern, so the refusal says where PATH belongs; the published pattern also excludes it.
          .refine((value) => !Object.hasOwn(value, "PATH"), {
            message: PATH_REFUSAL_REASON,
            params: { recovery: PATH_OVERRIDE_RECOVERY },
          })
          .meta({ maxProperties: 128, propertyNames: { type: "string", pattern: `^(?!PATH$)${ENV_NAME_BODY}$` } })
          .default({})
          .describe(
            "Merged over server defaults; the MCP host's environment is not forwarded. PATH is refused: extend it inside the command (export PATH=/dir:$PATH) or ask the operator to use the path setting. A SHELLOPTS set here stays exported, so child Bash scripts inherit pipefail too.",
          ),
        vcpuCount: z
          .number()
          .int()
          .min(1)
          .max(32)
          .default(defaults.vcpuCount)
          .describe(
            `Virtual CPUs; defaults to ${defaults.vcpuCount}. Set independently of memSizeMib: more memory does not add CPUs.`,
          ),
        memSizeMib: z
          .number()
          .int()
          .min(256)
          .max(65_536)
          .default(defaults.memSizeMib)
          .describe(
            `Memory in MiB; defaults to ${defaults.memSizeMib}. Set independently of vcpuCount: more CPUs do not add memory.`,
          ),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .default(defaults.timeoutSeconds)
          .describe(
            `Time budget in seconds, including environment startup and checkout wait; defaults to ${defaults.timeoutSeconds}. At the deadline the command is stopped: its output so far is kept, but writes it had not flushed with fsync may be lost, so split multi-step work across calls. This server sets no maximum: a budget Archil does not accept fails the start with Archil's error.`,
          ),
        checkoutPaths: z
          .array(z.string().min(1).max(4096))
          .max(16)
          .optional()
          .describe(
            "Paths under /mnt/archil (or relative to it) held exclusively while the command runs; each must already exist, so create it in an earlier call. A read-only command needs one only for speed. While held, other executions' writes beneath fail with EROFS (a hold, not a read-only disk), and your write_file and edit_file with DELEGATION_CONFLICT. A git write in a linked worktree also writes the main repository's .git/worktrees/<name>/. A command that ends on its own has its writes committed once its result is final, unless its durability says otherwise; a stopped one may lose unflushed writes.",
          ),
        checkoutWaitSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_CHECKOUT_WAIT_SECONDS)
          .optional()
          .describe(
            `How long checkout acquisition queues behind other holders before failing with DELEGATION_CONFLICT; defaults to ${CHECKOUT_QUEUE_MS / 1000}. Counts against timeoutSeconds, which defaults to ${defaults.timeoutSeconds}.`,
          ),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(
            `How long to wait for the command to finish before returning while it still runs (as a task, for a client with MCP tasks); defaults to 10, ${WAIT_CAP}. With stdin or terminal the call waits about a second instead. Waiting does not extend the deadline.`,
          ),
        stdin: z.boolean().default(false).describe("Keep standard input open for write_stdin."),
        terminal: z
          .boolean()
          .default(false)
          .describe("Allocate a pseudo-terminal; implies stdin. Output is cleaned unless raw."),
        operationId: identity(
          "Set one on any command that changes state or runs long, so a lost reply can be found with list_processes operationId instead of running the command again. Reusing the ID with the same arguments returns the original execution; different arguments fail with OPERATION_CONFLICT.",
        ).optional(),
        maxOutputBytes: outputBytes,
        raw,
        verbose,
      })
      .strict(),
    read_process: z
      .object({
        executionId: executionId(`Execution to inspect: ${HANDLE_FORMS}.`),
        cursor: outputCursor,
        from: readFrom,
        waitSeconds: waitSeconds(
          10,
          `Longest wait in seconds; defaults to 10, ${WAIT_CAP}. The read returns sooner as until describes. Waiting does not extend the execution deadline.`,
        ),
        until: z
          .enum(["output", "exit"])
          .optional()
          .describe(
            'Defaults to "output", which returns after a burst of output, on a state change, or when waitSeconds passes. "exit" keeps waiting until the command ends or waitSeconds passes and, without cursor or from, returns the end of the output.',
          ),
        maxOutputBytes: outputBytes,
        raw,
        verbose,
      })
      .strict()
      .refine(oneStart, { message: "cursor cannot be combined with from." })
      .meta(oneStartMeta),
    write_stdin: z
      .object({
        executionId: executionId(`Execution with open standard input: ${HANDLE_FORMS}; nothing is sent then.`),
        data: z.string().max(87_384).default("").describe("Text to send, including any newline the program expects."),
        encoding: z
          .enum(["utf8", "base64"])
          .default("utf8")
          .describe("Use base64 for control characters or non-UTF-8 bytes."),
        closeStdin: z.boolean().default(false).describe("Close stdin after sending data; nonterminal executions only."),
        writeId: identity(
          "Reusing the same ID with identical data and closeStdin recovers the original result.",
        ).optional(),
        cursor: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe("Omit to start when the input was accepted; a cursor can include unread earlier output."),
        waitSeconds: waitSeconds(
          1,
          `Wait for the output that follows, in seconds, starting once the input is handed off; defaults to 1, ${WAIT_CAP}. Waiting does not extend the execution deadline.`,
        ),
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
        executionId: executionId(
          `Execution to stop: ${HANDLE_FORMS}; nothing is stopped then. Stopping a finished execution is a no-op.`,
        ),
        cursor: stopCursor,
        from: stopFrom,
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_WAIT_SECONDS)
          .default(10)
          .describe(
            `Wait for stop and cleanup confirmation, in seconds; defaults to 10, ${WAIT_CAP}. Zero returns after requesting the stop.`,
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
        includeCompleted: z.boolean().default(false).describe("Include recently completed executions."),
        includeServerInfo: z.boolean().default(false).describe("Include server defaults, capabilities and limits."),
        includeCheckouts: z
          .boolean()
          .default(false)
          .describe(
            "Include every checkout hold Archil lists on the disk: path, state (active, pending or orphaned) and holder: an execution of this server, another client, or for the disk-root delegation a writing mount takes, this server's running executions or the implicit mount root. A failed listing is reported as unavailable, never as no holds.",
          ),
        operationId: identity(
          "Retry ID to look up, including completed results; not found does not prove the command never ran.",
        ).optional(),
        label: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            "List only executions with exactly this label; combines with includeCompleted, not with operationId.",
          ),
        limit: z.number().int().min(1).max(100).default(100).describe("Maximum execution records to return."),
        continuationToken: previousPageToken.optional(),
        verbose: z.boolean().default(false).describe("Return full records, including timestamps."),
      })
      .strict()
      .refine((value) => value.operationId === undefined || value.continuationToken === undefined, {
        message: "operationId cannot be combined with continuationToken.",
      })
      .refine((value) => value.operationId === undefined || value.label === undefined, {
        message: "operationId cannot be combined with label.",
      })
      .meta({
        allOf: [
          {
            not: {
              required: ["operationId", "continuationToken"],
              type: "object",
              properties: { operationId: {}, continuationToken: {} },
            },
          },
          {
            not: { required: ["operationId", "label"], type: "object", properties: { operationId: {}, label: {} } },
          },
        ],
      }),
    read_file: z
      .object({
        path: workspacePath("File path"),
        encoding: encoding("Text reads require valid UTF-8."),
        from: z
          .enum(["start", "end"])
          .optional()
          .describe(
            'Defaults to start. "end" returns the last limit lines (a log tail) and names the call that reads the page before it.',
          ),
        offset: z.number().int().min(1).max(100_000_000).optional().describe("First line to return, starting at 1."),
        limit: z.number().int().min(1).max(100_000).optional().describe("Maximum lines to return."),
        lineNumbers: z
          .boolean()
          .optional()
          .describe("Prefix each line with its number and tab; prefixes are not part of the file."),
        lineCharOffset: z
          .number()
          .int()
          .min(0)
          .max(1_000_000_000)
          .optional()
          .describe(
            "Characters to skip at the start of line offset, counted from 0 within that line; not a file offset. Pass the value a cut page reports.",
          ),
        beforeByte: z
          .number()
          .int()
          .min(0)
          .max(1_000_000_000_000_000)
          .optional()
          .describe('With from "end": end the page before this byte, from a previous tail page, to page backwards.'),
        continuationToken: base64ContinuationToken.optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.encoding === "utf8" ||
          (value.offset === undefined &&
            value.limit === undefined &&
            value.lineNumbers === undefined &&
            value.lineCharOffset === undefined &&
            value.from === undefined &&
            value.beforeByte === undefined),
        {
          message:
            "offset, limit, lineNumbers, lineCharOffset, from and beforeByte are utf8-only; base64 advances with continuationToken.",
        },
      )
      .refine((value) => value.encoding === "base64" || value.continuationToken === undefined, {
        message:
          "continuationToken applies only to encoding base64; a text read advances with offset and lineCharOffset.",
      })
      .refine((value) => value.from !== "end" || (value.offset === undefined && value.lineCharOffset === undefined), {
        message:
          'offset and lineCharOffset read forward from the start; with from "end", page backwards with beforeByte from the previous result instead.',
      })
      .refine((value) => value.beforeByte === undefined || value.from === "end", {
        message: 'beforeByte pages backwards through a tail and needs from "end".',
      }),
    write_file: z
      .object({
        path: workspacePath("Destination path"),
        content: z.string().max(1_398_104).describe("Complete replacement contents in the selected encoding."),
        encoding: encoding("Content encoding."),
        mode: fileMode("existing permissions are not preserved."),
        expectedEtag: z.string().min(1).max(256).optional().describe(EXPECTED_ETAG),
        checkoutWaitSeconds: fileCheckoutWait("write_file"),
      })
      .strict(),
    edit_file: z
      .object({
        path: workspacePath("File path"),
        edits: z
          .array(
            z
              .object({
                oldText: z
                  .string()
                  .min(1)
                  .max(1_048_576)
                  .describe("Exact text to replace, including line endings; must be unique unless replaceAll."),
                newText: z.string().max(1_048_576).describe("Replacement text."),
                replaceAll: z.boolean().default(false).describe("Replace all matches."),
              })
              .strict(),
          )
          .min(1)
          .max(100)
          .describe("Replacements applied in order; each matches the text left by the previous."),
        expectedEtag: z.string().min(1).max(256).optional().describe(EXPECTED_ETAG),
        mode: z
          .number()
          .int()
          .min(0)
          .max(511)
          .optional()
          .describe(
            "Unix permission bits in decimal (420 = 0644, 493 = 0755); defaults to 0755 for #! files, else 0644.",
          ),
        checkoutWaitSeconds: fileCheckoutWait("edit_file"),
      })
      .strict(),
    delete_files: z
      .object({
        paths: z
          .array(workspacePath("File or directory path"))
          .min(1)
          .max(100)
          .describe(
            "Paths to delete, relative to /mnt/archil or absolute within it; no wildcards. One that does not exist is reported, not an error.",
          ),
        recursive: z
          .boolean()
          .default(false)
          .describe("Delete directories with everything in them; without it, a directory refuses the whole call."),
        dryRun: z.boolean().default(false).describe("Count what would be deleted and delete nothing."),
      })
      .strict(),
    list_files: z
      .object({
        path: workspacePath("Directory path").default("."),
        recursive: z.boolean().default(false).describe("List files recursively."),
        limit: z.number().int().min(1).max(1000).default(200).describe("Maximum entries to return."),
        exclude: exclude("Directory names or wildcard patterns to skip in recursive listings."),
        continuationToken: previousPageToken.optional(),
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
            "Glob pattern relative to directory or absolute; supports ** (whole segments) and brace alternatives; matches dotfiles.",
          ),
        directory: z
          .string()
          .min(1)
          .max(4096)
          .default(".")
          .describe("Directory for relative patterns, resolved from /mnt/archil; omit for absolute patterns."),
        limit: z.number().int().min(1).max(1000).default(200).describe("Maximum matching paths to return."),
        exclude: exclude("Directory names or wildcard patterns to skip."),
        continuationToken: previousPageToken.optional(),
      })
      .strict(),
    grep: z
      .object({
        pattern: z.string().min(1).max(1000).describe("Text to find within one line; a literal unless regex is true."),
        regex: z
          .boolean()
          .default(false)
          .describe("Treat pattern as a JavaScript regular expression (u flag) instead of literal text."),
        ignoreCase: z.boolean().default(false).describe("Match letters regardless of case."),
        directory: workspacePath("Directory to search").default("."),
        include: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe("Glob over paths relative to directory that a file must match, such as **/*.ts."),
        exclude: exclude(
          "Directory names or wildcard patterns to skip; replaces the default list, so [] searches everything.",
          GREP_DEFAULT_EXCLUDE,
        ),
        limit: z.number().int().min(1).max(1000).default(100).describe("Maximum matching lines to return."),
        continuationToken: previousPageToken.optional(),
      })
      .strict()
      .refine((value) => !/[\r\n]/u.test(value.pattern), {
        message: "pattern matches within one line, so it cannot contain a line break; search for one line at a time.",
      }),
  };
}

export type InputSchemas = ReturnType<typeof buildInputSchemas>;
export type ExecInput = z.output<InputSchemas["exec_command"]>;
export type ReadInput = z.output<InputSchemas["read_process"]>;
export type WriteInput = z.output<InputSchemas["write_stdin"]>;
export type TerminateInput = z.output<InputSchemas["terminate_process"]>;
export type ListInput = z.output<InputSchemas["list_processes"]>;
export type ReadFileInput = z.output<InputSchemas["read_file"]>;
export type GrepInput = z.output<InputSchemas["grep"]>;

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
  "resultBytes",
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
const stopDelivery = z
  .enum(["delivered", "notDelivered", "failed"])
  .describe(
    "Whether the requested stop reached the command: delivered (the provider accepted the kill), failed (sending it failed), or notDelivered (no live connection was left to send it on).",
  );
const outputStream = z.enum(["stdout", "stderr", "terminal"]);
const cleanupState = z
  .object({
    status: z.enum(["notRequired", "inProgress", "confirmed", "unverified"]),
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
const startError = z
  .object({
    code: z.string(),
    message: z.string(),
    missingCheckoutPath: z
      .string()
      .optional()
      .describe(
        "The requested checkoutPaths entry, as passed, that does not exist on the disk, when a start failed because of it; create it in an earlier call.",
      ),
  })
  .strict();
/**
 * Whether Archil's listing has confirmed an execution's checkout released:
 * `releasing` while the server checks (until `checkingUntil`), `released`
 * once a listing taken after any revoke shows none of its entries, and
 * `releaseUnconfirmed` when checking stopped without that.
 */
export const CHECKOUT_HOLD = z.discriminatedUnion("state", [
  z.object({ state: z.literal("held") }).strict(),
  z.object({ state: z.literal("releasing"), checkingUntil: z.string() }).strict(),
  z.object({ state: z.literal("released") }).strict(),
  z.object({ state: z.literal("releaseUnconfirmed"), reason: z.string() }).strict(),
]);
export type CheckoutHold = z.output<typeof CHECKOUT_HOLD>;
/** The checkout an execution requested; `hold` is absent while it is starting. */
const checkoutState = z.object({ paths: z.array(z.string()), hold: CHECKOUT_HOLD.optional() }).strict();
/**
 * Every checkout hold Archil lists on the disk, as `list_processes
 * includeCheckouts` reports it; `unavailable` when the listing failed, never
 * an empty list.
 */
/**
 * Who holds a listed delegation: an execution of this server, this server's
 * running executions as a group (the disk-root delegation a writing mount
 * takes, which names no execution), the same root delegation with none of
 * this server's executions running, or another client.
 */
const CHECKOUT_HOLDER = z.union([
  z.object({ executionId: z.string(), label: z.string().optional() }).strict(),
  z.literal("this server's running executions"),
  z.literal("implicit mount-root delegation"),
  z.literal("another client"),
]);
export type ListedCheckoutHolder = z.output<typeof CHECKOUT_HOLDER>;
export const CHECKOUT_LISTING = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("listed"),
      entries: z.array(
        z
          .object({
            /** Canonical path, or `inode <n> (path unresolved)`. */
            path: z.string(),
            state: z.enum(["active", "pending", "orphaned"]),
            holder: CHECKOUT_HOLDER,
          })
          .strict(),
      ),
      /** Entries left out by the cap or the result budget. */
      more: count,
    })
    .strict(),
  z.object({ status: z.literal("unavailable"), reason: z.string() }).strict(),
]);
export type CheckoutListing = z.output<typeof CHECKOUT_LISTING>;

/** Present on an unknown outcome of this instance's execution: whether the caller set its operationId. */
const operationIdSet = z
  .boolean()
  .optional()
  .describe(
    "Present when the outcome is unknown: true when the caller set operationId, so exec_command with it rejoins the run; false when the server generated it, so a rerun starts a second command.",
  );
const startingForSeconds = z
  .number()
  .min(0)
  .optional()
  .describe(
    "Present while status is starting and the start has taken 30 seconds or more: seconds since the execution was accepted. Archil has not confirmed that the command started.",
  );
const earlierInstance = z
  .literal(true)
  .optional()
  .describe(
    "Present on an execution an earlier server instance ran, read from the persisted registry; it holds no output, command text or resources.",
  );
const outputRetained = z
  .literal(false)
  .optional()
  .describe(
    "Present as false on an execution another server instance ran, earlier or alongside this one: none of its output is held here.",
  );
const sinceContactSeconds = z
  .number()
  .min(0)
  .optional()
  .describe(
    "Present while status is unknown: seconds since the server last heard from the execution. elapsedSeconds stops at that last contact.",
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
  earlierInstance,
  outputRetained,
  stopRequested: stopReason.optional(),
  stopDelivery: stopDelivery.optional(),
  stopReason: stopReason.optional(),
  timeoutReached: z.literal(true).optional(),
  startError: startError.optional(),
  exitReason: z.string().optional(),
  stdinOpen: z.boolean().optional(),
  elapsedSeconds: z.number().min(0),
  sinceContactSeconds,
  startingForSeconds,
  cleanup: cleanupState.optional(),
  durability: durabilityState.optional(),
  checkout: checkoutState.optional(),
  outputLoss: outputLoss.optional(),
  totalOutputBytes: count,
  resting: z
    .literal(true)
    .optional()
    .describe("Present when nothing more will change for this execution without a new request."),
  quietSeconds: z
    .number()
    .min(0)
    .optional()
    .describe("Present while running: seconds since output last arrived, or since the start when none has."),
  outputSeen: z.boolean().optional().describe("Present while running: whether any output has arrived."),
  operationId: z.string().optional(),
  operationIdSet,
};
/** What a run got: present on the first result a caller gets for it and on every listing entry. */
const resources = z.object({ vcpuCount: z.number().int(), memSizeMib: z.number().int() }).strict();
const unreadBytes = count
  .optional()
  .describe("Retained bytes after this page that it did not return; pass nextCursor to read them.");
const skippedBytes = count
  .optional()
  .describe('Retained bytes before this page that it did not return; from: "start" reads them.');
const compactOutput = z.array(z.object({ stream: outputStream, data: z.string() }).strict());
const compactPage = {
  ...compactState,
  resources: resources.optional(),
  waitedSeconds: z
    .number()
    .min(0)
    .optional()
    .describe("Present while starting or running: seconds this call waited before answering."),
  skippedBytes,
  unreadBytes,
  unreadShownBefore: count
    .optional()
    .describe("Of the unread bytes, how many at the end an earlier result already showed as its tail preview."),
  shownFrom: count.optional().describe("Transcript position of the first byte of the page."),
  shownTo: count.optional().describe("Transcript position just past the head page; nextCursor continues from it."),
  outputEnd: count.optional().describe("Transcript position just past the latest retained byte."),
  outputStart: count
    .optional()
    .describe("Transcript position of the earliest retained byte; above zero once output was dropped."),
  hasMoreOutput: z.boolean(),
  nextCursor: z.string(),
  output: compactOutput,
  tail: z
    .object({ from: count, to: count, output: compactOutput, lineBreakAdded: z.boolean() })
    .strict()
    .optional()
    .describe("The end of an ended run's output, carried on a first look whose head page leaves bytes unread."),
};

/**
 * One entry of a default `list_processes` result: what identifies the
 * execution, then the same state fields as a compact page, without output.
 */
const compactSummary = z
  .object({
    executionId: z.string(),
    label: z.string().optional(),
    commandSummary: z.string().optional(),
    ...compactState,
    resources: resources.optional(),
  })
  .strict();

/** Every field of an execution record without its output page, as `list_processes` reports it. */
const executionSummary = {
  resultKind: z.literal("execution"),
  executionId: z.string(),
  operationId: z.string(),
  operationIdSet,
  serverInstanceId: z.string(),
  accepted: z.literal(true),
  status: executionStatus,
  earlierInstance,
  outputRetained,
  label: z.string().nullable(),
  commandSummary: z.string().optional(),
  cwd: z.string().optional(),
  resources: resources.optional(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  exitedAt: z.string().nullable(),
  deadlineAt: z.string(),
  lastContactAt: z
    .string()
    .describe(
      "When the server last heard from the execution: its acceptance, output, start, exit, an accepted stop or acknowledged input.",
    ),
  elapsedSeconds: z.number().min(0),
  sinceContactSeconds,
  startingForSeconds,
  timeoutSeconds: z.number().int(),
  timeoutReached: z.boolean(),
  stopRequested: stopReason.nullable(),
  stopDelivery: stopDelivery.nullable(),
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
  outputClosed: z.boolean(),
  totalOutputBytes: count,
  outputLoss: outputLoss.nullable(),
  invalidUtf8Observed: z.boolean(),
  cleanup: cleanupState,
  durability: durabilityState,
  checkout: checkoutState.optional(),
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
  skippedBytes,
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
    label: z.string().optional(),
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
    label: z.string().optional(),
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
      contract: z.string().optional(),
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
      hiddenCompleted: count
        .optional()
        .describe("Retained executions left out only because includeCompleted is false; present when above zero."),
      executions: z.array(entry),
      checkouts: CHECKOUT_LISTING.optional(),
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
/** MD5 of the whole file's content, the value expectedEtag takes; only when the read saw the whole file. */
const contentMd5 = z.string().regex(/^[0-9a-f]{32}$/u);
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
    contentMd5: contentMd5.optional(),
    nextOffset: z.number().int().min(1).optional(),
    nextLineCharOffset: z.number().int().min(0).optional(),
    cutLine: z.number().int().min(1).optional(),
  })
  .strict();
/** A `read_file` page read from the end with `from: "end"`. */
const tailPage = z
  .object({
    resultKind: z.literal("file"),
    path: z.string(),
    encoding: z.literal("utf8"),
    from: z.literal("end"),
    content: z.string(),
    /** The size, ETag and modification time the first request of the read saw. */
    sizeBytes: count,
    ...fileStamp,
    contentMd5: contentMd5.optional(),
    startByte: count,
    /** Exclusive. */
    endByte: count,
    /** Null for a file over the whole-file read limit, whose lines are not counted. */
    startLine: z.number().int().min(1).nullable(),
    endLine: count.nullable(),
    totalLines: count.nullable(),
    /** The page starts inside a line whose earlier part precedes startByte. */
    cutLine: z.literal(true).optional(),
    previous: z
      .union([
        z.object({ offset: z.number().int().min(1), limit: z.number().int().min(1) }).strict(),
        z.object({ beforeByte: z.number().int().min(1) }).strict(),
      ])
      .optional(),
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
    contentMd5: contentMd5.optional(),
    offsetBytes: count,
    truncated: z.boolean(),
    continuationToken: z.string().optional(),
  })
  .strict();
const writtenFile = {
  resultKind: z.literal("file"),
  path: z.string(),
  sizeBytes: count,
  mode: z.number().int().min(0).max(511),
  etag: z.string().nullable(),
  /** MD5 of the bytes written: pass it as the next write's expectedEtag. */
  contentMd5,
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
  z
    .object({
      resultKind: z.literal("file"),
      path: z.string(),
      kind: z.literal("special"),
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
          kind: z.enum(["file", "directory", "special"]),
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
    /** The returned paths confirmed as symbolic links or special files; present only when there are any. */
    special: z.array(z.string()).optional(),
    scannedEntries: count,
    scanLimitReached: z.boolean(),
    excluded: excludedReport,
    continuationToken: z.string().optional(),
  })
  .strict();

const deletionResult = z
  .object({
    resultKind: z.literal("deletion"),
    dryRun: z.boolean(),
    /** Every path is confirmed gone or was never there; for a dry run, everything was counted. */
    complete: z.boolean(),
    stoppedBy: z.enum(["budget", "cancelled", "error"]).nullable(),
    stopError: z.string().optional(),
    /** Files, symbolic links and special files. */
    files: count,
    directories: count,
    targetCount: z.number().int().min(1),
    targets: z.array(
      z
        .object({
          path: z.string(),
          kind: z.enum(["directory", "file", "special"]).nullable(),
          state: z.enum(["deleted", "absent", "remaining", "unverified", "found"]),
        })
        .strict(),
    ),
    failures: z.array(z.object({ code: z.string(), message: z.string(), count, paths: z.array(z.string()) }).strict()),
    remaining: z.object({ count, paths: z.array(z.string()), unexplained: z.boolean() }).strict(),
  })
  .strict();

/** What ended a grep page early; null when the search is complete. */
export const GREP_STOPS = ["matchLimit", "resultBytes", "budget", "bytesLimit"] as const;
const grepMatches = z
  .object({
    resultKind: z.literal("matches"),
    pattern: z.string(),
    regex: z.boolean(),
    ignoreCase: z.boolean(),
    directory: z.string(),
    matches: z.array(
      z
        .object({
          path: z.string(),
          line: z.number().int().min(1),
          text: z.string(),
          /** The line was cut to a window around its first match. */
          cut: z.literal(true).optional(),
        })
        .strict(),
    ),
    /** Files whose text this page searched. */
    filesScanned: count,
    /** Bytes this call fetched. */
    bytesRead: count,
    skipped: z
      .object({
        binary: count,
        /** 0-byte entries: empty files, symbolic links and special files, which the listing cannot tell apart. */
        empty: count,
      })
      .strict(),
    /**
     * Files the search could not cover in full, on this page and earlier ones: a line over 1 MiB (the rest
     * of the file was searched), a file that changed in place on every read, or one that grew during the
     * search and was searched up to the size first seen. Present only when there are any; this page's
     * first few are named, and `earlier` counts those named on earlier pages.
     */
    unsearched: z
      .object({
        count: z.number().int().min(1),
        earlier: count,
        files: z.array(
          z.union([
            z.object({ path: z.string(), reason: z.enum(["longLine", "changed"]) }).strict(),
            z.object({ path: z.string(), reason: z.literal("grew"), searchedBytes: count, sizeBytes: count }).strict(),
          ]),
        ),
      })
      .strict()
      .optional(),
    excluded: excludedReport,
    /** A file that changed during the search and was searched again from line 1. */
    restartedFile: z.string().optional(),
    stoppedBy: z.enum(GREP_STOPS).nullable(),
    /** Present exactly when stoppedBy is not null. */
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
  read_file: z.union([textPage, tailPage, wholeFile, errorResult]),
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
  delete_files: z.union([deletionResult, errorResult]),
  stat_file: z.union([statResult, errorResult]),
  list_files: z.union([fileListing, errorResult]),
  glob: z.union([globMatches, errorResult]),
  grep: z.union([grepMatches, errorResult]),
});

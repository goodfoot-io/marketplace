/**
 * Hand-written prose that the documentation generator places around the
 * source-derived contract. Both records are keyed by the source's own unions,
 * so adding a tool or an error code without explaining it fails typecheck.
 *
 * @summary Hand-written per-tool and per-error prose for the generated documentation
 */
import type { ToolName } from "../../src/contracts.js";
import type { ErrorCode } from "../../src/errors.js";

/** What each tool is for and how it behaves, for readers choosing a tool. */
export const TOOL_EXPLANATIONS: Readonly<Record<ToolName, string>> = Object.freeze({
  exec_command: [
    "Runs a Bash command against the shared disk, which is mounted at `/mnt/archil` in every execution. Each call gets a fresh environment: nothing in `/tmp`, no background process and no shell state carries over to the next call. Only files on the shared disk persist.",
    "",
    "The server chooses where the command runs. A command with a budget of at most 300 seconds and no `stdin`, `terminal` or `cancellable` runs as an Archil serverless execution at the requested size. Anything else gets a fresh dedicated sandbox, which is stopped and deleted when the command ends. The call waits up to 10 seconds for the command to finish (not at all when `stdin` or `terminal` is set, so you can send input). A command still running after that returns its handle and output so far; follow it with `read_process`.",
    "",
    "Pass the same `operationId` when retrying after a lost reply: the server returns the original execution instead of running the command twice.",
  ].join("\n"),
  read_process: [
    "Reports an execution's state and returns a page of its retained output. Reading never consumes output: pass `nextCursor` from the previous result to continue, or omit `cursor` to start again from the earliest retained byte.",
    "",
    "Use `waitSeconds` to wait for new output or a state change. A wait that times out, or a cancelled MCP request, ends only the wait; the command keeps running. `completionConfirmed` and `observationComplete` tell you when there is nothing more to wait for.",
  ].join("\n"),
  write_stdin: [
    "Sends text to an execution started with `stdin: true` or `terminal: true`. Include any newline the program expects. Set `closeStdin` to signal end of input to a program reading a pipe; a terminal has no pipe to close, so send its own control characters instead (for example `\\u0004` for Ctrl-D).",
    "",
    "Input written before the environment is ready is queued and delivered in order. Pass a `writeId` to make a retried write safe: the server reports the original delivery instead of sending the text again.",
  ].join("\n"),
  terminate_process: [
    "Stops a dedicated execution and its whole environment, then deletes the sandbox. The result reports whether the stop and the cleanup were confirmed.",
    "",
    "Short serverless executions cannot be cancelled: for an active one this returns `CANCELLATION_UNSUPPORTED` and the command continues until it finishes or reaches its deadline. Start work with `cancellable: true` when you may need to stop it. Terminating an execution that has already finished changes nothing and returns its record.",
  ].join("\n"),
  list_processes: [
    "Lists this server's executions and reports its configuration: the shared workspace root, default resources and image, which shared tools (Bash, npm, uv, Cargo) the image provides, and the server's limits. It never starts compute, so it is a safe first call.",
    "",
    "Pass an `operationId` to find out what happened to a start whose reply was lost.",
  ].join("\n"),
  read_file: [
    'Reads a whole file from the shared disk through Archil\'s object API, without starting any compute. Text must be valid UTF-8; use `encoding: "base64"` for binary files. Files larger than 1 MiB are refused rather than truncated; read an excerpt with a shell command instead.',
  ].join("\n"),
  write_file: [
    "Creates or replaces a file on the shared disk without starting any compute. Missing parent directories are created. The write is all-or-nothing and is never retried automatically: if the outcome is uncertain the server says so (`OUTCOME_UNKNOWN`) instead of guessing.",
  ].join("\n"),
  list_files: [
    "Lists a directory on the shared disk without starting any compute. An immediate listing includes subdirectories; a recursive listing returns files only. Results are paged: pass `continuationToken` with otherwise identical arguments to continue.",
  ].join("\n"),
  stat_file: [
    "Reports whether a path is a file or a directory, with its size, ETag and modification time when available, without starting any compute.",
  ].join("\n"),
  glob: [
    "Finds paths on the shared disk that match a glob pattern, without starting any compute. Supported syntax: `*`, `**` (as a whole path segment), `?`, character classes such as `[a-z]` and `[!0-9]`, and brace alternatives such as `{ts,tsx}`. A search scans at most 10,000 entries per call; when it stops early it says so and returns a continuation token, even if nothing has matched yet.",
  ].join("\n"),
});

/** When each error code is returned, for readers deciding how to react. */
export const ERROR_MEANINGS: Readonly<Record<ErrorCode, string>> = Object.freeze({
  INVALID_ARGUMENT: "The arguments failed validation. Nothing was started or changed.",
  INVALID_PATTERN: "The glob pattern uses unsupported syntax.",
  INVALID_ENCODING: "The file is not valid UTF-8, or the supplied content is not canonical base64.",
  UNSUPPORTED_PATH: "A file-tool path is outside `/mnt/archil`. Shell commands are not restricted this way.",
  RESERVED_PATH: "The path is inside Archil's reserved `.archil` directory at the disk root.",
  IS_DIRECTORY: "A file operation was given a directory.",
  NOT_FOUND: "The path does not exist.",
  NOT_DIRECTORY: "A directory operation was given a file.",
  UNSUPPORTED_FILE_TYPE: "The path is a symlink or another special file that the object API cannot read.",
  FILE_TOO_LARGE: "The file or content exceeds 1 MiB. Nothing partial is returned or written.",
  EXECUTION_NOT_FOUND: "No retained execution has this handle. It may have been evicted.",
  STALE_HANDLE: "The handle was issued by a different server instance, for example before a restart.",
  OPERATION_CONFLICT: "The `operationId` was already used with different arguments.",
  WRITE_CONFLICT: "The `writeId` was already used with different input.",
  CURSOR_INVALID: "The cursor or continuation token was not issued for this execution or query.",
  CURSOR_EXPIRED: "The cursor points at output or listing state that is no longer retained.",
  STDIN_UNAVAILABLE: "The execution was started without `stdin` or `terminal`.",
  STDIN_CLOSED: "Standard input was already closed.",
  TERMINAL_EOF_UNSUPPORTED: "`closeStdin` was used on a terminal execution. Nothing from that write was sent.",
  CANCELLATION_UNSUPPORTED: "The active execution is serverless and cannot be stopped. It continues to its deadline.",
  CAPACITY_EXCEEDED: "The server is already running its maximum number of executions. Nothing was queued.",
  RESOURCE_UNAVAILABLE:
    "Archil or the account cannot provide what was requested right now. Also returned by any tool when the server's background Archil checks failed in a way a retry may fix; the next call runs them again.",
  PROVIDER_REJECTED:
    "Archil refused the request, for example because of permissions, region, image or size. Also returned by every tool when the server's Archil checks found a rejected key, an unknown disk or denied object access; restart the server after fixing its configuration.",
  DELEGATION_CONFLICT: "A mounted client holds the path, so the object API cannot change it now.",
  FILE_OPERATION_TIMEOUT: "A read-only file operation ran out of its 30-second budget. Nothing was changed.",
  OUTCOME_UNKNOWN: "A change was sent but its result could not be confirmed. It may or may not have happened.",
});

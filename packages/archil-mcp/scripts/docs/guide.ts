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
    "Runs a Bash command against the shared disk, which is mounted at `/mnt/archil` in every execution. Every command starts in a fresh environment: no working directory, exported variable, file in `/tmp` or background process carries over to the next call. Only files on the shared disk persist, so pass `cwd` and `env` with each command that needs them.",
    "",
    "Commands run non-interactively. Before the command, the server sets `PAGER`, `GIT_PAGER`, `GH_PAGER` and `MANPAGER` to `cat`, `GIT_TERMINAL_PROMPT=0`, `DEBIAN_FRONTEND=noninteractive`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1` and, without a terminal, `NO_COLOR=1`, plus `LANG=C.UTF-8` when the image sets no `LANG`. Any of them can be replaced through `env`.",
    "",
    "The server chooses where the command runs. A command with a budget of at most 300 seconds runs as an Archil serverless execution at the requested size, whether or not it takes input or a terminal. A longer budget gets a fresh dedicated sandbox, which takes a few seconds to create and is stopped and deleted when the command ends. The call waits up to 10 seconds for the command to finish; with `stdin` or `terminal` set it waits only about a second, for the program's first output, so you can send input. A command still running after that returns its handle and output so far; follow it with `read_process`. The default time budget is 120 seconds. Starting can itself be slow. Archil prepares an image the first time it is used, which has taken about 30 seconds; later commands usually start within half a second, or within about 10 seconds when the account is at capacity.",
    "",
    "Pass the same `operationId` when retrying after a lost reply: the server returns the original execution instead of running the command twice.",
  ].join("\n"),
  read_process: [
    'Reports an execution\'s state and returns a page of its retained output. Reading never consumes output: pass `nextCursor` from the previous result to continue, or omit `cursor` to start again from the earliest retained byte. With `from: "end"` it returns the last part of the output instead, starting at a whole line, which is where a failing build or test run usually says what went wrong; `skippedBytes` counts what came before.',
    "",
    "Use `waitSeconds` (at most 50) to wait for new output or a state change. Once output arrives the call keeps collecting until the output has been quiet for about a second, the page is full, the wait ends or the execution finishes, so one call returns a whole burst rather than its first line. A wait that times out, or a cancelled MCP request, ends only the wait; the command keeps running. After the command has ended, a read returns once cleanup and durability are final, not for each step on the way.",
    "",
    "Results are compact by default: the status, exit code, output and the few fields needed to continue, with cleanup and durability shown only when they are not the expected outcome. `verbose: true` returns the full record. Output from a terminal is shown without escape sequences and with each redrawn line in its final state; `raw: true` returns it as received.",
  ].join("\n"),
  write_stdin: [
    "Sends text to an execution started with `stdin: true` or `terminal: true`, then waits briefly (`waitSeconds`, 1 by default) and returns the output that follows, so one call covers one exchange with an interactive program. Include any newline the program expects. Control characters can be written as JSON string escapes, such as `\\u0003` for Ctrl-C. Set `closeStdin` to signal end of input to a program reading a pipe; a terminal has no pipe to close, so send its own control characters instead (for example `\\u0004` for Ctrl-D).",
    "",
    "Input written before the environment is ready is queued and delivered in order. Pass a `writeId` to make a retried write safe: the server reports the original delivery instead of sending the text again.",
  ].join("\n"),
  terminate_process: [
    'Stops a running execution and its whole environment; a dedicated sandbox is then deleted. The result reports whether the stop and any cleanup were confirmed, and carries a page of output as `read_process` returns it: from `cursor` when one is given, otherwise the end of the output (`from: "start"` reads from the beginning instead).',
    "",
    "The stop is a hard one: the command receives no signal it could handle, so it cannot clean up, and writes it had not flushed may be lost (`durability` is `unverified`). A serverless execution reports `exitCode: null`, because Archil sends no exit status for a command it was asked to stop. Terminating an execution that has already finished changes nothing and returns its record.",
  ].join("\n"),
  list_processes: [
    "Lists this server's executions. Each entry is compact by default: the execution handle, its label and the first line of its command, then its status, exit code, elapsed time and output size, with stop, start-failure, cleanup and durability details only when they are not the expected outcome. `verbose: true` returns full records instead. With `includeServerInfo` it also reports the server's configuration: the shared workspace root, default resources and image, which shared tools (Bash, npm, uv, Cargo) the image provides, and the server's limits. It never starts compute, so it is a safe first call.",
    "",
    "Pass an `operationId` to find out what happened to a start whose reply was lost.",
  ].join("\n"),
  read_file: [
    "Reads a text file from the shared disk through Archil's object API, without starting any compute, one page of lines at a time. A page holds up to `limit` lines (2,000 by default) and ends early rather than exceed about 36,000 characters, so a default read stays small enough for any client to keep in the conversation. `truncated` and `nextOffset` say where to continue; `totalLines` gives the file's length when the read reached its end. Text pages work on files of any size, as long as the requested lines start within the file's first 64 MiB. Only the returned lines must be valid UTF-8.",
    "",
    'For binary data, `encoding: "base64"` returns the whole file instead, up to 1 MiB.',
  ].join("\n"),
  write_file: [
    "Creates or replaces a file on the shared disk without starting any compute. Missing parent directories are created. The file and any directories created for it are owned by root, or by the user and group set with `--file-uid` and `--file-gid`. The write is all-or-nothing and is never retried automatically: if the outcome is uncertain the server says so (`OUTCOME_UNKNOWN`) instead of guessing.",
    "",
    "The object API does not wait for commands that have the file open. A running command that keeps writing to the file through an already open descriptor never reaches the new file: its later writes are silently lost or fail with an I/O error.",
  ].join("\n"),
  edit_file: [
    "Changes part of a UTF-8 text file without sending the whole file back: each edit names the exact text to replace (`oldText`) and its replacement. The server reads the file, applies the edits in order in memory, and writes the result in one request, so either every edit lands or none does. `oldText` must match exactly, including whitespace and line endings, and must be unique unless `replaceAll` is set. When it is not found, the error quotes the nearest lines with their numbers; when it is ambiguous, the error lists the lines where it occurs. The result reports the new ETag and the changed line ranges.",
    "",
    "Pass the ETag from `read_file` as `expectedEtag` to refuse the edit when the file changed since it was read (`FILE_CHANGED`). Archil's object API cannot make a write conditional on an ETag, so the check compares the ETag of the content that is edited, and a write landing in the moment between that read and the edit's write is overwritten. The object API also cannot report a file's permissions or owner: the edited file gets the configured file owner (root unless `--file-uid` and `--file-gid` are set) and is written with `mode`. Without `mode`, a file whose text begins with `#!` is written as 0755 and any other as 0644, so pass `mode: 493` to keep an executable that is not a script executable.",
  ].join("\n"),
  list_files: [
    "Lists a directory on the shared disk without starting any compute. An immediate listing includes subdirectories; a recursive listing returns files only. A symbolic link or special file is listed as an empty file; `stat_file` and `read_file` report it as `UNSUPPORTED_FILE_TYPE`. Results are paged: pass `continuationToken` with otherwise identical arguments to continue.",
    "",
    "A recursive listing leaves out `.git` and `node_modules` directories at any depth unless `exclude` names other directories, or is empty to include everything. Excluded directories are skipped without being read, and the page's `excluded` field counts and names the ones it met, so their files are not mistaken for missing.",
  ].join("\n"),
  stat_file: [
    "Reports whether a path is a file or a directory, with its size, ETag and modification time when available, without starting any compute.",
  ].join("\n"),
  glob: [
    "Finds files on the shared disk that match a glob pattern, without starting any compute. Supported syntax: `*`, `**` (as a whole path segment), `?`, character classes such as `[a-z]` and `[!0-9]`, and brace alternatives such as `{ts,tsx}`. A search scans at most 10,000 entries per call; when it stops early it says so and returns a continuation token, even if nothing has matched yet. `scannedEntries` counts the entries examined by that call alone. Matching takes time proportional to the pattern and path lengths, whatever the pattern.",
    "",
    "`.git` and `node_modules` directories are left out unless `exclude` says otherwise, except where the pattern names them in its literal leading part (`node_modules/react/**` searches that package). The `excluded` field names the directories that were skipped.",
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
  FILE_TOO_LARGE:
    "The file or content exceeds 1 MiB for a write, an edit or a base64 read, or a text read asked for lines beyond the first 64 MiB. Nothing partial is returned or written.",
  FILE_CHANGED:
    "`edit_file` was given an `expectedEtag` and the file's current ETag differs: it changed since it was read. Nothing was written.",
  EDIT_NO_MATCH:
    "An `edit_file` edit's `oldText` does not occur in the file. The error names the edit (`editIndex`) and quotes the nearest lines (`nearestLines`). Nothing was written.",
  EDIT_AMBIGUOUS:
    "An `edit_file` edit's `oldText` occurs more than once and `replaceAll` was not set. The error lists the lines where it occurs (`matchLines`). Nothing was written.",
  EXECUTION_NOT_FOUND: "No retained execution has this handle. It may have been evicted.",
  STALE_HANDLE: "The handle was issued by a different server instance, for example before a restart.",
  OPERATION_CONFLICT: "The `operationId` was already used with different arguments.",
  WRITE_CONFLICT: "The `writeId` was already used with different input.",
  CURSOR_INVALID: "The cursor or continuation token was not issued for this execution or query.",
  CURSOR_EXPIRED: "The cursor points at output or listing state that is no longer retained.",
  STDIN_UNAVAILABLE: "The execution was started without `stdin` or `terminal`.",
  STDIN_CLOSED: "Standard input was already closed.",
  TERMINAL_EOF_UNSUPPORTED: "`closeStdin` was used on a terminal execution. Nothing from that write was sent.",
  CAPACITY_EXCEEDED: "The server is already running its maximum number of executions. Nothing was queued.",
  RESOURCE_UNAVAILABLE:
    "Archil or the account cannot provide what was requested right now. Also returned by any tool when the server's background Archil checks failed in a way a retry may fix; the next call runs them again.",
  PROVIDER_REJECTED:
    "Archil refused the request, for example because of permissions, region, image or size. Also returned by every tool when the server's Archil checks found a rejected key, an unknown disk or denied object access; restart the server after fixing its configuration.",
  DELEGATION_CONFLICT: "A mounted client holds the path, so the object API cannot change it now.",
  FILE_OPERATION_TIMEOUT: "A read-only file operation ran out of its 30-second budget. Nothing was changed.",
  OUTCOME_UNKNOWN: "A change was sent but its result could not be confirmed. It may or may not have happened.",
});

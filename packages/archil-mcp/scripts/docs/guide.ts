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
    "Commands run non-interactively. Before the command, the server sets `PAGER`, `GIT_PAGER`, `GH_PAGER` and `MANPAGER` to `cat`, `GIT_TERMINAL_PROMPT=0`, `DEBIAN_FRONTEND=noninteractive`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1`, `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, `COREPACK_ENABLE_AUTO_PIN=0` and, without a terminal, `NO_COLOR=1`, plus `LANG=C.UTF-8` when the image sets no `LANG`. Any of them can be replaced through `env`. `PATH` cannot: a call whose `env` sets it fails with `INVALID_ARGUMENT`, because replacing it would hide the shared tool directories; add directories with the `path` setting instead.",
    "",
    "Each command runs once in a fresh non-login Bash with `pipefail` on and `errexit` off. A pipeline reports the failure of any stage, so `rg foo | wc -l` with `rg` missing exits non-zero, and `set +o pipefail` turns this off for the command. `pipefail` does not change `;`: `make > log; echo $?` still continues after a failure and reports `echo`'s status, so chain dependent steps with `&&`. A `| head` that stops reading early can make the pipeline exit 141 (SIGPIPE). The command's text, the working directory and the tools paths reach the guest outside every process's argument list, so `pkill -f` on any of them cannot match the shells running the command; `pkill bash` or `kill 0` still can. Error messages keep the `bash: line N:` prefix and line numbers, except that a syntax error reads `bash: eval: line N:`. A `SHELLOPTS` passed in `env` stays exported, so child Bash scripts then inherit `pipefail` too. A status of 128+N names the signal that ended the command when that signal terminates by default, as in `Exited with code 135 in 2.0s: Killed by SIGBUS (signal 7), reported as exit code 135`. Archil reports some signal deaths as exit code -1 without naming the signal, and the result then says so. Either reason adds that the command may have stopped its own shell when it ran `kill`, `pkill` or `killall`.",
    "",
    "The server chooses where the command runs. A command with a budget of at most 1800 seconds runs as an Archil serverless execution at the requested size, whether or not it takes input or a terminal. A longer budget gets a fresh dedicated sandbox, which takes a few seconds to create and is stopped and deleted when the command ends. The call waits up to 10 seconds for the command to finish; with `stdin` or `terminal` set it waits only about a second, for the program's first output, so you can send input. A command still running after that returns its handle and output so far; follow it with `read_process`. The default time budget is 120 seconds. Starting can itself be slow. Archil prepares an image the first time it is used, which has taken about 30 seconds; later commands usually start within half a second, or within about 10 seconds when the account is at capacity. While a command is still starting after 30 seconds, the result says `Still starting after … (likely provider fault)`: Archil has not confirmed the start, and a start this slow is likely a provider fault. A transient provider failure while starting (for example an internal server error or an unreachable VM) reports `Failed to start: CODE — message` with `RESOURCE_UNAVAILABLE`, which is worth resubmitting with a new `operationId`; a connection that closes before Archil confirms the start reports `Outcome unknown` instead, because the command may have run.",
    "",
    "Optional `checkoutPaths` takes Archil delegations over existing paths under `/mnt/archil` before the command runs. A checkout acts as an exclusive write lock over the path subtree: concurrent executions writing beneath it fail with `EROFS`, and `write_file` or `edit_file` beneath it fail with `DELEGATION_CONFLICT`. Paths are absolute under `/mnt/archil` or relative to it, normalized like the file tools; the mount root, `.archil`, escapes, duplicates and nested paths are rejected with `INVALID_ARGUMENT`. Acquisition waits up to `checkoutWaitSeconds` (5 by default, at most 600, and less than `timeoutSeconds`, which the wait counts against) for another client to release a path; failure prevents the command from running and returns `NOT_FOUND`, `INVALID_ARGUMENT`, `DELEGATION_CONFLICT` or `BOOTSTRAP_FAILED` as appropriate. A `DELEGATION_CONFLICT` names the checked-out paths that overlap the request when Archil's delegation listing shows them, including a path beneath a requested parent, which blocks the parent. A checkout also makes file access beneath it faster: opening a file on a path no execution has checked out asks the Archil server each time (about a millisecond), while beneath a checkout the client answers locally, so file-heavy commands such as test runners, linters, `find` and `tar` run markedly faster with `checkoutPaths` on the narrowest subtrees they read. `flock` and `fcntl` locks on `/mnt/archil` exclude only processes in the same command, never other executions; `checkoutPaths` is the only lock across executions. A dedicated sandbox runs the guest `archil checkout` CLI as root before the user command, installing the CLI once if `checkout` is unavailable, and checks every acquired path back in afterward. Normal release uses `archil checkin`; after an abnormal end or failed check-in the server may revoke orphaned delegations as a forced release, which can lose unsent writes and is reported as a cleanup issue if it fails.",
    "",
    "Pass the same `operationId` when retrying after a lost reply: the server returns the original execution instead of running the command twice.",
    "",
    'A client that declares the MCP Tasks extension (protocol 2026-07-28) gets a task instead of the handle when the command is still running after the wait and has neither `stdin` nor `terminal` set; a command that ends within the wait still answers inline. The task ID is the execution ID, so `read_process`, `list_processes` and `terminate_process` accept it, and replaying the `operationId` while the command runs returns the same task. While the command runs, the task is `working` and its status message is the compact status line, such as `Running for 42.0s`. Once the command has ended and its cleanup has finished, or has stopped short of confirmation (a deletion that could not be confirmed, for example), the task is `completed`, and its result is exactly what `read_process` with `until: "exit"` and `waitSeconds: 0` returns at that moment, using the call\'s `maxOutputBytes`, `raw` and `verbose`; a non-zero exit, a failed start and an unknown outcome are `completed` too, with `isError` set exactly when the tool would set it. Cancelling the task stops the command as `terminate_process` does: the task stays `working` until the stop is confirmed and then ends `cancelled`; it ends `completed` instead if the command had already ended or if cleanup after the stop could not be confirmed, and its output stays readable with `read_process`. A finished task whose result has not been fetched is kept, even beyond the 64-record limit, until 10 minutes after its last status answer; `ttlMs` reports that promise. After that the record is kept like any other completed execution, among the 64 most recent for at most 24 hours, and once it is discarded the task is not found (`-32602`), as is any task on another server instance. With 64 tasks outstanding, a further command answers inline as for a client without tasks. A client without tasks, and every 2025-era session, never gets a task.',
  ].join("\n"),
  read_process: [
    'Reports an execution\'s state and returns a page of its retained output as plain text. Reading never consumes output: pass the value from the result\'s `Next cursor:` line as `cursor` to continue. Without `cursor` or `from`, a read starts at the current end and returns only output that arrives during the call, and the result says how many earlier bytes it did not show; `from: "start"` reads from the earliest retained byte instead. Pages are sized to the result byte budget, ending at a byte boundary so output is never truncated inside a page. With `from: "end"` it returns the last part of the output instead, starting at a whole line, which is where a failing build or test run usually says what went wrong; the result says how many earlier bytes it skipped.',
    "",
    'Use `waitSeconds` (at most 50) to wait for output new to this call or a state change. A read with no cursor or `from` waits for and returns only output that arrives after the call begins; a `from: "start"` read returns its page from the earliest retained byte but likewise waits for output new to the call, so earlier output that is already present does not end the wait; a cursor read returns at once when unread output already follows the cursor, and a `from: "end"` read waits for output past the current end. Once output arrives the call keeps collecting until the output has been quiet for about a second, the page is full, the wait ends or the execution finishes, so one call returns a whole burst rather than its first line. When output remains after the page, the result says how many bytes are unread; continue with the cursor to read them. A wait that times out, or a cancelled MCP request, ends only the wait; the command keeps running. After the command has ended, a read returns once cleanup and durability are final, not for each step on the way. To wait for the end instead of each burst, pass `until: "exit"`: the read keeps waiting through output until the command has ended or `waitSeconds` passes and, without `cursor` or `from`, returns the end of the output, so a long build or test run can be followed with a few 50-second reads that return only its result.',
    "",
    "Results are compact by default: a grouped status line, output when there is any, and only the continuing facts needed to act, with cleanup and durability shown only when they are not the expected outcome. `verbose: true` returns the full record as labeled lines. Output from a terminal is shown without escape sequences and with each redrawn line in its final state; `raw: true` returns it as received.",
  ].join("\n"),
  write_stdin: [
    "Sends text to an execution started with `stdin: true` or `terminal: true`, then waits briefly (`waitSeconds`, 1 by default) and returns the output that follows, so one call covers one exchange with an interactive program. Include any newline the program expects. Control characters can be written as JSON string escapes, such as `\\u0003` for Ctrl-C. Set `closeStdin` to signal end of input to a program reading a pipe; a terminal has no pipe to close, so send its own control characters instead (for example `\\u0004` for Ctrl-D).",
    "",
    "Input written before the environment is ready is queued and delivered in order. Pass a `writeId` to make a retried write safe: the server reports the original delivery instead of sending the text again.",
  ].join("\n"),
  terminate_process: [
    'Stops a running execution and its whole environment; a dedicated sandbox is then deleted. The result reports whether the stop and any cleanup were confirmed, and carries a page of output as `read_process` returns it: from `cursor` when one is given, otherwise the end of the output (`from: "start"` reads from the beginning instead).',
    "",
    "The stop is a hard one: the command receives no signal it could handle, so it cannot clean up, and writes it had not flushed may be lost; the result shows a `Durability unverified` warning. A stopped serverless execution reports `Stopped on request` or the applicable stop reason rather than an exit status, because Archil sends no exit status for a command it was asked to stop. Terminating an execution that has already finished changes nothing and returns its record.",
  ].join("\n"),
  list_processes: [
    "Lists this server's executions. Each entry is compact by default: a bullet with the execution handle, its label and the first line of its command, then a state line with its status, elapsed time, stdin availability and output size, with stop, start-failure, cleanup, durability and output-loss details only when they are not the expected outcome. `verbose: true` prints full records instead. With `includeServerInfo` it also reports the server's configuration: the shared workspace root, the contract version, default resources and image, input and terminal support, and the server's limits. It never starts compute, so it is a safe first call.",
    "",
    "A page fits the result byte budget; when the result ends with `Continue with continuationToken …`, call again with the same arguments and that token for the remaining entries. Pass an `operationId` to find out what happened to a start whose reply was lost; a result saying `not found` or `expired` warns that this does not prove the command never ran.",
  ].join("\n"),
  read_file: [
    "Reads a text file from the shared disk through Archil's object API, without starting any compute, one page of lines at a time. A page holds up to `limit` lines (2,000 by default) and ends rather than exceed the server's plain-text result byte budget, so every page stays below the client's result truncation limit. The result prints the path, the returned line range (with the file's total when the read reached its end), size, ETag, modification time and raw content, and when more lines follow it prints the offset to continue from; when a page ends inside a long line it prints the line that was cut and both the offset and `lineCharOffset` to resume from, so even a single oversized line is read losslessly. Text pages work on files of any size, as long as the requested lines start within the file's first 64 MiB. Only the returned lines must be valid UTF-8. The ETag line is the object API's ETag: Archil does not refresh it after an in-place write through the mount, so `edit_file` checks `expectedEtag` against the content it reads as well as the ETag.",
    "",
    "A symbolic link, or a path that passes through one in a parent directory, is not followed: the read fails with `UNSUPPORTED_FILE_TYPE` naming the link, because the object API does not expose a link's target. Read the link's target path, or use a shell command such as `cat` on the path through the link.",
    "",
    'For binary data, `encoding: "base64"` returns the file, up to 1 MiB, in lossless chunks within the result byte budget. The result prints the byte range covered and a `Continue with continuationToken …` line while more remains; pass that token back until the result says the whole file was returned. Chunks are aligned so their base64 content concatenates to the complete file, and a file that changes between chunks returns `FILE_CHANGED`.',
  ].join("\n"),
  write_file: [
    "Creates or replaces a file on the shared disk without starting any compute. Missing parent directories are created. The file and any directories created for it are owned by root, or by the user and group set with `--file-uid` and `--file-gid`. The write is all-or-nothing. If it fails ambiguously (a 5xx, transport failure or exhausted budget), the server reads the file back: it reports success when the new content landed, resends once when the file proves the write did not apply, and says `OUTCOME_UNKNOWN` only when the file matches neither the new content nor a state that makes a resend safe. A write proven not applied that could not be resent returns `WRITE_NOT_APPLIED`.",
    "",
    "The object API does not wait for commands that have the file open. A running command that keeps writing to the file through an already open descriptor never reaches the new file: its later writes are silently lost or fail with an I/O error.",
  ].join("\n"),
  edit_file: [
    "Changes part of a UTF-8 text file without sending the whole file back: each edit names the exact text to replace (`oldText`) and its replacement. The server reads the file, applies the edits in order in memory, and writes the result in one request, so either every edit lands or none does. If that write fails ambiguously, the server reads the file back and resends once only when the file still matches the content that was read; a resend that cannot be made or also fails after verification returns `WRITE_NOT_APPLIED`, and a file that no longer matches either the old or new content returns `OUTCOME_UNKNOWN`. `oldText` must match exactly, including whitespace and line endings, and must be unique unless `replaceAll` is set. When it is not found, the error quotes the nearest lines with their numbers; when it is ambiguous, the error lists the lines where it occurs. The result reports the replacement count, changed line ranges, new size and ETag.",
    "",
    "Pass the ETag from `read_file` or `stat_file` as `expectedEtag` to refuse the edit when the file changed since it was read (`FILE_CHANGED`). Archil does not refresh an object's ETag after an in-place write through the mount, so the check requires both the current ETag to match `expectedEtag` and the MD5 of the content being edited to equal it; a stale ETag is refused with `FILE_CHANGED`, and an ETag that is not an MD5 content hash (as on a file created through the mount) cannot be verified and is refused, so omit `expectedEtag` to edit such a file. Archil's object API cannot make a write conditional on an ETag, so a write landing in the moment between that read and the edit's write is overwritten. The object API also cannot report a file's permissions or owner: the edited file gets the configured file owner (root unless `--file-uid` and `--file-gid` are set) and is written with `mode`. Without `mode`, a file whose text begins with `#!` is written as 0755 and any other as 0644, so pass `mode: 493` to keep an executable that is not a script executable.",
    "",
    "A path that passes through a symbolic link in a parent directory is not followed: the edit fails with `UNSUPPORTED_FILE_TYPE` naming the link. Edit the link's target path, or use a shell command.",
  ].join("\n"),
  list_files: [
    "Lists a directory on the shared disk without starting any compute. An immediate listing includes subdirectories; a recursive listing returns files only. A symbolic link or special file is listed as an empty file and is not followed; `stat_file` and `read_file` report it as `UNSUPPORTED_FILE_TYPE`, and listing a path beneath a symlinked directory reports `NOT_FOUND`. Inspect links with `exec_command` (for example `readlink`). Results are plain text and paged to fit the result byte budget: when the result ends with `Continue with continuationToken …`, pass that token with otherwise identical arguments to continue until every entry is returned.",
    "",
    "A recursive listing leaves out `.git` and `node_modules` directories at any depth unless `exclude` names other directories, or is empty to include everything. Excluded directories are skipped without being read, and the result prints an `Excluded …` line counting and naming the ones it met, so their files are not mistaken for missing.",
  ].join("\n"),
  stat_file: [
    "Reports whether a path is a file or a directory as one plain-text summary line, with its size and content type for a file, and its ETag and modification time on following lines when available, without starting any compute.",
    "",
    "A symbolic link, or a path that passes through one in a parent directory, is not followed: it returns `UNSUPPORTED_FILE_TYPE` naming the link. Inspect it with `exec_command` (for example `readlink`), or stat the link's target path.",
  ].join("\n"),
  glob: [
    "Finds files on the shared disk that match a glob pattern, without starting any compute. Supported syntax: `*`, `**` (as a whole path segment), `?`, character classes such as `[a-z]` and `[!0-9]`, and brace alternatives such as `{ts,tsx}`. A search scans at most 10,000 entries per call and stops before the result exceeds the result byte budget; when it stops early the result says the scan limit was reached and gives a continuation token, even if nothing has matched yet. The `Scanned:` line counts the entries examined by that call alone. Matching takes time proportional to the pattern and path lengths, whatever the pattern.",
    "",
    "`.git` and `node_modules` directories are left out unless `exclude` says otherwise, except where the pattern names them in its literal leading part (`node_modules/react/**` searches that package). The result names the directories that were skipped on an `Excluded …` line.",
  ].join("\n"),
  grep: [
    "Searches the text of files under a directory on the shared disk for a pattern, without starting any compute. Not implemented yet.",
  ].join("\n"),
});

/** When each error code is returned, for readers deciding how to react. */
export const ERROR_MEANINGS: Readonly<Record<ErrorCode, string>> = Object.freeze({
  INVALID_ARGUMENT: "The arguments failed validation.",
  INVALID_PATTERN: "The glob pattern uses unsupported syntax.",
  INVALID_ENCODING: "The file is not valid UTF-8, or the supplied content is not canonical base64.",
  UNSUPPORTED_PATH: "A file-tool path is outside `/mnt/archil`. Shell commands are not restricted this way.",
  RESERVED_PATH: "The path is inside Archil's reserved `.archil` directory at the disk root.",
  IS_DIRECTORY: "A file operation was given a directory.",
  NOT_FOUND: "The path does not exist.",
  NOT_DIRECTORY: "A directory operation was given a file.",
  UNSUPPORTED_FILE_TYPE:
    "A symlink or special file the object API cannot read, or a path through a symlink in a parent directory.",
  SYMLINK_NOT_FOLLOWED:
    "The path runs through a symbolic link, which the file tools do not follow. The message names the link; the object API cannot read where it points.",
  FILE_TOO_LARGE:
    "The file or content exceeds 1 MiB for a write, edit or base64 read, or a text read asked for lines beyond the first 64 MiB. Nothing partial is returned or written.",
  FILE_CHANGED: "`expectedEtag` did not match the file's current ETag or content MD5. Nothing was written.",
  EDIT_NO_MATCH: "An edit's `oldText` does not occur; context has `editIndex` and `nearestLines`. Nothing was written.",
  EDIT_AMBIGUOUS: "An edit's `oldText` matches more than once; context has `matchLines`. Nothing was written.",
  EXECUTION_NOT_FOUND: "No retained execution has this handle. It may have been evicted.",
  STALE_HANDLE: "The handle was issued by a different server instance, for example before a restart.",
  OPERATION_CONFLICT: "The `operationId` was already used with different arguments.",
  WRITE_CONFLICT: "The `writeId` was already used with different input.",
  CURSOR_INVALID:
    "The cursor or continuation token was not issued for this execution or query, or the cursor is beyond the retained output. An output cursor error carries its own recovery: pass the Next cursor from the latest result for this execution, or use from (write_stdin: omit cursor).",
  CURSOR_EXPIRED: "The cursor points at output or listing state that is no longer retained.",
  STDIN_UNAVAILABLE: "The execution was started without `stdin` or `terminal`.",
  STDIN_CLOSED: "Standard input was already closed.",
  TERMINAL_EOF_UNSUPPORTED: "`closeStdin` was used on a terminal execution. Nothing from that write was sent.",
  CAPACITY_EXCEEDED: "The server is already running its maximum number of executions. Nothing was queued.",
  RESOURCE_UNAVAILABLE:
    "Archil or the account cannot provide what was requested right now, including a transient provider fault reported while starting a command (such as an internal server error or an unreachable VM). Also returned by any tool when the server's background Archil checks failed in a way a retry may fix; the next call runs them again.",
  PROVIDER_REJECTED:
    "Archil refused the request, for example because of permissions, region, image or size. Only a known refusal is reported this way; an unrecognized provider error at start is treated as an unknown outcome instead. Also returned by every tool when the server's Archil checks found a rejected key, an unknown disk or denied object access; restart the server after fixing its configuration.",
  DELEGATION_CONFLICT:
    "Another client holds an exclusive checkout or conflicting delegation over the path, so a file write or checkout could not proceed. A checkout may also have timed out waiting for the holder during `exec_command`; the command did not run.",
  FILE_OPERATION_TIMEOUT: "A file operation ran out of its 30-second budget before completing. Nothing was changed.",
  WRITE_NOT_APPLIED:
    "A file write failed and a verification read confirmed that it did not land, or it could not be resent within the remaining budget.",
  OUTCOME_UNKNOWN:
    "A change was sent but its result could not be confirmed. It may or may not have happened. A file write reaches this only when reading the file back cannot tell the sent content apart from another state.",
});

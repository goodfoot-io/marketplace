# Reading results and errors

This page is for anyone writing an agent or client against `archil-mcp`. It explains what each tool returns, how to follow a long-running command, how retries and retention work, and what each error code means. Tool parameters are in the [tool reference](../README.md#tools). Server settings are in [configuration.md](configuration.md).

## Contents

- [How results arrive](#how-results-arrive)
- [Execution records](#execution-records)
- [Cleanup and durability](#cleanup-and-durability)
- [Following output](#following-output)
- [Sending input](#sending-input)
- [Listing executions](#listing-executions)
- [File results](#file-results)
- [Path rules](#path-rules)
- [Retries and retention](#retries-and-retention)
- [Errors](#errors)
- [Example call sequences](#example-call-sequences)

## How results arrive

Every tool returns one JSON object in MCP `structuredContent`. The same JSON appears in a single text content block, so clients that only show text still see the whole result. Its `resultKind` field tells you which shape you have: `execution`, `input`, `listing`, `file`, `files` or `error`.

`isError: true` is set only when the tool call itself failed: bad arguments, an unknown handle, a refused capability or a failed file operation. A command that exits with a nonzero status is not an error. You get a normal execution record with that `exitCode`. An execution that was accepted but could not start also comes back as a normal record, with `status: "failedToStart"`, so you keep its handle.

Execution results are compact unless you pass `verbose: true`; see [Execution records](#execution-records). The server never pushes output. To see new output you call `read_process` again. A response over the 16 MiB stdio limit is replaced with a `RESOURCE_UNAVAILABLE` error.

**Result size hints.** Each tool that returns output, file content or listings (`exec_command`, `read_process`, `write_stdin`, `terminate_process`, `read_file`, `edit_file`, `list_files` and `glob`) carries `_meta["anthropic/maxResultSizeChars"]` in `tools/list`: the size of the largest page it can be asked for, capped at 500,000 characters. Claude Code keeps a result up to that size in the conversation instead of saving it to a file. Default pages are much smaller: a text page of `read_file` stays under about 40,000 characters, a size other clients also keep whole.

## Execution records

`exec_command`, `read_process` and `terminate_process` all return an execution record, and `write_stdin` returns the same fields after its delivery result. By default the record is compact: it holds what you need to act on, in this order, with the output last.

| Field | When present | Meaning |
|---|---|---|
| `resultKind`, `executionId` | always | `"execution"` (`"input"` from `write_stdin`) and the handle for later calls |
| `replayed` | an `operationId` matched an existing execution | `true`; nothing new was started |
| `status`, `exitCode` | always | See [status](#status). `exitCode` is null until the command exits, and after a stop. |
| `stopRequested`, `stopReason` | a stop was requested or happened | As in the full record below |
| `timeoutReached` | the deadline has passed | `true` |
| `startError` | the command never ran | `{code, message}`. See [Start errors](#start-errors). |
| `exitReason` | `status` is `unknown`, or `exitCode` is `-1` | Why the outcome is unknown, or that a signal ended the command |
| `stdinOpen` | the execution was started with `stdin` or `terminal` | Whether input can still be sent |
| `elapsedSeconds` | always | Seconds from acceptance to the command's end, or to now while it runs |
| `cleanup`, `durability` | not the expected outcome | `{status, detail}`, shown while cleanup is in progress or unconfirmed, and while durability is pending after the command ended, unverified or failed. A confirmed or not-required cleanup and confirmed durability are left out. |
| `outputLoss` | output was discarded | See [Following output](#following-output) |
| `totalOutputBytes` | always | Bytes of output retained so far, so a first page can be told from the whole |
| `skippedBytes` | a read of the end of the output | Retained bytes before the page |
| `hasMoreOutput`, `nextCursor` | always | Whether more output is already retained after this page, and where to continue |
| `output` | always | `{stream, data}` entries; consecutive output on one stream is one entry |

A compact record is final when `status` is `exited`, `failedToStart` or `unknown`, `hasMoreOutput` is false, and it shows no cleanup or durability step still `inProgress` or `pending`.

Pass `verbose: true` to any of the four tools for the full record below. `list_processes` reports the same fields, without the output page.

| Field | Meaning |
|---|---|
| `resultKind` | `"execution"` |
| `executionId` | The handle for later calls (`exe-…`). It belongs to this server process; another instance answers `STALE_HANDLE`. |
| `operationId` | Your `operationId`, or one the server generated (`op-…`) |
| `serverInstanceId` | This server process (`srv-…`) |
| `accepted`, `replayed` | `accepted` is always true on a record. `replayed` is true when an `operationId` matched an existing execution instead of starting a new one. |
| `status` | `starting`, `running`, `exited`, `failedToStart` or `unknown`. See [status](#status). |
| `label`, `commandSummary` | Your label, and the first line of the command, cut to 160 characters |
| `cwd`, `resources` | The resolved working directory and the requested `{vcpuCount, memSizeMib}` |
| `createdAt`, `startedAt`, `exitedAt`, `deadlineAt` | ISO 8601 times. Ones that have not happened yet are null. |
| `timeoutSeconds`, `timeoutReached` | The time budget, and whether the deadline has passed. A command can briefly show `timeoutReached: true` while still `running`, until the stop is observed. |
| `stopRequested` | The reason a stop has been requested (`user`, `timeout` or `shutdown`), or `null`. It is set as soon as the request is recorded, before `stopReason` confirms the stop. |
| `stopReason` | `null`, `user` (terminated), `timeout`, `shutdown` (server stopping) or `interrupted` (the outcome stream was lost, or Archil cancelled the command without a request from this server) |
| `exitCode` | The command's exit status as Archil reported it, or null. It is never made up from a cancellation or transport error. Archil reports `-1` when a signal ended the command, such as Ctrl-C sent to a terminal, and does not say which signal; the flush barrier then did not run, so `durability` is `unverified`. |
| `signal` | Always null; Archil does not report signals |
| `exitReason` | Archil's reason the command ended, or why its outcome is unknown, or that a signal ended it (`exitCode` `-1`), or null |
| `startError` | `{code, message}` when the command never ran. See [Start errors](#start-errors). |
| `stdinOpen`, `terminal` | Whether input can still be sent, and whether a terminal is attached. |
| `elapsedSeconds` | Seconds from acceptance to the command's end, or to now while it runs |
| `stateVersion` | A counter that increases on every state change. Pass it back as `knownStateVersion` to wait for the next change. |
| `output`, cursors, `outputBytes`, `totalOutputBytes`, `skippedBytes`, `hasMoreOutput`, `outputClosed`, `outputLoss`, `invalidUtf8Observed` | The output page. See [Following output](#following-output). |
| `effectiveWaitSeconds` | The longest this call could wait, after the server's cap. It is not how long the command has run. |
| `cleanup`, `durability` | `{status, detail}`. See [Cleanup and durability](#cleanup-and-durability). |
| `completionConfirmed` | The command has ended, its output is closed, and cleanup is confirmed or not required |
| `observationComplete` | Completion is confirmed and this page reaches the end of the retained output |
| `retention` | `{targetSeconds, expiresAt, expired}`. `expiresAt` is set once the execution completes. |

### Status

```text
starting ──► running ──► exited
    │            │
    └──► failedToStart
    └──────────────────► unknown
```

| Status | Meaning |
|---|---|
| `starting` | Accepted. The environment is being prepared, or the command was submitted. |
| `running` | Archil reported that the command started |
| `exited` | The command ended. Check `exitCode`, `stopReason` and `timeoutReached`. This status alone says nothing about cleanup or durability. |
| `failedToStart` | The command never ran. `startError` says why. |
| `unknown` | The server lost track of the outcome, for example when submission failed without a clear answer. It does not resubmit. Check the disk before running the command again. |

### Start errors

| `startError.code` | Cause |
|---|---|
| `BOOTSTRAP_FAILED` | Setup inside the guest failed. Causes: the working directory does not exist, the tools directory cannot be prepared, or the image lacks `bash`, `cat` or `env`. The message says which. |
| `DEADLINE_EXCEEDED` | The time budget ran out before the command could start |
| `CANCELLED` | `terminate_process` or shutdown stopped it before it started |
| `PROVIDER_REJECTED` | Archil refused the request (size, image, quota or permissions), or the sandbox did not match what was requested |
| `RESOURCE_UNAVAILABLE` | Archil could not provide capacity |
| `OUTCOME_UNKNOWN` | The start request had no clear answer |

## Cleanup and durability

`cleanup` describes the compute environment:

| Status | Meaning |
|---|---|
| `notRequired` | Serverless execution, or no environment was created. Archil retires serverless environments itself. |
| `notRequested` | A dedicated sandbox is being prepared or is active |
| `inProgress` | The sandbox is being stopped and deleted |
| `confirmed` | The server saw the sandbox stopped and deleted |
| `unverified` | Deletion could not be confirmed. The execution keeps its concurrency slot, and the server retries every 30 seconds and on its next start. |

`durability` describes whether the command's writes to `/mnt/archil` are known to be committed:

| Status | Meaning |
|---|---|
| `pending` | Not yet known |
| `confirmed` | **Serverless:** Archil reported the command completed and its stderr does not end with Archil's commit-failure notice. Archil commits a finished serverless command's writes before it returns the result, so this rests on Archil's documented guarantee; the server makes no check of its own. **Dedicated:** the sandbox stopped cleanly before it was deleted. |
| `unverified` | No such evidence, for example because the command was stopped or timed out, the sandbox did not stop cleanly, or a failed command's stderr reached Archil's 4 MiB limit, which would hide the notice. Writes may still have landed; check the files you need. |
| `failed` | **Serverless:** stderr ends with `archil: command output may not have been durably committed`, which Archil prints when committing the command's writes failed; the command then exits nonzero. Some of its writes may be missing. |
| `notApplicable` | The command never ran |

A stopped or timed-out command reports `durability: "unverified"` even after a clean stop, because the command itself may have been interrupted mid-write. A serverless command's result arrives as soon as Archil returns it: no flush or extra request follows the command.

**Stopping.** `terminate_process` stops any running execution, and so do shutdown and, for a budget over 300 seconds, the deadline. The stop is abrupt: the command gets no signal it could handle. A serverless execution is stopped by closing its connection, after which Archil sends no exit status, so the record shows `status: "exited"`, `exitCode: null`, the `stopReason`, and `exitReason: "The command and its environment were stopped on request."` If the stop itself could not be sent, the record becomes `unknown` instead. A stop requested while the command is still starting is applied as soon as Archil has started it.

## Following output

Output is kept on the machine running the server: up to 256 MiB per execution and 2 GiB in total. Each page carries the fields below; the compact record has `output` as `{stream, data}` entries, `nextCursor`, `hasMoreOutput`, `totalOutputBytes`, `skippedBytes` and `outputLoss` (when not null), and `verbose: true` adds the rest.

| Field | Meaning |
|---|---|
| `output` | Events `{sequence, offset, stream, data}` in the order the server received them. `stream` is `stdout`, `stderr` or `terminal`. `offset` counts bytes from the start of the execution's output. |
| `readFromCursor` | Where this page starts |
| `nextCursor` | Pass this as `cursor` to read on |
| `earliestCursor` | The earliest position still retained |
| `latestCursor` | The end of the retained output so far |
| `outputBytes`, `hasMoreOutput` | Bytes in this page, and whether more are already retained after it |
| `totalOutputBytes` | Bytes of output retained so far |
| `skippedBytes` | For a read of the end of the output, the retained bytes before the page |
| `outputClosed` | No more output can arrive |
| `outputLoss` | Null, or `{reason, droppedBytes, exact}`. `reason` is `transcriptLimit`, `globalLimit`, `spoolWriteFailed` or `reclaimed`. |
| `invalidUtf8Observed` | Some output bytes were not valid UTF-8 and were shown as replacement characters |

**Reading:**
- Reading does not consume output. Any cursor can be read again, and calling without a cursor starts from the earliest retained byte.
- `from: "end"` on `read_process` or `terminate_process` reads the last `maxOutputBytes` of retained output instead, starting at the first line that begins inside that window (or at a character boundary when there is none). Failures and summaries are usually there, so read the end first when `hasMoreOutput` is true. `nextCursor` then points at the end, and `skippedBytes` counts the bytes before the page. It cannot be combined with `cursor`.
- `terminate_process` reads the end of the output by default, since a caller stopping a command has usually seen the rest; `from: "start"` or a `cursor` reads from there instead.
- A page holds up to `maxOutputBytes` bytes: 24 KiB by default, at most 64 KiB, and at most 256 events. The default keeps a page of ordinary text, once JSON-escaped, well under the roughly 40,000 characters that MCP clients keep in the conversation: Claude Code moves a larger result into a file, and Codex truncates around 10,000 tokens.
- Pages never split a multi-byte UTF-8 character.

**Terminal output.** For an execution started with `terminal: true`, pages leave out ANSI escape sequences (colour, cursor movement, window titles and the like) and show each line as it ends up after carriage-return redraws, so a progress bar appears once, at its last state. An escape sequence cut off by the end of a page is left for the next page. Pass `raw: true` for the bytes as received. Cursors, `outputBytes` and `totalOutputBytes` always count the raw bytes, and output without a terminal is never changed.

**Order between stdout and stderr.** Archil buffers each stream and delivers it in separate chunks, so output written to stdout and stderr in quick succession can arrive out of order: `echo out1; echo err1 >&2; echo out2` may show `err1` first. Output spaced out in time keeps its order, and no bytes are lost either way; `sequence` records the order the server received the chunks, not the order the command wrote them. When the exact interleaving matters, merge the streams inside the command with `2>&1`. A terminal execution has a single `terminal` stream, so this does not apply to it.

**Waiting.** `read_process` waits up to `waitSeconds` (default 10, at most 50, or the server's `--max-wait-seconds` if that is lower) and returns early when any of these happens:
- new output arrives and then stays quiet for about a second, or fills the page
- while the command is starting or running, the state changes past `knownStateVersion`, or past the version at the call's start if you omit it
- the execution reaches its final state

Collecting until the output goes quiet means one read returns a whole burst of output, not just its first line. Output that had already gone quiet before the call is returned at once.

Once a command has ended, its cleanup and durability pass through several steps. A read does not return for each of them: it returns when both are final, so one read after the last output normally reports the complete result.

`exec_command` waits up to 10 seconds for the command to finish. That wait is not cut short at a deadline shorter than 10 seconds, so a command that overruns a small `timeoutSeconds` is reported as stopped by the timeout in the first response. With `stdin` or `terminal` set it waits only about a second, collecting the program's first output, so you can answer a prompt straight away.

A wait that times out, or an MCP request cancellation, ends only the wait, never the command.

**Expired cursors.** If old output was discarded, a cursor before `earliestCursor` returns `CURSOR_EXPIRED` with a `restartCursor` and the `outputLoss` details. A cursor from another execution or server returns `CURSOR_INVALID` with a `restartCursor`.

## Sending input

`write_stdin` works only for executions started with `stdin: true` or `terminal: true`. `data` is text, sent as UTF-8 exactly as given: control characters can be written as JSON string escapes, such as `"\u0003"` for Ctrl-C and `"\u0004"` for Ctrl-D. With `encoding: "base64"` it is raw bytes instead, for bytes that are not valid UTF-8 or a client that strips control characters from strings (`Aw==` is Ctrl-C, `BA==` is Ctrl-D).

Once the input is handed off, the call waits as `read_process` does, up to `waitSeconds` (1 by default), and returns the output that follows, so one call covers one exchange with an interactive program. Without `cursor` the page starts where the output stood when the input was accepted; pass the previous `nextCursor` to include output you have not read yet. It returns `resultKind: "input"` with `executionId`, `writeId`, `deliveryStatus`, `replayed: true` for a repeated `writeId`, and `detail` when the input was not handed off, followed by the compact execution fields. With `verbose: true` it returns `accepted`, `replayed`, `bytesAccepted`, `closeStdin`, `deliveryStatus` and `detail`, followed by the full execution record.

| `deliveryStatus` | Meaning |
|---|---|
| `queued` | Accepted. It is held until the command starts, or was not yet handed over when the call returned; calls wait up to 5 seconds. |
| `handedOff` | Archil's input stream accepted the bytes, and the EOF if `closeStdin` was set. Whether the program read them shows up in its output. |
| `failed` | The execution ended before the input could be delivered |
| `indeterminate` | Delivery could not be confirmed. The server does not resend it. |

**Limits:**
- Each write is up to 64 KiB.
- Input queued before a command starts is limited to 256 KiB per execution and 4 MiB in total; past that the call returns `CAPACITY_EXCEEDED`.
- `closeStdin: true` sends EOF after the data; later writes return `STDIN_CLOSED`.
- A terminal cannot be closed this way (`TERMINAL_EOF_UNSUPPORTED`, and nothing is sent). Send the program's own control characters instead, such as `\u0004` for Ctrl-D, or use `terminate_process`.
- Commands run with pagers set to `cat`, Git credential prompts off, `DEBIAN_FRONTEND=noninteractive` and progress bars off, so most programs do not stop to wait for input they will never get. See the [tool reference](../README.md#tools) for the full list; `env` replaces any of them.
- Terminals are 80×24 and turn line endings into `\r\n`.

## Listing executions

`list_processes` returns `resultKind: "listing"` with the fields below. `workspaceRoot`, `defaults`, `capabilities` and `limits` are included only with `includeServerInfo: true`.

Each entry in `executions`, and the `execution` of an operation lookup, is compact by default: `executionId`, `label` when one was given, `commandSummary` (the command's first line, cut at 160 characters, with ` …` when the command has more lines), then the state fields of a compact execution result, from `status` to `totalOutputBytes` (see [Execution records](#execution-records)): `stopRequested`, `stopReason`, `timeoutReached`, `startError` and `exitReason` only when they apply, `stdinOpen` only for an execution started with input, and `cleanup` and `durability` only when they are not the expected outcome. Entries carry no output and no cursor; read one with `read_process`. With `verbose: true` each entry is the full record a verbose `read_process` returns, without its output page.

| Field | Meaning |
|---|---|
| `serverInstanceId`, `workspaceRoot` | This server process, and `/mnt/archil` |
| `defaults` | The working directory, tools directory, vCPUs, memory, time budget and image the server applies |
| `capabilities` | Input and terminal support (80×24), and `tools`: whether `bash`, `npm`, `uv` and `cargo` are `available`, `unavailable` or `unverified` in the image. For a custom image, `bash` becomes `available` once a command completes; `npm`, `uv` and `cargo` are observed only by commands over 300 seconds, which run in a dedicated sandbox. |
| `limits` | Concurrency (maximum and currently active), wait caps, command, environment, output (default and maximum page), input and file limits, and retention |
| `executions` | Execution entries without output, oldest first. Active and uncleaned executions are always listed; completed ones only with `includeCompleted: true`. |
| `operation` | With `operationId`: `{operationId, status, execution}`. `status` is `found`, `notFound`, or `expired` if the record was retained and later discarded. |
| `continuationToken` | Present when more summaries remain. Pass it back with the same `includeCompleted` and `limit`. |

Listing never creates compute.

## File results

The file tools talk to the disk's object API directly. They never start compute, and every path they return is absolute under `/mnt/archil`.

- **`read_file`** with `encoding: "utf8"` (the default) returns a page of lines: `resultKind: "file"`, `path`, `encoding`, `content`, `sizeBytes`, `etag`, `lastModified`, `startLine`, `endLine`, `totalLines`, `truncated` and `nextOffset`.
  - `offset` is the first line (from 1) and `limit` the most lines (default 2,000). A page also ends before its content would add more than 36,000 characters to the JSON result, escapes included, so a default page with its envelope stays under about 40,000 characters.
  - `truncated: true` means more lines follow `endLine`; call again with `offset: nextOffset`. An `offset` past the end returns empty `content` with `endLine` one less than `startLine`.
  - `totalLines` is the file's line count, or null when the read stopped before the end of a file over 1 MiB. Lines end at `\n`; a final line without one still counts. Line endings are returned exactly as stored, so a CRLF file keeps its `\r`.
  - `lineNumbers: true` prefixes each line with its number and a tab. The prefixes are not part of the file, so leave them out of `edit_file`'s `oldText`.
  - A single line too long for the page is cut at the budget and is the page's only line; `cutLine` then names it. Read the rest of such a line with a shell command.
  - Text pages work on files of any size: a large file is read only as far as the page needs. The page must start within the file's first 64 MiB, otherwise the result is `FILE_TOO_LARGE`. Only the returned lines must be valid UTF-8; an invalid one returns `INVALID_ENCODING` naming the line.
  - `sizeBytes` is null only if the service declared no size and the read stopped early.
- **`read_file`** with `encoding: "base64"` returns the whole file: `resultKind: "file"`, `path`, `encoding`, `content`, `sizeBytes`, `etag` and `lastModified`. It takes no line range. Files over 1 MiB return `FILE_TOO_LARGE` with no partial content.
- **`write_file`** returns `resultKind: "file"`, `path`, `sizeBytes`, `mode` and `etag`. It does not echo the content.
  - Missing parent directories are created.
  - The file, and any directories the write creates, are owned by root, or by the user and group set with `--file-uid` and `--file-gid` (see [configuration](configuration.md#file-owner)). Replacing a file resets its owner to that user.
  - `mode` defaults to 420 (octal 0644).
  - Content is limited to 1 MiB after decoding.
  - Base64 must be canonical: padded, with no stray bits.
  - UTF-8 content must not contain unpaired surrogates.
  - A write is sent once and never retried. If its outcome is unclear, the result is `OUTCOME_UNKNOWN`; check the file before writing again.
- **`edit_file`** returns `resultKind: "file"`, `path`, `sizeBytes`, `mode`, `etag`, `replacements` (the number of replaced occurrences) and `changedLines`, the changed line ranges `[first, last]` in the new file (at most 50).
  - The server reads the file, applies the edits in order in memory and writes the result with one PUT, sent once and never retried. The file must be valid UTF-8 and at most 1 MiB before and after the edit.
  - `oldText` is matched exactly, with no whitespace, line-ending or Unicode normalization. It must occur once unless `replaceAll` is set. A miss returns `EDIT_NO_MATCH` with `editIndex` and `nearestLines` (up to eight numbered lines near the closest match of oldText's first line, compared without whitespace, or null), and says when only whitespace or CRLF line endings differ. Several matches return `EDIT_AMBIGUOUS` with `editIndex`, `matchCount` and `matchLines`. Either way nothing is written.
  - `expectedEtag` is compared with the ETag of the content being edited; a difference returns `FILE_CHANGED` with the current `etag`. Archil's object API rejects `If-Match` on writes (HTTP 501), so the check and the write cannot be one atomic step: a write that lands between this tool's read and its write, a fraction of a second, is overwritten.
  - The object API reports neither a file's permissions nor its owner, and a PUT resets both. The edited file is owned by root, or by the configured file owner, and gets `mode`. Without `mode`, a file whose edited text begins with `#!` is written as 493 (octal 0755) and any other as 420 (octal 0644); pass `mode: 493` to keep an executable that is not a script executable.
- **`stat_file`** returns `resultKind: "file"`, `path`, `kind`, `sizeBytes`, `etag` and `lastModified`, plus `contentType` for files.
  - `kind` is `file` or `directory`.
  - A directory has `sizeBytes: null` and `etag: null`.
- **`list_files`** returns `resultKind: "files"`, `path`, `recursive`, `entries` and `continuationToken`, and `excluded` when exclusions left something out of the page.
  - Each entry has `path`, `kind`, `sizeBytes` and `lastModified`. Use `stat_file` or `read_file` for an ETag.
  - An immediate listing includes subdirectories; a recursive listing returns only files, whose paths imply the directories.
  - Hidden entries are included.
  - An empty existing directory returns no entries. A missing one returns `NOT_FOUND`, and a file returns `NOT_DIRECTORY`.
- **`glob`** returns `resultKind: "files"`, `directory`, `pattern`, `paths`, `scannedEntries`, `scanLimitReached` and `continuationToken`, and `excluded` when exclusions left something out of the page.
  - One call examines up to 10,000 entries. When it stops there, `scanLimitReached` is true and the continuation token resumes the scan. A page can therefore have zero matches and still have more to scan.

**Exclusions.** A recursive `list_files` and `glob` leave out every directory whose name is in `exclude`, at any depth below the searched directory. The default is `[".git", "node_modules"]`; `[]` includes everything. A name may use `*`, `?`, character classes and braces within one name, such as `*.egg-info`; a name with a slash is `INVALID_ARGUMENT`. `glob` still searches directories that the pattern's literal leading part names, so `node_modules/react/**/*.js` searches that package (but not a `node_modules` nested inside it). An immediate listing ignores `exclude` and lists excluded directories like any other.

The object API lists keys flat and ignores `start-after`. When a scan meets the first key inside an excluded directory, it stops that listing and continues with one-level listings of the directories around it, so an excluded subtree costs a few small requests and its contents are never listed. Excluded keys do not count toward `scannedEntries`. The `excluded` field is `{count, directories}`: how many excluded directories the page skipped and the first 20 of their paths, so an absent file there is not mistaken for a missing one. A continuation token is bound to the `exclude` list as to every other argument.

**Paging and timing:**
- Listing pages hold up to `limit` entries (default 200, at most 1,000) and also stop before the response gets too large. Pass `continuationToken` back with the same arguments to continue; changing them returns `CURSOR_INVALID`.
- Listings reflect the disk as it changes, so entries added or removed during paging may or may not appear.
- Each file-tool call has a 30-second budget across all its requests. Reads are retried up to three times on transient failures. A read that runs out of time returns `FILE_OPERATION_TIMEOUT`, or a partial page with a continuation token for list and glob.

**Writes and running commands.** Writes a command makes to `/mnt/archil` are visible to the file tools as soon as the command has ended. A `write_file` or `edit_file` on a file that a running command still has open for writing succeeds and replaces the file; the command's later writes through its open descriptor never reach the new file. In testing they were either silently lost or failed with an I/O error, so stop such a command first, or make the change with a shell command instead. Archil documents a `409 Conflict` for a conflicting write delegation, which the tools report as `DELEGATION_CONFLICT`, but it has not been observed in these cases.

**Unsupported entries.** Symlinks, FIFOs and other special files return `UNSUPPORTED_FILE_TYPE` on read and stat. Use a shell command to inspect them.

## Path rules

These rules apply to the file tools. Shell commands can reach any path in the guest.

**Resolving paths:**
- Relative paths resolve from `/mnt/archil`, regardless of any execution's `cwd`.
- Absolute paths must be `/mnt/archil` or below it. `/mnt/archil-other`, `/etc` and the like return `UNSUPPORTED_PATH`.
- `.` and repeated slashes are collapsed. `..` is allowed only while it stays at or below `/mnt/archil`; climbing above it returns `UNSUPPORTED_PATH`.
- Spaces and Unicode are kept as they are. NUL returns `INVALID_ARGUMENT`. There is no URL decoding and no shell expansion.

**Writing:**
- `read_file`, `write_file` and `edit_file` need a file path. The root, a directory, or a path ending in `/` returns `IS_DIRECTORY`.
- Only `.archil` directly under the disk root is reserved; writing there returns `RESERVED_PATH`. A `.archil` folder deeper down is an ordinary name.

**Glob patterns:**

| Syntax | Matches |
|---|---|
| `*` | Any characters within one path segment |
| `**` | Any number of segments; it must be a whole segment |
| `?` | One character |
| `[a-z]`, `[!a-z]`, `[^a-z]` | Character classes with ranges and negation; never `/` |
| `{a,b}` | Alternatives, which can be nested, up to 256 after expansion. `{1..3}` is literal, not a sequence. |
| `\x` | A literal character |

Hidden files match like any others. Patterns are limited to 4,096 UTF-8 bytes. A leading `!`, extglob (`@(…)`, `+(…)` and the like), POSIX classes (`[:alpha:]`) and `..` segments are rejected with `INVALID_PATTERN` or `UNSUPPORTED_PATH`. An absolute pattern under `/mnt/archil` works only with the default `directory` of `.`.

## Retries and retention

**Starting a command safely.** Pass an `operationId` to `exec_command`. If the reply is lost, call again with the same `operationId` and the same arguments: you get the original execution with `replayed: true`, and nothing new runs. The same `operationId` with different arguments returns `OPERATION_CONFLICT`. The arguments compared are the command, working directory, environment, size, time budget, input and terminal. `label`, `maxOutputBytes`, `raw` and `verbose` are not compared.

**Sending input safely.** Pass a `writeId` to `write_stdin`. Repeating it with the same data and `closeStdin` returns the original delivery result; different input returns `WRITE_CONFLICT`. The last 256 settled `writeId`s per execution are remembered.

**Retention:**
- Active and uncleaned executions are always kept.
- Up to 64 completed executions are kept as well, each for up to 24 hours. After that a record and its output are discarded, and its `executionId` returns `EXECUTION_NOT_FOUND`.
- Under output pressure, the oldest completed executions' output can be discarded first, which shows as `outputLoss.reason: "reclaimed"`.
- `list_processes` with an `operationId` reports `expired` for the last 1,024 discarded operations.
- A missing record never proves that a command did not run.

**Continuation tokens:**
- `list_files` and `glob` together keep at most 128 tokens and 64 MiB of state. A token unused for 15 minutes expires, and the least recently used is evicted first. A token that is gone returns `CURSOR_EXPIRED`; repeat the query without it.
- `list_processes` keeps its own last 4,096 tokens.
- All handles, cursors and tokens are signed for one server process and stop working after a restart.

## Errors

A failed call returns `isError: true` and `{resultKind: "error", error: {code, message, recovery}, ...context}`. `message` explains what happened, and `recovery` says what to do next. Context fields such as `executionId`, `observation` or `restartCursor` are included when they help. An `OPERATION_CONFLICT` carries `accepted: false`: the earlier execution stands and nothing new was started. Credentials never appear in errors. An unexpected internal failure is reported as `OUTCOME_UNKNOWN`.

Each code and its default recovery text:

<!-- BEGIN GENERATED: errors (yarn run docs) -->

| Code | Meaning | Default recovery advice |
|---|---|---|
| `INVALID_ARGUMENT` | The arguments failed validation. Nothing was started or changed. | Correct the arguments and call again. Nothing was changed. |
| `INVALID_PATTERN` | The glob pattern uses unsupported syntax. | Use *, **, ?, character classes and brace alternatives only. |
| `INVALID_ENCODING` | The file is not valid UTF-8, or the supplied content is not canonical base64. | Request or supply the content with encoding base64. |
| `UNSUPPORTED_PATH` | A file-tool path is outside `/mnt/archil`. Shell commands are not restricted this way. | Use a path within /mnt/archil, or run a shell command to reach an execution-local path. |
| `RESERVED_PATH` | The path is inside Archil's reserved `.archil` directory at the disk root. | Choose a path outside the reserved .archil namespace. |
| `IS_DIRECTORY` | A file operation was given a directory. | Address a file path, or use list_files for a directory. |
| `NOT_FOUND` | The path does not exist. | Check the path with list_files or glob. |
| `NOT_DIRECTORY` | A directory operation was given a file. | Address a directory path, or use read_file or stat_file for a file. |
| `UNSUPPORTED_FILE_TYPE` | The path is a symlink or another special file that the object API cannot read. | Run a shell command to inspect symlinks and special files. |
| `FILE_TOO_LARGE` | The file or content exceeds 1 MiB for a write, an edit or a base64 read, or a text read asked for lines beyond the first 64 MiB. Nothing partial is returned or written. | Use a shell command to read or produce a selected excerpt. |
| `FILE_CHANGED` | `edit_file` was given an `expectedEtag` and the file's current ETag differs: it changed since it was read. Nothing was written. | Read the file again and redo the edit against its current content. Nothing was written. |
| `EDIT_NO_MATCH` | An `edit_file` edit's `oldText` does not occur in the file. The error names the edit (`editIndex`) and quotes the nearest lines (`nearestLines`). Nothing was written. | Read the lines around the reported position and copy oldText exactly, including whitespace and line endings. Nothing was written. |
| `EDIT_AMBIGUOUS` | An `edit_file` edit's `oldText` occurs more than once and `replaceAll` was not set. The error lists the lines where it occurs (`matchLines`). Nothing was written. | Add surrounding lines to oldText so it matches once, or set replaceAll to change every occurrence. Nothing was written. |
| `EXECUTION_NOT_FOUND` | No retained execution has this handle. It may have been evicted. | Use list_processes to find retained executions. Do not restart the command automatically. |
| `STALE_HANDLE` | The handle was issued by a different server instance, for example before a restart. | This handle belongs to a different server instance. Use list_processes on this instance. |
| `OPERATION_CONFLICT` | The `operationId` was already used with different arguments. | Use a new operationId for different execution arguments. |
| `WRITE_CONFLICT` | The `writeId` was already used with different input. | Use a new writeId for different input. |
| `CURSOR_INVALID` | The cursor or continuation token was not issued for this execution or query. | Use a cursor returned for this execution by this server instance. |
| `CURSOR_EXPIRED` | The cursor points at output or listing state that is no longer retained. | Continue from the restart cursor; earlier output is no longer retained. |
| `STDIN_UNAVAILABLE` | The execution was started without `stdin` or `terminal`. | Start the command with stdin or terminal set to true to send input. |
| `STDIN_CLOSED` | Standard input was already closed. | Standard input is closed; observe the execution with read_process. |
| `TERMINAL_EOF_UNSUPPORTED` | `closeStdin` was used on a terminal execution. Nothing from that write was sent. | Send the program's own terminal control characters, or use terminate_process. |
| `CAPACITY_EXCEEDED` | The server is already running its maximum number of executions. Nothing was queued. | Wait for an active execution to finish, then retry. |
| `RESOURCE_UNAVAILABLE` | Archil or the account cannot provide what was requested right now. Also returned by any tool when the server's background Archil checks failed in a way a retry may fix; the next call runs them again. | Check the account, region, image and requested size, then retry. |
| `PROVIDER_REJECTED` | Archil refused the request, for example because of permissions, region, image or size. Also returned by every tool when the server's Archil checks found a rejected key, an unknown disk or denied object access; restart the server after fixing its configuration. | Check the account permissions, region, image and requested size. |
| `DELEGATION_CONFLICT` | A mounted client holds the path, so the object API cannot change it now. | A mounted client holds a delegation on this path. Retry after that command releases it, or use a shell command in the execution that holds it. |
| `FILE_OPERATION_TIMEOUT` | A read-only file operation ran out of its 30-second budget. Nothing was changed. | Nothing was changed. Retry the call, narrow the path or pattern, or continue with the continuation token if one was returned. |
| `OUTCOME_UNKNOWN` | A change was sent but its result could not be confirmed. It may or may not have happened. | Inspect the current state before retrying; do not assume the mutation was or was not applied. |

<!-- END GENERATED: errors -->

## Example call sequences

These are illustrative: identifiers, cursors and timestamps are shortened, and most fields are omitted.

**A short command that finishes in the first call:**

```json
→ exec_command {"command": "npm test", "operationId": "ci-run-1"}
← {"resultKind": "execution", "executionId": "exe-…", "status": "exited", "exitCode": 0,
   "elapsedSeconds": 4.2, "totalOutputBytes": 812, "hasMoreOutput": false, "nextCursor": "c1",
   "output": [{"stream": "stdout", "data": "…"}]}
```

**A failing build with long output, read from the end:**

```json
→ exec_command {"command": "make"}
← {"status": "exited", "exitCode": 2, "totalOutputBytes": 310442, "hasMoreOutput": true, "output": [{"data": "…"}]}
→ read_process {"executionId": "exe-…", "from": "end"}
← {"status": "exited", "exitCode": 2, "skippedBytes": 286013, "hasMoreOutput": false,
   "output": [{"stream": "stderr", "data": "…error: undefined reference to `main'\n"}]}
```

**A long command, followed with cursors and then stopped:**

```json
→ exec_command {"command": "./train.sh", "timeoutSeconds": 3600}
← {"executionId": "exe-…", "status": "running", "nextCursor": "c1"}
→ read_process {"executionId": "exe-…", "cursor": "c1", "waitSeconds": 50}
← {"status": "running", "output": [{"data": "epoch 1 …"}], "nextCursor": "c2"}
→ terminate_process {"executionId": "exe-…", "cursor": "c2", "waitSeconds": 20}
← {"status": "exited", "exitCode": null, "stopRequested": "user", "stopReason": "user",
   "durability": {"status": "unverified", "detail": "…"}, "output": [{"data": "epoch 2 …"}]}
```

**An interactive program over stdin:**

```json
→ exec_command {"command": "python3 -i", "stdin": true}
← {"executionId": "exe-…", "status": "running", "stdinOpen": true, "output": [{"stream": "stderr", "data": "Python 3.12 …\n>>> "}]}
→ write_stdin {"executionId": "exe-…", "data": "print(6*7)\n", "writeId": "w1"}
← {"resultKind": "input", "writeId": "w1", "deliveryStatus": "handedOff", "status": "running",
   "output": [{"stream": "stdout", "data": "42\n"}, {"stream": "stderr", "data": ">>> "}]}
→ write_stdin {"executionId": "exe-…", "closeStdin": true, "writeId": "w2"}
← {"resultKind": "input", "deliveryStatus": "handedOff", "status": "exited", "exitCode": 0, "output": []}
```

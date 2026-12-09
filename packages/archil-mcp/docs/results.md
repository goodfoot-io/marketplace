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

The server never pushes output. To see new output you call `read_process` again. A response over the 16 MiB stdio limit is replaced with a `RESOURCE_UNAVAILABLE` error.

## Execution records

`exec_command`, `read_process` and `terminate_process` all return an execution record. The same summary fields, without the output page, appear in `list_processes`.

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
| `stopReason` | `null`, `user` (terminated), `timeout`, `shutdown` (server stopping) or `interrupted` (the outcome stream was lost) |
| `exitCode` | The command's exit status as Archil reported it, or null. It is never made up from a cancellation or transport error. |
| `signal` | Always null; Archil does not report signals |
| `exitReason` | Archil's reason the command ended, or why its outcome is unknown, or null |
| `startError` | `{code, message}` when the command never ran. See [Start errors](#start-errors). |
| `stdinOpen`, `terminal`, `canCancel` | Whether input can still be sent, whether a terminal is attached, and whether `terminate_process` can stop it. Only dedicated sandboxes can be cancelled. |
| `stateVersion` | A counter that increases on every state change. Pass it back as `knownStateVersion` to wait for the next change. |
| `output`, cursors, `outputBytes`, `hasMoreOutput`, `outputClosed`, `outputLoss`, `invalidUtf8Observed` | The output page. See [Following output](#following-output). |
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
| `confirmed` | **Serverless:** after the command, the guest ran `sync -f` on the disk and wrote a marker file, and the server read that marker back through the object API. **Dedicated:** the sandbox stopped cleanly before it was deleted. |
| `unverified` | No such evidence, for example because the command was stopped, timed out, or the marker was not seen. Writes may still have landed; check the files you need. |
| `notApplicable` | The command never ran |

A stopped or timed-out command reports `durability: "unverified"` even after a clean stop, because the command itself may have been interrupted mid-write.

## Following output

Output is kept on the machine running the server: up to 256 MiB per execution and 2 GiB in total. Each page carries:

| Field | Meaning |
|---|---|
| `output` | Events `{sequence, offset, stream, data}` in the order the server received them. `stream` is `stdout`, `stderr` or `terminal`. `offset` counts bytes from the start of the execution's output. |
| `readFromCursor` | Where this page starts |
| `nextCursor` | Pass this as `cursor` to read on |
| `earliestCursor` | The earliest position still retained |
| `latestCursor` | The end of the retained output so far |
| `outputBytes`, `hasMoreOutput` | Bytes in this page, and whether more are already retained after it |
| `outputClosed` | No more output can arrive |
| `outputLoss` | Null, or `{reason, droppedBytes, exact}`. `reason` is `transcriptLimit`, `globalLimit`, `spoolWriteFailed` or `reclaimed`. |
| `invalidUtf8Observed` | Some output bytes were not valid UTF-8 and were shown as replacement characters |

**Reading:**
- Reading does not consume output. Any cursor can be read again, and calling without a cursor starts from the earliest retained byte.
- A page holds up to `maxOutputBytes` bytes: 32 KiB by default, at most 64 KiB, and at most 256 events.
- Pages never split a multi-byte UTF-8 character.

**Order between stdout and stderr.** Archil buffers each stream and delivers it in separate chunks, so output written to stdout and stderr in quick succession can arrive out of order: `echo out1; echo err1 >&2; echo out2` may show `err1` first. Output spaced out in time keeps its order, and no bytes are lost either way; `sequence` records the order the server received the chunks, not the order the command wrote them. When the exact interleaving matters, merge the streams inside the command with `2>&1`. A terminal execution has a single `terminal` stream, so this does not apply to it.

**Waiting.** `read_process` waits up to `waitSeconds` (default 10, capped by the server's `--max-wait-seconds`) and returns early when any of these happens:
- new output arrives
- the state changes past `knownStateVersion`, or past the version at the call's start if you omit it
- the execution finishes

A wait that times out, or an MCP request cancellation, ends only the wait, never the command.

**Expired cursors.** If old output was discarded, a cursor before `earliestCursor` returns `CURSOR_EXPIRED` with a `restartCursor` and the `outputLoss` details. A cursor from another execution or server returns `CURSOR_INVALID` with a `restartCursor`.

## Sending input

`write_stdin` works only for executions started with `stdin: true` or `terminal: true`. It returns `resultKind: "input"` with `executionId`, `writeId`, `accepted`, `replayed`, `bytesAccepted`, `closeStdin`, `deliveryStatus` and `detail`.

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
- Terminals are 80×24 and turn line endings into `\r\n`.

## Listing executions

`list_processes` returns `resultKind: "listing"` with:

| Field | Meaning |
|---|---|
| `serverInstanceId`, `workspaceRoot` | This server process, and `/mnt/archil` |
| `defaults` | The working directory, tools directory, vCPUs, memory, time budget and image the server applies |
| `capabilities` | Input and terminal support (80×24), when cancellation is available, and `tools`: whether `bash`, `npm`, `uv` and `cargo` are `available`, `unavailable` or `unverified` in the image |
| `limits` | Concurrency (maximum and currently active), wait caps, command, environment, output, input and file limits, and retention |
| `executions` | Execution summaries without output, oldest first. Active and uncleaned executions are always listed; completed ones only with `includeCompleted: true`. |
| `operation` | With `operationId`: `{operationId, status, execution}`. `status` is `found`, `notFound`, or `expired` if the record was retained and later discarded. |
| `continuationToken` | Present when more summaries remain. Pass it back with the same `includeCompleted` and `limit`. |

Listing never creates compute.

## File results

The file tools talk to the disk's object API directly. They never start compute, and every path they return is absolute under `/mnt/archil`.

- **`read_file`** returns `resultKind: "file"`, `path`, `encoding`, `content`, `sizeBytes`, `etag` and `lastModified`.
  - With `encoding: "utf8"` (the default), content that is not valid UTF-8 returns `INVALID_ENCODING`; read it again with `base64`.
  - Files over 1 MiB return `FILE_TOO_LARGE` with no partial content.
- **`write_file`** returns `resultKind: "file"`, `path`, `sizeBytes`, `mode` and `etag`. It does not echo the content.
  - Missing parent directories are created.
  - `mode` defaults to 420 (octal 0644).
  - Content is limited to 1 MiB after decoding.
  - Base64 must be canonical: padded, with no stray bits.
  - UTF-8 content must not contain unpaired surrogates.
  - A write is sent once and never retried. If its outcome is unclear, the result is `OUTCOME_UNKNOWN`; check the file before writing again.
- **`stat_file`** returns `resultKind: "file"`, `path`, `kind`, `sizeBytes`, `etag` and `lastModified`, plus `contentType` for objects.
  - `kind` is `object` for a stored file, or `directory`.
  - A directory has `sizeBytes: null`.
- **`list_files`** returns `resultKind: "files"`, `path`, `recursive`, `entries` and `continuationToken`.
  - Each entry has `path`, `kind`, `sizeBytes`, `etag` and `lastModified`.
  - An immediate listing includes subdirectories; a recursive listing returns only objects.
  - Hidden entries are included.
  - An empty existing directory returns no entries. A missing one returns `NOT_FOUND`, and a file returns `NOT_DIRECTORY`.
- **`glob`** returns `resultKind: "files"`, `directory`, `pattern`, `paths`, `scannedEntries`, `scanLimitReached` and `continuationToken`.
  - One call examines up to 10,000 entries. When it stops there, `scanLimitReached` is true and the continuation token resumes the scan. A page can therefore have zero matches and still have more to scan.

**Paging and timing:**
- Listing pages hold up to `limit` entries (default and maximum 1,000) and also stop before the response gets too large. Pass `continuationToken` back with the same arguments to continue; changing them returns `CURSOR_INVALID`.
- Listings reflect the disk as it changes, so entries added or removed during paging may or may not appear.
- Each file-tool call has a 30-second budget across all its requests. Reads are retried up to three times on transient failures. A read that runs out of time returns `FILE_OPERATION_TIMEOUT`, or a partial page with a continuation token for list and glob.

**Unsupported entries.** Symlinks, FIFOs and other special files return `UNSUPPORTED_FILE_TYPE` on read and stat. Use a shell command to inspect them.

## Path rules

These rules apply to the file tools. Shell commands can reach any path in the guest.

**Resolving paths:**
- Relative paths resolve from `/mnt/archil`, regardless of any execution's `cwd`.
- Absolute paths must be `/mnt/archil` or below it. `/mnt/archil-other`, `/etc` and the like return `UNSUPPORTED_PATH`.
- `.` and repeated slashes are collapsed. `..` is allowed only while it stays at or below `/mnt/archil`; climbing above it returns `UNSUPPORTED_PATH`.
- Spaces and Unicode are kept as they are. NUL returns `INVALID_ARGUMENT`. There is no URL decoding and no shell expansion.

**Writing:**
- `read_file` and `write_file` need a file path. The root, a directory, or a path ending in `/` returns `IS_DIRECTORY`.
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

**Starting a command safely.** Pass an `operationId` to `exec_command`. If the reply is lost, call again with the same `operationId` and the same arguments: you get the original execution with `replayed: true`, and nothing new runs. The same `operationId` with different arguments returns `OPERATION_CONFLICT`. The arguments compared are the command, working directory, environment, size, time budget, input, terminal, cancellable and label. `maxOutputBytes` is not compared.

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

A failed call returns `isError: true` and `{resultKind: "error", error: {code, message, recovery}, ...context}`. `message` explains what happened, and `recovery` says what to do next. Context fields such as `executionId`, `accepted`, `observation` or `restartCursor` are included when they help. Credentials never appear in errors. An unexpected internal failure is reported as `OUTCOME_UNKNOWN`.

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
| `FILE_TOO_LARGE` | The file or content exceeds 1 MiB. Nothing partial is returned or written. | Use a shell command to read or produce a selected excerpt. |
| `EXECUTION_NOT_FOUND` | No retained execution has this handle. It may have been evicted. | Use list_processes to find retained executions. Do not restart the command automatically. |
| `STALE_HANDLE` | The handle was issued by a different server instance, for example before a restart. | This handle belongs to a different server instance. Use list_processes on this instance. |
| `OPERATION_CONFLICT` | The `operationId` was already used with different arguments. | Use a new operationId for different execution arguments. |
| `WRITE_CONFLICT` | The `writeId` was already used with different input. | Use a new writeId for different input. |
| `CURSOR_INVALID` | The cursor or continuation token was not issued for this execution or query. | Use a cursor returned for this execution by this server instance. |
| `CURSOR_EXPIRED` | The cursor points at output or listing state that is no longer retained. | Continue from the restart cursor; earlier output is no longer retained. |
| `STDIN_UNAVAILABLE` | The execution was started without `stdin` or `terminal`. | Start the command with stdin or terminal set to true to send input. |
| `STDIN_CLOSED` | Standard input was already closed. | Standard input is closed; observe the execution with read_process. |
| `TERMINAL_EOF_UNSUPPORTED` | `closeStdin` was used on a terminal execution. Nothing from that write was sent. | Send the program's own terminal control characters, or use terminate_process. |
| `CANCELLATION_UNSUPPORTED` | The active execution is serverless and cannot be stopped. It continues to its deadline. | Use read_process to observe it. Set cancellable to true when starting future work that must support cancellation. |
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
   "output": [{"sequence": 0, "offset": 0, "stream": "stdout", "data": "…"}],
   "hasMoreOutput": false, "cleanup": {"status": "notRequired"},
   "durability": {"status": "confirmed"}, "completionConfirmed": true, "observationComplete": true}
```

**A long command, followed with cursors and then stopped:**

```json
→ exec_command {"command": "./train.sh", "timeoutSeconds": 3600}
← {"executionId": "exe-…", "status": "running", "canCancel": true, "nextCursor": "c1", "stateVersion": 3}
→ read_process {"executionId": "exe-…", "cursor": "c1", "waitSeconds": 20, "knownStateVersion": 3}
← {"status": "running", "output": [{"data": "epoch 1 …"}], "nextCursor": "c2", "stateVersion": 4}
→ terminate_process {"executionId": "exe-…", "waitSeconds": 20}
← {"status": "exited", "stopReason": "user", "exitCode": null,
   "cleanup": {"status": "confirmed"}, "durability": {"status": "unverified"}}
```

**An interactive program over stdin:**

```json
→ exec_command {"command": "python3 -i", "stdin": true}
← {"executionId": "exe-…", "status": "starting", "stdinOpen": true}
→ write_stdin {"executionId": "exe-…", "data": "print(6*7)\n", "writeId": "w1"}
← {"resultKind": "input", "deliveryStatus": "handedOff"}
→ write_stdin {"executionId": "exe-…", "closeStdin": true, "writeId": "w2"}
→ read_process {"executionId": "exe-…", "waitSeconds": 20}
← {"status": "exited", "exitCode": 0, "output": [{"stream": "stdout", "data": "42\n"}]}
```

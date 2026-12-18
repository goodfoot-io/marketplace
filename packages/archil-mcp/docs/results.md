# Reading results and errors

This page is for anyone writing an agent or client against `archil-mcp`. It explains the plain-text results each tool returns, how to follow a long-running command, how retries and retention work, and what each error code means. Tool parameters are in the [tool reference](../README.md#tools). Server settings are in [configuration.md](configuration.md).

## Contents

- [How results arrive](#how-results-arrive)
- [Execution results](#execution-results)
- [Handles](#handles)
- [Lost connections and restarts](#lost-connections-and-restarts)
- [Checkout paths](#checkout-paths)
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

Every tool returns one plain-text block in MCP `content[0].text`. Results do not include `structuredContent` and are not JSON. Codex wraps the text with its `Wall time: …` header and `Output:` line before the model sees it; other clients show the text as returned. A result starts with the handle or resource it concerns and groups related facts on natural lines:

- `exec_command`, `read_process` and `terminate_process` start with a handle line, `Execution <id> … is the handle for this run; …`, which gives the next call or says the result is final. A status line, a `Run:` line on the first result for a run, a `Shown:` line when output was left out, any warnings and output follow.
- `write_stdin` starts with the same handle line and an `Input <writeId> …` line, followed by the same state and output lines.
- `list_processes` prints `Executions on this server instance (<srv>): …`, or `Operation <id>: …` for a lookup, after optional `Workspace root:`, `Contract:`, `Defaults:`, `Capabilities:` and `Limits:` lines.
- `read_file`, `write_file`, `edit_file` and `stat_file` print a line describing the file, followed by metadata lines and, for reads, `Content:` and the raw file content.
- `list_files` and `glob` print a heading, one item per line, any `Excluded …` notice, and continuation information.
- Errors print `Error CODE: message`, then `Recovery: …` and any context lines.

`isError: true` is set only when the tool call itself failed: bad arguments, an unknown handle, a refused capability or a failed file operation. A command that exits with a nonzero status is not an error. You get a normal plain-text execution result with `Exited with code N`. An execution that was accepted but could not start also comes back as a normal result (`Failed to start: CODE — message`), so you keep its execution ID.

Execution results are compact unless you pass `verbose: true`; see [Execution results](#execution-results). The server never pushes output. To see new output you call `read_process` again. A response over the 16 MiB stdio limit is replaced with a `RESOURCE_UNAVAILABLE` error.

**Result byte budget.** Every tool result is sized so its rendered plain text stays within `resultBytes` UTF-8 bytes (default 40,000 bytes; set `--result-bytes` or `resultBytes` to match a client's limit). This is below Codex's roughly 48,000-byte result truncation threshold, and because the budget measures the plain text the model actually receives — without JSON quoting or escaping overhead — no result data is cut. Large output, file content and listings are paged losslessly with cursors or continuation tokens; nothing is truncated inside a page. A result that cannot be paged to fit the budget fails closed with `RESOURCE_UNAVAILABLE` instead of exceeding it. `list_processes` with `includeServerInfo` prints the active value on its `Limits:` line. See [Result size](configuration.md#result-size) for the setting.

**Result size hints.** Each tool that returns output, file content or listings (`exec_command`, `read_process`, `write_stdin`, `terminate_process`, `read_file`, `edit_file`, `list_files`, `glob` and `grep`) carries `_meta["anthropic/maxResultSizeChars"]` in `tools/list`: the size of the largest page it can be asked for, capped at 500,000 characters. Claude Code keeps a result up to that size in the conversation instead of saving it to a file; Codex ignores this hint.

### Tasks

A client that declares the MCP Tasks extension (protocol 2026-07-28, for example through `TasksClientExtension` in `@modelcontextprotocol/client`) can get a task back from `exec_command` instead of a result. Everything else is unchanged: other tools, and every call from a client without tasks or from a 2025-era session, answer inline as described above.

- **When.** `exec_command` returns a task when the command is still running at the end of its wait (`waitSeconds`, 10 by default) and has neither `stdin` nor `terminal` set. A command that ends within the wait, or whose outcome is already unknown, answers inline. While 64 tasks are outstanding, a further command answers inline too.
- **Identity.** The task ID is the execution ID. `read_process`, `list_processes` and `terminate_process` accept it, and replaying the `operationId` while the command runs returns the same task. Task requests take the exact ID only: a label or ID suffix is not a task ID.
- **Status.** While the command runs, `tasks/get` reports `working` with the compact status line as its `statusMessage` (`Starting for 1.2s`, `Running for 42.0s; quiet for 31.2s`, `Still starting after 31.0s`). A running task's status message says how long the command has been quiet, or `no output yet`. It never contains the command. `pollIntervalMs` suggests polling every 2 seconds at first, growing with the task's age to a twentieth of it and at most 30 seconds, and never more than a quarter of the 10-minute retention window.
- **Result.** Once the command has ended and its cleanup has finished, or has stopped short of confirmation (a deletion that could not be confirmed, for example), the task is `completed`. That verdict does not change afterwards, even if a later cleanup retry succeeds. Its result is exactly the text `read_process` with `until: "exit"` and `waitSeconds: 0` returns at that moment, without waiting, using the call's `maxOutputBytes`, `raw` and `verbose`, plus the `Run:` line, because a task client never sees the first `exec_command` result. A non-zero exit, a failed start and an unknown outcome are `completed` too, with `isError` set exactly when the tool would set it. `failed` is never used: it is reserved for a request that failed as a request.
- **Cancel.** `tasks/cancel` stops the command as `terminate_process` does and answers at once. The task stays `working` until the stop is confirmed, then ends `cancelled` with `Stopped on request after …`. If the command had already ended, ended on its own before the stop took effect, or was stopped but its cleanup could not be confirmed, the task ends `completed`. Either way the output stays readable with `read_process`.
- **After a restart.** An execution another server instance ran, found by its exact ID in the persisted registry, answers `tasks/get` as `working` while that instance is alive and still runs it, and otherwise as `completed`, with exactly the text `read_process` gives for that record (status only; see [Lost connections and restarts](#lost-connections-and-restarts)). `tasks/cancel` on it is acknowledged and stops nothing: the task keeps its status.
- **Not found.** An ID that this server never bound to a task and the registry does not hold, and a task whose record has been discarded, answer `tasks/get` and `tasks/cancel` with `-32602` ("Task not found"), never a guessed status. See [Retries and retention](#retries-and-retention) for how long a task is kept.
- **Progress.** A call that returns a task sends no more progress notifications; follow the task instead.

## Execution results

`exec_command`, `read_process` and `terminate_process` return the same compact plain-text report. `write_stdin` adds an input line after the first line.

```text
Execution exe-1a2b-0123456789abcdef (label: build) is the handle for this run; next: read_process executionId=exe-1a2b-0123456789abcdef cursor=AQEAAAAA… (until: "exit" waits for the end)
Running for 42.0s; waited 10.0s; quiet for 31.2s (output redirected to a file is not shown here: read it with read_file)
Run: 2 vCPU, 4096 MiB; operationId op-5f1c9e2a7b3d4c10
Output:
…
```

**Handle line.** The first line is `Execution <id>`, then ` (label: <label>)` when the command was given a label (a label is one line of text: control characters and line breaks are rejected with `INVALID_ARGUMENT`), then ` (replayed)` for a replayed `operationId` (nothing new was started), then ` is the handle for this run; ` and exactly one of:

| Ending | When |
|---|---|
| `next: read_process executionId=<id> cursor=<cursor> (until: "exit" waits for the end)` | The command is starting or running. |
| `next: read_process executionId=<id> cursor=<cursor> (until: "exit" waits for the final state)` | The command has ended, but cleanup or durability is still settling. |
| `final result; the rest: read_process executionId=<id> cursor=<cursor>` | Nothing about the run will change, and output after this page is unread. |
| `final result; nothing after this page` | Nothing about the run will change, and nothing after this page is unread. A read of the end can still leave earlier bytes out; the `Shown:` line names them. |

The cursor appears only on this line. Pass it as `cursor` to continue exactly where the page ended.

**Status line.** The next line is a grouped state line. Its leading phrase depends on the execution:

| State | Leading phrase |
|---|---|
| starting | `Starting for <elapsed>` |
| starting at 30 seconds or more | `Still starting after <elapsed>` |
| running | `Running for <elapsed>` |
| exited with a code | `Exited with code <n> in <elapsed>` |
| exited with 128+N, a signal Bash names | `Exited with code <n> in <elapsed>: Killed by SIG<NAME> (signal <N>), reported as exit code <n>` |
| exited by a signal Archil does not name | `Ended by signal (exit code -1) after <elapsed>: <reason>` |
| stopped by request | `Stopped on request after <elapsed>` |
| stopped by timeout | `Stopped on timeout after <elapsed>` |
| stopped by server shutdown | `Stopped by server shutdown after <elapsed>` |
| stopped unexpectedly | `Stopped unexpectedly after <elapsed>` |
| failed to start | `Failed to start: <CODE> — <message>; the command did not run` |
| outcome unknown | `Outcome unknown after <elapsed>: <reason>; the command may have run — look it up with list_processes operationId=<op> before running it again` (a `list_processes` entry, being that lookup, ends at `may have run`) |

A status of 129 to 159 is Bash's report of signal 1 to 31, named from the Linux numbering when the signal ends a process by default. SIGCHLD, SIGCONT, SIGSTOP, SIGTSTP, SIGTTIN, SIGTTOU, SIGURG and SIGWINCH do not, so 145 to 151 and 156 stay ordinary exit codes with no reason. `141` (SIGPIPE) adds `: a pipeline stage wrote after its reader, such as head, closed, and pipefail makes that the pipeline's status`. A stop on timeout, request or shutdown keeps its stop phrase and names no signal. For exit code -1 the reason is `A signal ended the command, and Archil reports this as exit code -1 without naming the signal`. When the command's text holds `kill`, `pkill` or `killall` as a whole word, even as an argument such as `xargs kill`, either reason except SIGPIPE's ends with ` (the command ran kill, pkill or killall, which may have stopped its own shell)`. A signal reason holds no semicolon and no closing period, so the state facts that follow it after `; ` stay separable.

A still-running or still-starting execution reports no exit code. A running execution adds `waited <w>`, how long this call waited before answering, and `quiet for <q>`, how long since its last output, or `no output yet`; either is followed by `(output redirected to a file is not shown here: read it with read_file)`, since a command that writes only to a file looks quiet here. Additional state facts follow on the same line, separated by `; `, only when they apply:

- `last contact <s> ago` for an unknown outcome: how long since the server last heard from the command. The elapsed time in `Outcome unknown after <elapsed>` stops at that last contact (its last output, its start, or an acknowledged stop or input), so it never counts time nobody observed. A run lost well before its deadline is not reported as having reached it.
- `from an earlier server instance, no output kept` or `from another live server instance, no output kept` for a record read from the persisted registry; see [Lost connections and restarts](#lost-connections-and-restarts).
- `timeout reached`.
- `stop requested: <reason> (<delivery>)` when no stop reason is confirmed yet. The delivery says whether the stop reached the command: `delivered` (Archil accepted the kill, or the environment was retired), `not delivered: no live connection to the command` (the connection was already lost, or the record belongs to an earlier server instance), `not delivered: another live server instance runs it, and only that instance can stop it`, or `sending it failed`. A stop still being sent is not shown.
- `stdin open` or `stdin closed` (for a running execution started with input).

**Run line.** The first result a caller gets for a run, the inline `exec_command` result (first or replayed) and a completed task's result, carries `Run: <v> vCPU, <m> MiB; operationId <op>`: the resources the run got and the `operationId` to look it up or replay it with. Every `list_processes` entry carries it too. Later `read_process`, `write_stdin` and `terminate_process` results leave it out.

**Window line.** When the page leaves output out, a `Shown:` line says which bytes it holds and how to read the rest. Positions are byte offsets from the command's first output byte:

```text
Shown: bytes 0–18432 of 32275, then the last 6144 bytes (26131–32275) after the "[… 7699 bytes not shown …]" marker; rest: the call on line 1; end: read_process executionId=<id> from: "end"
Shown: bytes 0–24576 of 98304; 73728 bytes after are unread; rest: the call on line 1; end: read_process executionId=<id> from: "end"
Shown: bytes 30000–30412 of 30412; the 30000 earlier bytes are not shown (from: "start" reads them)
Shown: bytes 1060000–1073152 of 1073152; the 11424 earlier retained bytes are not shown (from: "start" reads them); output before byte 1048576 was dropped (see Output loss)
```

- `the <n> earlier bytes are not shown (from: "start" reads them)` appears for a read of the end of output, and for a read without a position, which returns only new output. A cursor read that continues past byte 0 has skipped nothing and does not say it.
- `output before byte <n> was dropped (see Output loss)` appears once retained output was discarded; the earlier-bytes count then says `retained`.
- `<n> bytes after are unread; rest: the call on line 1; end: read_process executionId=<id> from: "end"` appears when output follows the page. When the cursor continues from a result that carried the end of the output as its tail, the count adds `(the last <m> of them were shown as an earlier result's tail)`.

**End of the output.** The first look at an ended run's output carries the end of the output when the whole page cannot hold it, since summaries and errors are usually there. A first look is a page from the earliest retained byte (the `exec_command` result, or `read_process` with `from: "start"`), or a read with a cursor that no tail has been shown on the way to, such as a `read_process` with the cursor and `until: "exit"` that waits for the exit. Whether a tail was shown travels in the cursor itself: a cursor from a result that carried a tail, and every cursor continuing from it, says so, while a cursor from a result without one (a running result, a `write_stdin` result, a verbose result, or a page the result budget left too small for a tail) does not. Two callers reading with the same cursor therefore both get the tail. The head page is shortened by up to a quarter (at most 8 KiB), and the end of the output follows it after a marker line, `[… <n> bytes not shown …]`. The marker always starts on its own line: when the head page does not end with a newline, one is added and the marker reads `[… <n> bytes not shown; line break added …]`. The `Shown:` line names the marker by its exact text, so it cannot be mistaken for command output. The tail starts at a whole line and never overlaps the head. The cursor on the first line still continues from the end of the head page, so reading the rest returns the tail's bytes again once. Cursor pages continuing from a result that carried a tail, reads of the end, `write_stdin` results and pages too small for a 256-byte tail never carry one.

**Warnings.** Warnings and stop details appear on their own lines:

- `Cleanup <status>: <detail>` while cleanup is in progress, unrequested, unverified or failed.
- `Durability <status>: <detail> — <action>` while durability is pending after the command ended, unverified or failed; see [Cleanup and durability](#cleanup-and-durability) for the actions.
- `Checkout: <paths> — <hold>` for an execution that requested `checkoutPaths`; see [Checkout paths](#checkout-paths) for the hold states.
- `Output loss: [~]<n> bytes dropped (<reason>)` when output was discarded; `~` marks an approximate count.

Output follows an `Output:` line as raw text. A single stream appears without a label; when stdout, stderr and terminal output are interleaved, each run of one stream starts with a `[stdout]`, `[stderr]` or `[terminal]` label. Empty output omits the `Output:` line.

`write_stdin` adds another line after the handle line:

- `Input <writeId> handed off; still running (0.7s elapsed), stdin open` while the execution continues. The elapsed part is present for a running or starting execution.
- A repeated `writeId` adds `(replayed)`.
- A non-running result continues with the state phrase, such as `Input w1 handed off; exited with code 0 in 0.3s`.
- A delivery that was not handed off prints its status and detail, such as `Input w2 failed: <detail>; …`, or `Input w3 delivery indeterminate: <detail>; …`.

Pass `verbose: true` to any of the four tools for labeled lines covering the full record. Verbose output uses these labels:

| Line | Meaning |
|---|---|
| `Execution: <id> (replayed)` | The handle (`exe-…`) and whether an `operationId` matched an existing execution. A later server instance over the same state directory still finds it by ID; see [Handles](#handles). |
| `Record: operation <id>; server <id>` | Your `operationId` (or one the server generated, `op-…`) and this server process (`srv-…`). |
| `Command: <summary> (label: <label>)` | The first line of the command, cut to 160 characters, and your label when given. Absent for a record from another server instance. |
| `CWD: <path>` | The resolved working directory. Absent for a record from another server instance. |
| `Resources: <n> vCPU, <n> MiB, timeout <n>s` | The requested resources and time budget. Absent for a record from another server instance. |
| `Times: accepted …; started …; exited …; deadline …` | ISO 8601 times; a step that has not happened prints `not yet`. |
| `Status: …` | The same grouped state phrase as compact results, including a stop reason, signal reason or unknown outcome when present. |
| `Exit reason: <reason>` | Why the command ended, when it is not already part of the status phrase: the status phrase carries the reason of an unknown outcome and of an exit code reported without a stop, such as a named signal or -1. |
| `Start error: <CODE> — <message>` | A start failure if the status phrase did not already carry it. |
| `Flags: …` | Present facts only: `terminal output`, `output closed`, `completion confirmed`, `invalid UTF-8 observed`. |
| `Cleanup <status>: <detail>` | Cleanup state and detail (always present in verbose results). See [Cleanup and durability](#cleanup-and-durability). |
| `Durability <status>: <detail>` | Durability state and detail (always present in verbose results), with the same action as compact results for `unverified` and `failed`; `pending` says `read again with the next cursor on the latest Page: line`. |
| `Checkout: <paths> — <hold>` | Present when the execution requested `checkoutPaths`: the canonical paths and whether Archil confirms them released. Paths beyond about 1,024 characters are counted rather than named (`<first paths> and <n> more paths`); the first is always named, and the `checkout` field lists them all. See [Checkout paths](#checkout-paths). |
| `Output loss: [~]<n> bytes dropped (<reason>)` | Present only when output was discarded. |
| `Retention: <n>s; expires <time>` | The retention target, expiry once completed, and `expired` if it has expired. |
| `Page: …` | Total and page bytes, the read-from, next, earliest and latest cursors, skipped or unread bytes when nonzero, `wait up to <n>s` when nonzero, and `observation complete` when true. |
| `Output:` / `event <n>, <stream>, sequence <n>, byte offset <n>:` / data | The output page as ordered events, or `Output: none`. |

### Status

```text
starting ──► running ──► exited
    │            │
    └──► failedToStart
    └──────────────────► unknown
```

| Status | Meaning |
|---|---|
| `starting` | Accepted. The environment is being prepared, or the command was submitted. Once a start has taken 30 seconds, the result says `Still starting after …`: Archil has not confirmed the start. |
| `running` | Archil reported that the command started |
| `exited` | The command ended. Check the exit code or stop wording, and any timeout or stop-request fact. This state alone says nothing about cleanup or durability. |
| `failedToStart` | The command never ran. The `Failed to start` line says why and that the command did not run. |
| `unknown` | The server lost track of the outcome, for example when submission failed without a clear answer or the connection to the command was lost. It does not resubmit and never guesses an exit. It becomes `exited` only on evidence: the exit-status file the command left (see [Lost connections and restarts](#lost-connections-and-restarts)). The result says the command may have run and names the `list_processes` lookup by `operationId`. When you set the `operationId`, it then says to call `exec_command` with the same `operationId` and arguments to rejoin the run rather than start a second one. When the server generated it, the result says no `operationId` was set, so running the command again starts a second command: check its side effects on the disk first. The structured result carries this as `operationIdSet` (true when you set the `operationId`, false when the server generated it); it is a field of the `unknown` result, not of an error. A record read from another server instance keeps the neutral lookup wording. |

### Start errors

| Start error code | Cause |
|---|---|
| `BOOTSTRAP_FAILED` | Setup inside the guest failed. Causes: the working directory does not exist, the tools directory cannot be prepared, the image lacks `bash`, `cat` or `env`, or the guest checkout CLI could not check out or check in a requested path. The message says which. |
| `NOT_FOUND` | A requested `checkoutPaths` entry does not exist on the disk. The command was not started. The message names the path as you spelled it and says to create it in an earlier call, and `startError.missingCheckoutPath` carries it. |
| `INVALID_ARGUMENT` | The `checkoutPaths` argument was invalid, or Archil could not initialize the serverless mount with the requested checkouts (for example because a path is missing). The command was not started. Archil names no path, so the server checks the disk itself and names the requested path that does not exist, as you spelled it, with `startError.missingCheckoutPath` and the advice to create it in an earlier call (for example `write_file` on a file inside it, or a command without that checkout) and start again. If several are missing it names the first and counts the rest; if every path exists it says Archil named none; a path it could not check is named for `stat_file`, never claimed missing. Archil's own text ends the message as `Archil said: …`. |
| `DELEGATION_CONFLICT` | A requested `checkoutPaths` entry, or a path beneath it, stayed held by another client past the acquisition wait (`checkoutWaitSeconds`, 5 by default). The message names the blocked path as you spelled it and who holds the overlapping checkout: each execution it can identify with its ID, label, status and time in that status (marked `started through this server` for this instance's own), and every other holder counted as `another client`. It offers only actions a tool performs: retry later, a longer `checkoutWaitSeconds`, other paths, and `terminate_process` for a running holder started through this server that is no longer needed. A holder that has ended or whose outcome is unknown gets "wait", because its release is still being confirmed. Archil's or the guest's raw text is kept in the `checkout.conflict` log event's `detail`. The command was not started. |
| `DEADLINE_EXCEEDED` | The time budget ran out before the command could start |
| `CANCELLED` | `terminate_process` or shutdown stopped it before it started |
| `PROVIDER_REJECTED` | Archil refused the request for a reason in the request (size, image, quota or permissions), or the sandbox did not match what was requested. Only a known refusal code is reported this way. |
| `RESOURCE_UNAVAILABLE` | Archil could not provide capacity or failed transiently before the command started, for example with an internal server error or an unreachable VM; submitting again may succeed. |
| `OUTCOME_UNKNOWN` | The start request had no clear answer, including a connection that closed before Archil confirmed the start. The command may have run, and an unrecognized provider error is reported this way rather than as a definite refusal. |

## Handles

`read_process`, `write_stdin` and `terminate_process` take an execution reference in `executionId`. They accept, in this order:

1. the exact execution ID, of this instance or one the persisted registry holds;
2. otherwise, an exact `label` among this instance's executions, or a unique ID suffix of at least 6 characters (any instance).

A reference that matches exactly one execution names it. One that matches more than one, including a label of one execution that is also the ID suffix of another, fails with `EXECUTION_AMBIGUOUS` and lists every candidate (ID, label, status and owning instance) as context; it never picks one, and nothing is read, sent or stopped. One that matches nothing fails with `EXECUTION_NOT_FOUND` and lists as candidates up to 5 executions whose ID or label is within two edits of it, such as a mistyped hex digit. When exactly one candidate is strictly nearest, the message asks `did you mean <id> ("<label>", <state>)?` and `suggestedExecutionId` carries that ID; the recovery says to retry with it if it is the execution you meant, and otherwise to use `list_processes`. When several are equally near, the message lists them all (`did you mean one of …`), sets no `suggestedExecutionId` and never picks. A candidate read from another server instance's registry is marked as run by another server instance, because this instance can neither read its output nor stop it. `STALE_HANDLE` is left for a full ID carrying another instance's tag that the registry does not hold either.

Labels are persisted in the state directory with the rest of the record and work as handles, so never put a secret in one. Task requests (`tasks/get`, `tasks/cancel`) take only the exact ID.

```text
→ read_process {"executionId": "exe-7f3a1c9e2b4d-001122339a8b7c6d"}
→ read_process {"executionId": "nightly-build"}
→ read_process {"executionId": "9a8b7c6d"}
```

## Lost connections and restarts

**Lost connection.** When the connection to a running command closes without an exit, the record becomes `unknown`. Its elapsed time stops at the last contact, and its state line says how long ago that was (`last contact <s> ago`). After the command ends, the bootstrap writes its exit status to `<toolsDir>/.archil-mcp/exit/<instance>/<execution>` on the disk (a temporary name, then a rename, holding only the exit code and end time). A dedicated execution whose connection was lost is stopped and deleted as usual; once its environment has stopped, the server reads the file at once. While the record is `unknown` and its deadline plus 60 seconds has not passed, the server looks for that file when the execution is read, stopped or listed, and every 30 seconds, at most once every 5 seconds per execution. If the file is there, the record becomes `exited` with its exit code; durability stays unverified, because the file says nothing about the commit. Without the file, the record stays `unknown` for good: the server never infers an exit from silence. A command Archil stopped because its connection closed leaves no file.

The file write is best effort and never changes the command's exit code, stdout or stderr; it fails silently when, for example, another execution's checkout covers the tools directory, and the bootstrap stops waiting for it after 5 seconds, as on a hung mount. The server deletes a file once it has read it, deletes it in the background after a normal exit, and sweeps files older than `retentionSeconds` once an hour.

**Restart.** Each server instance keeps a registry of its executions in the state directory (identities, label, `operationId`, route, status, exit code, stop reason, durability status and times; never the command, working directory, environment, input or output). A server adopts the registry of an instance whose process has exited, when it starts and again whenever it reads other instances' registries (at most every 2 seconds), so a server started while the previous one was still shutting down picks up its executions once it has exited:

- `list_processes` with `includeCompleted` and `operationId` lookups find those executions, and `read_process` reads one by ID or ID suffix;
- an execution the earlier instance stopped at shutdown reads `Stopped by server shutdown after …`;
- one it left starting or running, because its process died, reads `Outcome unknown after …: The server instance ended while it was running` unless its exit-status file settles it;
- the result says `from an earlier server instance, no output kept`, holds no output, and `Command:`, `CWD:`, `Resources:` and `Run:` lines are absent;
- a cursor from the earlier instance fails with `CURSOR_INVALID`, `write_stdin` with `STDIN_CLOSED`, and `terminate_process` says the stop was `not delivered`;
- whatever the earlier instance left pending is final: durability reads `unverified`, and each record counts as completed from its adoption for retention.

The records of another server instance that is still running and shares the directory are shown the same way, marked `from another live server instance`. They are read-only: this server never stops or changes them, and `terminate_process` answers that only that instance can stop the command. This server cannot wait on such a run, so its results offer no cursor and no `until: "exit"`: the first line reads `another live server instance has it: read_process executionId=<id> later shows its latest state`, and a pending durability says `the instance that ran it confirms it; read_process later shows its latest state`. A default `list_processes` does not count such a run in progress among the hidden completed executions. Registry records follow `retentionSeconds` and `completedRecords` like in-memory ones.

An instance counts as alive while a process has its PID and, on Linux, still has the start time its registry file records, so a PID reused by an unrelated process does not keep a registry from being adopted. The start time is trusted only from a `/proc` that belongs to the server's own PID namespace; one mounted from elsewhere, such as a host's `/proc` inside a container, describes other processes and is ignored. Without a usable `/proc`, a reused PID keeps the registry unadopted until that process exits too, and a running server's registry is never adopted.

## Checkout paths

`exec_command` accepts an optional `checkoutPaths` array of up to 16 existing paths, each up to 4,096 characters; an empty array is the same as omitting it. A checkout takes an Archil delegation over the path and acts as an exclusive write lock over its subtree for the life of the command:

- While an execution holds a checkout, another execution that tries to write beneath that path fails with a read-only file system (`EROFS`), and `write_file` or `edit_file` beneath it fails with `DELEGATION_CONFLICT`. An `EROFS` inside a command beneath another execution's checkout is therefore a checkout hold, not a read-only disk. A refused `write_file` or `edit_file` names the holder the same way a refused command start does, with Archil's raw text in the error's `detail` context line; if the holder lookup fails or takes over 3 seconds, the message says `another client` and the server logs `file.holders_unavailable` with the reason. Reads and writes outside the checked-out subtree are unaffected.
- Acquisition waits up to `checkoutWaitSeconds` (5 by default, at most 600) for another client's conflicting delegation to be released, so a command can queue behind another execution's checkout in one call. A parent cannot be checked out while another client holds a path beneath it; the conflict message names such paths. If a path cannot be acquired in that time or the checkout fails, the command does not run: the result is `Failed to start` with `DELEGATION_CONFLICT`, `NOT_FOUND`, `INVALID_ARGUMENT` or `BOOTSTRAP_FAILED`. Acquisition and startup count toward `timeoutSeconds`.
- A serverless execution (a budget of at most 1800 seconds) passes the paths to Archil's mount setup, which acquires them before the command starts and releases them when the command finishes normally.
- A dedicated sandbox (a longer budget) runs `archil checkout` for each path as root before the command, including when commands run as another account with `commandUser: file-owner`. If the guest lacks the Archil CLI or it has no `checkout` command, the bootstrap runs the documented installer once and retries; it does not install for conflicts, missing paths or permission failures. After the command finishes, including a non-zero exit, it runs `archil checkin` for every path it acquired. That check-in waits for writes beneath the path and releases the delegation.
- On a dedicated sandbox, one shared `checkoutWaitSeconds` budget applies to conflicts across all paths. Any paths already acquired are checked in before a failed acquisition returns, and the user command never starts.
- Cleanup after an abnormal end (forced stop, timeout, sandbox failure or server crash) or a failed guest check-in falls back to host-side delegation revocation. Revocation is a forced release and can lose unsent writes; a clean stop still flushes the workspace before revocation. A successful fallback keeps the command result and logs the original check-in failure.

**Release confirmation.** Every execution with checkout paths is checked against Archil's delegation listing when it ends, whatever the ending. Results show it on a `Checkout:` line, and the `checkout` field carries the paths and a `hold`:

| Hold | Line | Meaning |
|---|---|---|
| (none) | `Checkout: <paths>` | The execution is still starting. |
| `held` | `Checkout: <paths> — held` | The command is running and holds its paths. |
| `releasing` | `Checkout: <paths> — releasing (checking until <time>)` | The execution ended, or its outcome is unknown and the command may still be running, and the listing still shows its entries or could not be taken. The server checks again every 5 seconds until `<time>`: 20 minutes after the end, or for an unknown outcome or lost connection, 20 minutes after checking starts at the deadline plus 60 seconds. |
| `released` | `Checkout: <paths> — released` | A listing taken after any revocation shows none of the execution's entries, and nothing it cannot attribute blocks the paths. |
| `releaseUnconfirmed` | `Checkout: <paths> — release unconfirmed: <reason>` | Checking stopped at its deadline. The reason is either `still held: <path> (<state>, this execution)` or `(…, an unidentified client)`, or `the delegation listing was unavailable: <error>`. |

The first check runs before the ending's result is returned and is repeated twice 250 ms apart, so a release that lands just after the end usually shows `released` in that same result. This inline check never delays the result by more than 4 seconds (1 second plus one 3-second listing bound); whatever it has not settled by then continues on the 5-second checks. Each listing and each revocation is bounded at 3 seconds, and a revocation that does not answer counts as failed. A check that reaches its deadline becomes `releaseUnconfirmed` even if a call is still outstanding. A command whose outcome is unknown, or whose connection was lost, may still be running: checking starts 60 seconds after its deadline. Pending checks survive a restart: the next server start continues them until their deadline.

Only delegations the server can tie to the execution are revoked. These are orphaned entries matched by path (as before), any orphaned entry of a client the server observed holding the execution's paths while it ran, and every entry of the requesting client named in a definitive `DELEGATION_CONFLICT` start failure. An active entry of an unidentified client is never revoked. Once the execution's own client is known, an active entry of another client at the path is a later holder and does not keep the hold from being `released`. Neither does an entry the server attributes to another of its own executions, by the same rules as `includeCheckouts`. Without a known client, an active entry of an unidentified client at the path, or an orphaned entry whose path Archil did not resolve, keeps the hold `releasing`.

## Cleanup and durability

`cleanup` describes the compute environment and any checkout delegations; text results print its status words on a `Cleanup` line:

| Status | Meaning |
|---|---|
| `notRequired` (`not required`) | Serverless execution that ended on its own, or no environment was created. Archil retires serverless environments itself; for a checkout, the `Checkout:` line carries the release confirmation. |
| `notRequested` (`not requested`) | A dedicated sandbox is being prepared or is active |
| `inProgress` (`in progress`) | The sandbox is being stopped and deleted, or the delegation listing is being checked for the release of a serverless checkout that ended abnormally |
| `confirmed` | The server saw the sandbox stopped and deleted, and any checkout delegation was released by guest check-in or confirmed orphaned revocation. For a serverless checkout that ended abnormally: `The serverless execution ended abnormally (<reason>); Archil's delegation listing confirms its checkout released`, adding how many orphaned delegations were revoked. |
| `unverified` | Deletion or checkout delegation cleanup could not be confirmed. The execution keeps its concurrency slot, except an unknown serverless outcome, which frees its slot at least 60 seconds after its deadline. For a serverless checkout that ended abnormally (`<reason>` is `start_failure`, `stopped`, `abnormal_exit`, `commit_failed`, `outcome_unknown` or `abandoned`), the detail is either `…; its checkout is not confirmed released yet: still held: <path> (<state>, <holder>). Checking continues until <time>.` or, once checking stopped, `…; its checkout release is unconfirmed: <reason>.`, and confirmation moves it to `confirmed`. Dedicated cleanup is retried every 30 seconds and on the next start. |
| `failed` | Deletion failed; the server keeps retrying and reports the failure detail. |

`durability` describes whether the command's writes to `/mnt/archil` are known to be committed; text results print its status on a `Durability` line:

| Status | Meaning |
|---|---|
| `pending` | Not yet known |
| `confirmed` | **Serverless:** Archil reported the command completed and its stderr does not end with Archil's commit-failure notice. Archil commits a finished serverless command's writes before it returns the result, so this rests on Archil's documented guarantee; the server makes no check of its own. **Dedicated:** the sandbox stopped cleanly before it was deleted. |
| `unverified` | No such evidence, for example because the command was stopped or timed out, the sandbox did not stop cleanly, or a failed command's stderr reached Archil's 4 MiB limit, which would hide the notice. Writes may still have landed; check the files you need. |
| `failed` | **Serverless:** stderr ends with `archil: command output may not have been durably committed`, which Archil prints when committing the command's writes failed; the command then exits nonzero. Some of its writes may be missing. For a command without `checkoutPaths`, the detail adds `Archil lists write delegations on <paths> held by another client; list_processes includeCheckouts shows them.` when Archil then lists write delegations that no execution of this server accounts for. The disk root is left out of that list. When it is the only such entry, the detail says instead `Archil lists only the implicit delegation a writing mount takes on the disk root[, held by this server's running executions]; it does not block writes beneath it.` |
| `notApplicable` (`not applicable`) | The command never ran |

Results append what to do after ` — ` on the `Durability` line for the three states that need action:

| Status | Action |
|---|---|
| `pending` | `read again with the cursor on line 1; until: "exit" waits for it` |
| `unverified` | `files this command wrote may be incomplete; check them with stat_file or read_file before relying on them` |
| `failed` | `some of its writes are missing; check the files and write them again before relying on them` |

A verbose result's `pending` action says `read again with the next cursor on the latest Page: line` instead, and a listing entry's says `read it with read_process`; `confirmed` and `notApplicable` carry no action.

A stopped or timed-out command reports `Durability unverified` even after a clean stop, because the command itself may have been interrupted mid-write. A serverless command's result arrives as soon as Archil returns it: no flush or extra request follows the command. Host-side revocation of orphaned checkout delegations is a forced release; it runs only after the client is gone and after a clean stop has flushed the sandbox, and it cannot recover unsent writes.

**Stopping.** `terminate_process` stops any running execution, and so do shutdown and, for a budget over 1800 seconds, the deadline. The stop is abrupt: the command gets no signal it could handle. A serverless execution is stopped by closing its connection, after which Archil sends no exit status, so the result says `Stopped on request` (or the applicable stop reason) with no exit code. If the stop itself could not be sent, the result reports `Outcome unknown` instead, with `stop requested: user (sending it failed)`. A stop on an execution whose connection is already lost, or on another server instance's record, reaches nothing (another live instance's command can be stopped only by that instance): Archil has no endpoint that cancels a serverless command, so the result keeps its state and says `not delivered`. Archil stops a streamed command when its connection closes, so such a command has usually ended already. A stop requested while the command is still starting is applied as soon as Archil has started it.

## Following output

Output is kept on the machine running the server: up to 256 MiB per execution and 2 GiB in total. A compact result prints `Output:` followed by raw text when there is any output, and a `Shown:` line that says `<n> bytes after are unread` when retained output follows the returned page. A verbose result prints the page as labeled `Output:` events with `sequence`, `stream` and byte `offset`, plus a `Page:` line.

**Reading:**

- Reading does not consume output. Any cursor can be read again.
- A `read_process` call without `cursor`, `from` or `until: "exit"` starts at the current end: it waits for output that arrives after the call begins and returns only that. The `Shown:` line says `the <n> earlier bytes are not shown (from: "start" reads them)` when earlier output is retained, so an ended command read this way shows an empty page and that count. `from: "start"` reads from the earliest retained byte instead.
- The first line gives the call that continues: `next: read_process executionId=<id> cursor=<cursor>` while the run can still change, `final result; the rest: …` when it will not but output after the page is unread. `final result; nothing after this page` means no further observation is needed.
- `from: "end"` on `read_process` or `terminate_process` reads the last `maxOutputBytes` of retained output instead, starting at the first line that begins inside that window (or at a character boundary when there is none). Failures and summaries are usually there, so read the end first when the result reports unread bytes. On `read_process` it waits for output past the current end. The `Shown:` line then says `the <n> earlier bytes are not shown (from: "start" reads them)`; it cannot be combined with `cursor`.
- `terminate_process` reads the end of the output by default, since a caller stopping a command has usually seen the rest; `from: "start"` or a `cursor` reads from there instead.
- A page holds up to `maxOutputBytes` bytes: 24 KiB by default, at most 64 KiB, and at most 256 events, further reduced as needed so the rendered plain-text result fits `resultBytes` (default 40,000 bytes). The page ends at a byte boundary before the budget and the next cursor continues exactly from the returned bytes; a request for more than the budget allows still returns the largest lossless page that fits.
- Pages never split a multi-byte UTF-8 character.

**Terminal output.** For an execution started with `terminal: true`, pages leave out ANSI escape sequences (colour, cursor movement, window titles and the like) and show each line as it ends up after carriage-return redraws, so a progress bar appears once, at its last state. An escape sequence cut off by the end of a page is left for the next page. Pass `raw: true` for the bytes as received. Cursors and byte counts always refer to the raw bytes.

**Progress redraws without a terminal.** Programs such as `git`, `curl` and package managers redraw a progress line with carriage returns even into a pipe. Without a terminal, a page keeps only the text after the last carriage return of each line, so `Updating files: 1%…100%` reads as its final state; carriage returns that end a line, as in `\r\n`, and everything else are left as they are. Pass `raw: true` for the bytes as received; cursors and byte counts refer to them either way.

**Order between stdout and stderr.** Archil buffers each stream and delivers it in separate chunks, so output written to stdout and stderr in quick succession can arrive out of order: `echo out1; echo err1 >&2; echo out2` may show `err1` first. Output spaced out in time keeps its order, and no bytes are lost either way. When one stream is present the `Output:` section is raw text; when streams are interleaved, labels such as `[stdout]` and `[stderr]` mark each run. Verbose `event` lines record the order the server received the chunks, not the order the command wrote them. When the exact interleaving matters, merge the streams inside the command with `2>&1`. A terminal execution has a single `terminal` stream, so this does not apply to it.

**Waiting.** `read_process` waits up to `waitSeconds` (default 10, at most 50, or the server's `--max-wait-seconds` if that is lower) for output new to the call or a state change, and returns early when any of these happens:
- new output arrives and then stays quiet for about a second, or fills the page
- while the command is starting or running, its state changes after the call began
- the execution reaches its final state

With `until: "exit"` only the last applies: the read waits through output and state changes until the command has ended and its result is final, or `waitSeconds` passes. Without `cursor` or `from` it then returns the end of the output, as `from: "end"` does, so following a long command costs a few reads that each return its latest lines.

Collecting until the output goes quiet means one read returns a whole burst of output, not just its first line. A read with no cursor or `from` waits for output that arrives after the call begins and returns only that, so earlier output never ends the wait or reappears in the page. A `from: "start"` read returns its page from the earliest retained byte but likewise waits for output new to the call. A cursor read returns at once when unread output already follows the cursor, and otherwise waits for output past it. A `from: "end"` read waits for output past the current end. When output is already retained after the page, the `Shown:` line says how many bytes are unread; continue with the cursor on the first line to read them.

Once a command has ended, its cleanup and durability pass through several steps. A read does not return for each of them: it returns when both are final, so one read after the last output normally reports the complete result.

`exec_command` waits up to `waitSeconds` (10 by default, at most 50) for the command to finish, so a command expected to take under a minute can return its result in the first response. That wait is not cut short at a deadline shorter than 10 seconds, so a command that overruns a small `timeoutSeconds` is reported as stopped by the timeout in the first response. With `stdin` or `terminal` set it waits only about a second, collecting the program's first output, so you can answer a prompt straight away.

A wait that times out, or an MCP request cancellation, ends only the wait, never the command.

**Cursors.** Cursors are short opaque strings bound to this server instance and one execution. A cursor from another execution or server instance, or beyond the retained output, returns `CURSOR_INVALID` with an `executionId: …` context line; the message says which cause it is (`was not issued for this execution by this server instance`, or `is beyond the retained output (latest N bytes)`). It also carries `lastCursor`, the cursor at the execution's newest output, and the recovery names it: continuing from it skips anything you have not yet seen, so to keep your place pass the cursor from the latest result instead. A record read from another instance's registry has no output here, so it gets no `lastCursor`. To continue, pass the cursor from the latest result for this execution (on its first line, or `next` on its `Page:` line when verbose), or read with `from`. If old output was discarded, a cursor from before the earliest retained output returns `CURSOR_EXPIRED` with a `restartCursor: …` line and `outputLoss` context lines naming the reason, dropped bytes and whether the count is exact.

## Sending input

`write_stdin` works only for executions started with `stdin: true` or `terminal: true`. `data` is text, sent as UTF-8 exactly as given: control characters can be written as JSON string escapes, such as `"\u0003"` for Ctrl-C and `"\u0004"` for Ctrl-D. With `encoding: "base64"` it is raw bytes instead, for bytes that are not valid UTF-8 or a client that strips control characters from strings (`Aw==` is Ctrl-C, `BA==` is Ctrl-D).

Once the input is handed off, the call waits as `read_process` does, up to `waitSeconds` (1 by default), and returns the output that follows, so one call covers one exchange with an interactive program. Without `cursor` the page starts where the output stood when the input was accepted; pass the previous cursor (from the latest result's first line) to include output you have not read yet. The result begins with the handle line and an `Input <writeId> …` line combining delivery, replay, elapsed time and open stdin, then the compact state and output lines. A repeated `writeId` adds `(replayed)`. A delivery that was not handed off prints its detail after the status. With `verbose: true`, the input line also includes accepted bytes and `close stdin` when set, and the summary lines follow before the output page.

| Delivery status | Meaning |
|---|---|
| `queued` | Accepted. It is held until the command starts, or was not yet handed over when the call returned; calls wait up to 5 seconds. |
| `handed off` | Archil's input stream accepted the bytes, and the EOF if `closeStdin` was set. Whether the program read them shows up in its output. |
| `failed` | The execution ended before the input could be delivered |
| `delivery indeterminate` | Delivery could not be confirmed. The server does not resend it. |

**Limits:**
- Each write is up to 64 KiB.
- Input queued before a command starts is limited to 256 KiB per execution and 4 MiB in total; past that the call returns `CAPACITY_EXCEEDED`.
- `closeStdin: true` sends EOF after the data; later writes return `STDIN_CLOSED`.
- A terminal cannot be closed this way (`TERMINAL_EOF_UNSUPPORTED`, and nothing is sent). Send the program's own control characters instead, such as `\u0004` for Ctrl-D, or use `terminate_process`.
- Commands run with pagers set to `cat`, Git credential prompts off, `DEBIAN_FRONTEND=noninteractive` and progress bars off, so most programs do not stop to wait for input they will never get. See the [tool reference](../README.md#tools) for the full list; `env` replaces any of them.
- Terminals are 80×24 and turn line endings into `\r\n`.

## Listing executions

`list_processes` prints a plain-text listing of this server instance's executions. A header line names the instance and counts the entries; by default each execution is one bullet with its identity and command, followed by an indented state line, a `Run:` line and any indented warnings:

```text
Executions on this server instance (srv-7f3a1c9e2b4d5678): 1 listed; 3 completed hidden (includeCompleted: true)
- exe-7f3a1c9e2b4d-9a8b7c6d5e4f3a2b (dev server): npm run dev
  running for 12.4s, quiet for 3.1s, stdin open, 812 bytes output
  Run: 2 vCPU, 4096 MiB; operationId op-5f1c9e2a7b3d4c10
```

The header says `<n> listed` for the entries on this page, or `none`. `; <n> completed hidden (includeCompleted: true)` follows when completed executions were left out because `includeCompleted` is false, so a listing never says `none` while it hides finished runs. With `includeCompleted: true` the listing also holds the executions of earlier server instances over the same state directory, and the read-only records of other live instances sharing it; without it they are counted among the hidden. Such an entry has no command line and no `Run:` line, and its state line says where it came from.

`label` lists only the executions with exactly that label. It combines with `includeCompleted` and cannot be combined with `operationId`.

The bullet is `- <executionId> (<label>): <commandSummary>`; the label is omitted when none was given, and `commandSummary` is the command's first line, cut at 160 characters, with ` …` when the command has more lines. The indented state line carries the same facts as a compact execution state line, in lowercase and comma-separated: status, elapsed time, quiet time while running, stdin availability, output size, stop and failure facts, and output-loss facts. The `Run:` line gives the vCPU, memory and `operationId` the run got. Indented `Cleanup …` and `Durability …` lines appear when they are not the expected outcome. Entries carry no output and no cursor; read one with `read_process`.

When more summaries remain, the result ends with `Continue with continuationToken <token>`; pass that token back with the same `includeCompleted`, `limit` and `label` arguments. Changing them returns `CURSOR_INVALID`.

With `includeServerInfo: true`, the result starts with labeled lines:

- `Workspace root: /mnt/archil`
- `Contract: <hash>`, 8 hex digits derived from the tool names, descriptions and input schemas; it matches the `Contract` in the instructions when the session's tool list and instructions come from the same build
- `Defaults: cwd …; tools …; <n> vCPU; <n> MiB; <n>s timeout; image …; user …`
- `Capabilities: stdin; terminal 80x24` (facts the server provides)
- `Limits: <name> <value>, …` for concurrency (maximum and currently active), wait caps, command, environment, output (default and maximum page), result byte budget, input and file limits, retention, and the transcript bytes kept per execution. To check for a tool in the image, run `command -v <tool>`.

With `operationId`, the result has an `Operation <id>: … on this server instance` line instead of the `Executions` header. The lookup searches this instance's executions first, then the persisted registry, so it also finds an operation an earlier instance ran. `found` is followed by the entry; `not found` and `expired` warn that a missing record does not prove the command never ran (`expired` means the record was retained and later discarded).

With `includeCheckouts: true`, the result ends with every checkout hold Archil lists on the disk, from one listing bounded at 3 seconds, sorted by path:

```text
Checkouts: 2 listed
- /mnt/archil/repo/.worktrees/a (active, held by exe-7f3a1c9e2b4d-9a8b7c6d5e4f3a2b "long tests")
- inode 6 (path unresolved) (orphaned, held by another client)
```

A pending entry reads `queued by` instead of `held by`.

- The state is `active`, `pending` (queued behind a holder) or `orphaned` (its client is gone).
- The holder names an execution of this server, with its label, in two cases. The first is when the server has evidence that the entry's client is that execution's: it observed the client holding the execution's paths, or a failed start named it. The second is when an active entry lies exactly at a checkout path of a running serverless execution: its start succeeding proves the checkout granted, and a granted checkout is exclusive. A client named this way owns its other entries too. A dedicated execution counts as running while its guest may still be queued for the checkout, so it is named only on evidence. An entry beneath a checked-out path is not attributed by path.
- An unattributed entry on the disk root (`/mnt/archil`) is the implicit delegation a writing mount takes, which does not block the file tools. It reads `held by this server's running executions` while any serverless execution of this server is running, and otherwise `implicit mount-root delegation of a writing mount; does not block the file tools`. The `holder` field is `this server's running executions` or `implicit mount-root delegation`.
- Any other entry is held by `another client`.
- At most 50 holds are listed; `, <n> more not shown` follows the count for the rest, and for any that did not fit the result byte budget.
- `Checkouts: none` means the listing succeeded and showed no holds. A failed listing prints `Checkouts: listing unavailable (<reason>)` and never `none`.
- It combines with every other argument, including `operationId`.

With `verbose: true`, each entry is a bullet followed by indented labeled lines from the full record (`Status:`, `Record:`, `CWD:`, `Resources:`, `Times:`, `Flags:`, `Cleanup …`, `Durability …`, `Retention:`, …), without its output page.

Listing never creates compute.

## File results

The file tools talk to the disk's object API directly. They never start compute, and every path they return is absolute under `/mnt/archil`.

### `read_file` text pages

With `encoding: "utf8"` (the default), the result prints:

```text
Path: /mnt/archil/src/app.ts
Line 1 of 1, 26 bytes
ETag: 97f9a8791605a8972c69cda67ae11f8e
Content MD5: 97f9a8791605a8972c69cda67ae11f8e
Modified: 2026-12-15T17:40:00.000Z
Content:
export const answer = 42;
```

The second line is the returned line range and byte size: `Line N of M` for one line, `Lines A-B of M` for several, with `of M` omitted when the read stopped before counting the whole file, and `Line N (past end) of M` for an offset past the end (whose content is empty). ETag and Modified lines are omitted when the service does not report them. `Content MD5` is the MD5 of the whole file, printed only when the read saw all of it, which every page of a file within 1 MiB does; it is the value `write_file` and `edit_file` take as `expectedEtag`. The `Content:` line is followed by the raw file text, preserving line endings and `\r`.

- `offset` is the first line (from 1), `lineCharOffset` the first character within that line (from 0), and `limit` the most lines (default 2,000). A page also ends at a line or character boundary rather than exceed `resultBytes` (default 40,000 bytes of rendered plain text).
- When more content follows, a `Continue with offset <n>` line gives the line to pass as `offset`. When a page ends inside a long line, it instead prints `Continue with offset <n> and lineCharOffset <m> (line <k> was cut)`; pass `<n>` as `offset` and `<m>` as `lineCharOffset` to resume inside that line, so every byte can be read without truncation.
- Lines end at `\n`; a final line without one still counts. `lineNumbers: true` prefixes each returned line or line segment with its number and a tab; the prefixes are not part of the file, so leave them out of `edit_file`'s `oldText`.
- Text pages work on files of any size: a large file is read only as far as the page needs. The page must start within the file's first 64 MiB, otherwise the result is `FILE_TOO_LARGE`, whose recovery points at the tail pages below. Only the returned lines must be valid UTF-8; an invalid one returns `INVALID_ENCODING` naming the line.
- The byte size is omitted only if the service declared no size and the read stopped early.

### `read_file` tail pages

With `from: "end"`, `read_file` returns the last `limit` lines (default 2,000) of a file of any size from ranged reads of its end, never from byte 0. It is how to check a running command's redirected log without starting compute. A file within the 1 MiB read limit is read whole in one request, so its lines are numbered from a single version of it:

```text
Path: /mnt/archil/logs/app.log
End of file: lines 1998-2000 of 2000
Read at: size 48890 bytes, ETag 1f0c…, modified 2026-12-17T22:45:42.000Z
Content MD5: 5d41…
Earlier lines: offset 1995 limit 3
Content:
…
```

Past 1 MiB, lines are not counted, and the page says so instead of inventing numbers:

```text
Path: /mnt/archil/logs/test.log
End of file: bytes 1046000-1088894 of 1088895 (line numbers are not counted past 1 MiB)
Read at: size 1088895 bytes, ETag a694…, modified 2026-12-17T22:45:42.000Z
Earlier lines: from "end" with beforeByte 1046000
Content:
…
```

- The second line names the page's end (`End of file`, or `Before byte <n>` for a page read with `beforeByte`) and the lines it holds (`lines A-B of M`), or its byte range (inclusive, zero-based) when lines are not counted. An empty file prints `End of file: empty`.
- `Read at:` reports the size, ETag and modification time the read saw. A log that a running command appends to changes all three on every append. A file within 1 MiB, read whole, also gets a `Content MD5` line; past 1 MiB there is none.
- `Earlier lines:` is the call that reads the page before this one: an ordinary forward read for a numbered page, or `from: "end"` with `beforeByte` set to the page's first byte. It is omitted when the page starts at the beginning of the file. Byte positions stay valid while a log grows, because appends never move earlier bytes, so paging back through a growing log neither repeats nor skips a line.
- A line longer than the page is returned in pieces from its end: the page starts inside the line, says `(the first line starts before byte <n>)`, and `beforeByte <n>` continues inside it, so paging back is lossless.
- A file that shrank under the read, or below the `beforeByte` given, returns `FILE_CHANGED`: paging back assumes earlier bytes do not change, as in a log. Start again from the end.
- `lineNumbers: true` numbers a counted page; past 1 MiB it adds no prefixes. `from: "end"` cannot be combined with `offset`, `lineCharOffset` or base64, and `beforeByte` needs `from: "end"`.
- Lines end at `\n`, `\r` stays part of its line, and a final line without `\n` counts, as in forward pages. Only the returned bytes must be valid UTF-8; invalid bytes return `INVALID_ENCODING` naming their byte range.

### `read_file` base64 chunks

With `encoding: "base64"`, the result prints:

```text
Path: /mnt/archil/bin.dat
Base64: bytes 0-32765 of 100000
ETag: …
Modified: …
Continue with continuationToken <token>
Content:
<base64 text>
```

For a complete file the second line is `Base64: <n> bytes`; for a chunk it is `Base64: bytes <first>-<last> of <total>` (inclusive, zero-based). A `Continue with continuationToken <token>` line appears while more remains. Pass that token back with the same path and encoding to continue. Chunk sizes are multiples of three raw bytes, so concatenating the `Content:` strings gives the file's standard padded base64. If the file's ETag or size changes between chunks, the read returns `FILE_CHANGED`. A file returned whole in one chunk adds a `Content MD5` line after the ETag; a read that takes several chunks has none, because no single response saw the whole file. For such a file, run `md5sum <path>` with `exec_command` to get the value `expectedEtag` takes. Files over 1 MiB return `FILE_TOO_LARGE` with no partial content, and base64 reads take no line range.

In every form, the ETag line is the object API's ETag. Archil does not refresh it after an in-place write through the mount, and a file created through the mount has an ETag that is not an MD5, so `expectedEtag` takes the `Content MD5` instead. A path that is a symbolic link or special file returns `UNSUPPORTED_FILE_TYPE`, and one that passes through a link in a parent directory returns `SYMLINK_NOT_FOLLOWED` naming the link (see [Symbolic links and special files](#symbolic-links-and-special-files)).

### `write_file`

`write_file` prints a sentence, the new ETag and the MD5 of what was written:

```text
Wrote 6 bytes to /mnt/archil/new.txt; mode 420 (0644)
ETag: b1946ac92492d2347c6235b4d2611184
Content MD5: b1946ac92492d2347c6235b4d2611184
```

The ETag line is omitted when the service reports none. It does not echo the content. `Content MD5` is the value to pass as `expectedEtag` on the next write of the same file, so a chain of writes needs no re-read.

- Missing parent directories are created.
- The file, and any directories the write creates, are owned by root, or by the user and group set with `--file-uid` and `--file-gid` (see [configuration](configuration.md#file-owner)). Replacing a file resets its owner to that user.
- `mode` defaults to 420 (octal 0644) and is printed in decimal and octal.
- Content is limited to 1 MiB after decoding.
- Base64 must be canonical: padded, with no stray bits.
- UTF-8 content must not contain unpaired surrogates.
- `expectedEtag` takes a Content MD5 from `read_file` or an earlier write result, quoted or not, in any case; any other value is `INVALID_ARGUMENT`. The server reads the whole current file and compares its MD5. A different MD5, or a file that no longer exists, returns `FILE_CHANGED` with nothing written and the current `contentMd5` and `sizeBytes` as context: read the file again and retry with that value. An existing file over 1 MiB returns `FILE_TOO_LARGE` before anything is sent. The content, not the ETag, is compared, so files written or created through the mount are guarded like any other.
- A write is settled when its outcome is unclear. If the PUT fails with a 5xx, a transport failure or an exhausted budget, the server reads the file back. It reports success when the new content landed. It resends the identical PUT only while each read proves the previous attempt did not apply: the file still holds the content the guard read, or a new file is still absent. Resends are bounded, back off from half a second (honoring `Retry-After`) and keep time for the next read inside the 30-second budget. A write proven not applied that was not resent returns `WRITE_NOT_APPLIED` with `attempts`, `waitSeconds` and `sentMd5`: nothing was written and a retry after that wait is safe. An attempt the service applies after its read-back can still land later; if a guarded retry is then refused with `FILE_CHANGED` and its `contentMd5` equals that `sentMd5`, the file already holds your write, so do not redo the change. Anything else the read sees returns `OUTCOME_UNKNOWN` (see [Unclear write outcomes](#unclear-write-outcomes)). An unguarded write over an existing file reads none of its content first, so an unclear outcome there can only be compared, not settled; pass `expectedEtag` to make it decidable.
- `checkoutWaitSeconds` (0 by default, at most 50) retries a write that another execution's checkout refuses with `DELEGATION_CONFLICT`. Each retry repeats the whole call from the read, after a pause of 1 second that doubles up to 4, so a wait of 1 never retries. With `expectedEtag`, a holder's change is refused with `FILE_CHANGED`. An unguarded write that waits overwrites whatever the holder wrote. A retry starts only within the wait and with at least 10 seconds of the 50-second total left, so one call never runs past 50 seconds, and a wait above 40 retries no longer than 40. When the wait runs out, or the request is cancelled, the last `DELEGATION_CONFLICT` is returned with `waitedSeconds` and `attempts` as context. Any other error returns at once.
- Archil's object API rejects `If-Match` on writes (HTTP 501), so the guard's check and the write are separate requests: a write by another client landing between them is overwritten. A resend's earlier attempt that the service applies late carries the same bytes, so it never corrupts the file, but it can likewise overwrite a later write by someone else.
- Ambiguous write errors carry the object service's `status`, `s3Code`, `s3Message` and `retryAfter` as error context lines.

### Unclear write outcomes

When the read-back after an ambiguous write cannot settle it, `write_file` and `edit_file` return `OUTCOME_UNKNOWN` with these context lines, alongside the object service's:

- `sentMd5`: the MD5 of the content sent.
- `beforeMd5`: the MD5 of the content the write replaced, when the server read it (a guarded write or any edit).
- `observedState`: what the verification read saw: `content` (with `observedMd5` and `observedSizeBytes`), `tooLarge` (longer than both the sent and earlier content, with `observedSizeBytes`), `absent`, or `unreadable` (with `observedReason`).
- `preWriteEtag`: the file's ETag as `stat_file` reports it, taken by the read that preceded the write. It is present only when that read happened (a guarded write or any edit) and comparing it can settle the outcome: it is absent for an unguarded `write_file`, when the bytes sent equal the bytes before, and when the earlier ETag equals the MD5 of the bytes sent.

When `preWriteEtag` is present, the recovery leads with one metadata call: `stat_file` on the path returns the same ETag if the write did not land, and a different one if it did. Otherwise, or for a file a command may have written through the mount (an ETag reflects only the last write through the object API), it says what to compare: `read_file`'s `Content MD5` equal to `sentMd5` means the write landed, and equal to `beforeMd5` means it did not. A guarded call can simply be retried with the same `expectedEtag`, which is refused with `FILE_CHANGED` if the first attempt landed. When `sentMd5` equals `beforeMd5`, the file holds that content either way.

`retryable: true` appears only when sending the same call again is safe without checking first: a guarded call, or one whose `sentMd5` equals `beforeMd5`. Without it, compare before writing again, as the recovery says. The recovery never compares `stat_file`'s ETag with `sentMd5`: whether a PUT's ETag is always the MD5 of its bytes is not confirmed against the live service. Comparing the ETag with `preWriteEtag` needs no such assumption, only that a write through the object API changes it.

### `edit_file`

`edit_file` prints two lines: what changed, then the new file facts.

```text
Edited /mnt/archil/src/app.ts: 1 replacement, changed line 1
26 bytes; mode 420 (0644); ETag: f75c48d41b1e8464d392bb6218dd7885
Content MD5: f75c48d41b1e8464d392bb6218dd7885
```

Multiple replacements use `replacements`; changed line ranges are listed as `changed lines 1, 4-6` (at most 50 ranges). Missing size, mode or ETag facts are omitted from the second line. `Content MD5` is the MD5 of the edited file, ready to pass as the next `expectedEtag`.

- The server reads the file, applies the edits in order in memory and writes the result with one PUT. If that PUT fails ambiguously, the server reads the file back and resends only while the file still holds the content that was read before the edit, as `write_file` does; a missing file, changed content or exhausted budget returns `OUTCOME_UNKNOWN` or `WRITE_NOT_APPLIED` instead of overwriting another change. The file must be valid UTF-8 and at most 1 MiB before and after the edit.
- `oldText` is matched exactly, with no whitespace, line-ending or Unicode normalization. It must occur once unless `replaceAll` is set. A miss returns `EDIT_NO_MATCH` with `editIndex` and `nearestLines` context (up to eight numbered lines near the closest match of oldText's first line, compared without whitespace, or `none`), and says when only whitespace or CRLF line endings differ. Several matches return `EDIT_AMBIGUOUS` with `editIndex`, `matchCount` and `matchLines` context. Either way nothing is written.
- `expectedEtag` works as for `write_file`: it is compared with the MD5 of the content being edited, so a file written or created through the mount is guarded like any other, and a difference or a missing file returns `FILE_CHANGED` with the current `contentMd5`. Archil's object API rejects `If-Match` on writes (HTTP 501), so the check and the write cannot be one atomic step: a write that lands between this tool's read and its write, a fraction of a second, is overwritten.
- `checkoutWaitSeconds` waits out a checkout as for `write_file`. Each retry reads the file again, so the edits and `expectedEtag` are checked against what the holder left: removed text returns `EDIT_NO_MATCH`, and a changed file returns `FILE_CHANGED` when guarded.
- The object API reports neither a file's permissions nor its owner, and a PUT resets both. The edited file is owned by root, or by the configured file owner, and gets `mode`. Without `mode`, a file whose edited text begins with `#!` is written as 493 (octal 0755) and any other as 420 (octal 0644); pass `mode: 493` to keep an executable that is not a script executable.
- A path that passes through a symbolic link in a parent directory is not followed: the edit returns `SYMLINK_NOT_FOLLOWED` naming the link. Edit the path the link points to, or use a shell command.

### `stat_file`

For a file, `stat_file` prints a summary line followed by ETag and Modified when available:

```text
File /mnt/archil/README.md: 1280 bytes, text/markdown; charset=utf-8
ETag: 6c1f4a2b9d8e7f6a5b4c3d2e1f0a9b8c
Modified: 2026-12-15T16:00:00.000Z
```

The content type is omitted when the service reports none. For a directory it prints `Directory <path>` and appends `: modified <time>` when a modification time is available. For a symbolic link or special file it prints:

```text
Symlink or special file /mnt/archil/.agents/skills: the object API cannot read it or where it points; run readlink in exec_command.
Modified: 2026-12-15T16:00:00.000Z
```

A path that passes through a symbolic link in a parent directory returns `SYMLINK_NOT_FOLLOWED` naming the link.

### `list_files`

`list_files` prints a heading, one line per entry, any exclusion or continuation lines:

```text
Immediate listing of /mnt/archil:
- /mnt/archil/src — directory, modified 2026-12-15T17:40:00.000Z
- /mnt/archil/README.md — file, 1280 bytes, modified 2026-12-15T16:00:00.000Z
```

The heading says `Immediate listing of <path>:` or `Recursive listing of <path>:`. Each entry line is `- <path> — <kind>[, <size> bytes][, modified <time>]`, where the kind is `file`, `directory` or `symlink or special file`; directories and symlinks omit the size. An empty page prints `(empty)`. Use `stat_file` or `read_file` for an ETag.

- An immediate listing includes subdirectories; a recursive listing returns only files, whose paths imply the directories.
- Hidden entries are included.
- An empty existing directory returns `(empty)`. A missing one returns `NOT_FOUND`, a file returns `NOT_DIRECTORY`, and a symbolic link, or a path beneath one, returns `SYMLINK_NOT_FOLLOWED`.
- A 0-byte entry is checked with one HEAD request before it is shown, because the object API lists symbolic links and special files as empty files. One it refuses to read is shown as `symlink or special file`; an empty regular file stays a `file`. A page checks at most 64 entries and ends with a continuation token before the first one it has not checked.

### `glob`

`glob` prints the search, scan facts, any exclusions and the matched paths:

```text
Search: **/*.ts in /mnt/archil
Scanned: 7 entries, limit was not reached
Paths:
/mnt/archil/src/app.ts
```

The `Scanned:` line reports how many entries this call examined and whether the limit was reached (`limit was not reached` or `limit was reached`). With no matches it prints `Paths: none`; otherwise `Paths:` is followed by one absolute path per line. When the scan stops before finishing, `limit was reached` is paired with a continuation line.

- One call examines up to 10,000 entries. When it stops there, the `Scanned:` line says `limit was reached` and the continuation token resumes the scan. A page can therefore have zero matches (`Paths: none`) and still have more to scan.
- A matched 0-byte entry the object API refuses to read is printed with ` (symlink or special file)` after its path, checked as in `list_files`.

### `grep`

`grep` prints the search, what it scanned and skipped, any exclusions, whether it finished, and one line per match:

```text
Search: "OperationBudget" (literal) in /mnt/archil/packages
Scanned: 412 files, 3100000 bytes read; skipped 3 binary, 5 empty files, symlinks or special files
Excluded 4 directories: /mnt/archil/packages/a/node_modules, …
Stopped: the match limit was reached
/mnt/archil/packages/archil-mcp/src/files.ts:22:import type { ObjectClient, OperationBudget } from "./object-client.js";
…
Continue with continuationToken <token>
```

- The first line gives the pattern and its mode: `literal` or `regex`, with `, ignoring case` for `ignoreCase`.
- `Scanned:` counts the files whose text this page searched and the bytes it read, then each kind of file it skipped: binary (a NUL byte in the first 8 KiB, or invalid UTF-8) and 0-byte entries, which are never fetched. A file over 1 MiB is searched in 1 MiB ranges, its lines numbered across them, and counts as scanned. The listing cannot tell an empty file from a symbolic link or special file, so a link's target directory is never searched through the link and is counted here rather than missed silently.
- `Excluded …` names the directories the page skipped, as for `glob`. The default list is `.git`, `node_modules`, `.wrangler`, `dist`, `build`, `target`, `.next`, `.turbo`, `.cache`, `coverage`, `__pycache__` and `.venv`; `exclude` replaces it, so `[]` searches everything.
- A file the page could not search in full is named after the exclusions, the first 10 of them while the result budget allows:

  ```text
  Not searched in full: 2 files; search them with grep -n in exec_command, or read the end with read_file from "end"
  - /mnt/archil/web/app.min.js: a line over 1 MiB was not searched; the lines around it were
  - /mnt/archil/logs/run.log: it changed on every read, so it was not searched
  ```

  A log that grows during the search, as a running command's log does, is searched up to the size it had when its search began, and named with that size and the latest one seen:

  ```text
  - /mnt/archil/logs/job.log: grew from 2097152 to 2100000 bytes during the search; it was searched up to byte 2097152, so read what was appended with read_file from "end"
  ```

  The count covers every such file on this page and earlier pages of the same search, noting those `named on earlier pages` and any `not listed`, so a later page never says `Search complete`. Growth is read as an append only after two runs of bytes the search already read are fetched again and still match their SHA-256 fingerprints: the file's first 4 KiB and the 4 KiB just before the point the search reached. Grep checks this every time a range shows the file at a size or ETag it has not yet confirmed, at a cost of at most 8 KiB per check, and the token carries the fingerprints, so growth between pages is checked the same way. A file over 1 MiB that shrinks, gets a new ETag at the same size, or grows with either run changed (a rerun of `cmd > out.log` with longer output, say) is searched again from line 1 once, with a `Restarted:` line, and one that changes again is named as changed. A rewrite that leaves both runs intact and changes only bytes between them is not detected and reads as an append.
- The next line says why the page ended: `Search complete` when every text file was searched in full, `Search finished, except for the files not searched in full` when one was not, or `Stopped:` with the match limit, the result byte limit, the time budget, or the call's 64 MiB read limit. A continuation token is present exactly when the page stopped with something left, so a capped search never reads as complete. A listing counts as progress, so a slow listing ends the page at the time reserve with a token rather than `FILE_OPERATION_TIMEOUT`.
- Matches are `path:line:text` in path order and line order. A line longer than 240 characters is cut to a window around its first match, with `…` at each cut end. A `\r` before the newline is not shown. With no matches the page prints `No matches`.
- A file that changed between pages, or between the ranges of one page, without growing is searched again from its first line, as is a file read whole on an earlier page that has since grown past 1 MiB; any matches this page found in its old version are withdrawn, and the page prints `Restarted: <path> changed during the search and was searched again from line 1`.
- A regular expression runs in a worker thread that is stopped when the call's budget runs out: the page ends with `Stopped: the time budget ran out`, or the call fails with `INVALID_PATTERN` when the pattern ran for half the budget on the page's first file without finishing, so time spent listing is never blamed on the pattern. A literal search cannot stall.
- A `directory` that is a file returns `NOT_DIRECTORY` with a recovery naming its parent directory and an `include` that searches just that file.

**Exclusions.** A recursive `list_files`, `glob` and `grep` leave out every directory whose name is in `exclude`, at any depth below the searched directory. The default is `[".git", "node_modules"]`, or the longer list above for `grep`; `[]` includes everything. A name may use `*`, `?`, character classes and braces within one name, such as `*.egg-info`; a name with a slash is `INVALID_ARGUMENT`. `glob` still searches directories that the pattern's literal leading part names, so `node_modules/react/**/*.js` searches that package (but not a `node_modules` nested inside it). An immediate listing ignores `exclude` and lists excluded directories like any other.

The object API lists keys flat and ignores `start-after`. When a scan meets the first key inside an excluded directory, it stops that listing and continues with one-level listings of the directories around it, so an excluded subtree costs a few small requests and its contents are never listed. Excluded keys do not count toward the `Scanned:` total. The result prints an `Excluded <count> directories: <path>, …` line naming the excluded directories the page met (up to 20, or fewer when the budget requires), so an absent file there is not mistaken for a missing one. A continuation token is bound to the `exclude` list as to every other argument.

**Paging and timing:**
- Listing and glob pages hold up to `limit` entries (default 200, at most 1,000) and stop before the rendered plain text would exceed `resultBytes` (default 40,000 bytes); the first entry that does not fit stays for the next page. When a page ends with `Continue with continuationToken <token>`, pass it back with the same arguments to continue; changing them returns `CURSOR_INVALID`.
- Listings reflect the disk as it changes, so entries added or removed during paging may or may not appear.
- Each file-tool call has a 30-second budget across all its requests. Reads are retried up to three times on transient failures. A read that runs out of time returns `FILE_OPERATION_TIMEOUT`, or a partial page with a continuation line for list and glob.

**Writes and running commands.** Writes a command makes to `/mnt/archil` are visible to the file tools as soon as the command has ended. A `write_file` or `edit_file` on a file that a running command still has open for writing succeeds and replaces the file; the command's later writes through its open descriptor never reach the new file. In testing they were either silently lost or failed with an I/O error, so stop such a command first, or make the change with a shell command instead. While an execution holds an explicit `checkoutPaths` checkout, the object API rejects `write_file` and `edit_file` beneath that path with `DELEGATION_CONFLICT`, and other executions writing there fail with `EROFS`. Archil also documents a `409 Conflict` for a conflicting write delegation, which the tools report as `DELEGATION_CONFLICT`.

### Symbolic links and special files

The object API cannot read a symbolic link, a FIFO or a socket, cannot tell them apart, and does not expose where a link points: every request answers HTTP 501, and listings show them as empty files. The file tools therefore never follow a link, so nothing outside `/mnt/archil` can be read through one, and they say what they met:

- Reading a link or special file itself returns `UNSUPPORTED_FILE_TYPE` ("a symbolic link or special file").
- Using one as a directory, as the root of `list_files`, `glob` or `grep` or as a parent directory in any file path, returns `SYMLINK_NOT_FOLLOWED` naming the link: only a link can be used that way.
- `stat_file` reports one as `Symlink or special file`, and `list_files` and `glob` mark it, as above. No result ever names a target; `readlink` in `exec_command` is how to learn it.
- A path beneath a regular file returns `NOT_DIRECTORY`. Writing to a path whose parent is a symbolic link is refused with `NOT_DIRECTORY` and leaves the link and disk unchanged.

## Path rules

These rules apply to the file tools. Shell commands can reach any path in the guest; `checkoutPaths` follows the checkout rules below.

**Resolving paths:**
- Relative paths resolve from `/mnt/archil`, regardless of any execution's `cwd`.
- Absolute paths must be `/mnt/archil` or below it. `/mnt/archil-other`, `/etc` and the like return `UNSUPPORTED_PATH`.
- `.` and repeated slashes are collapsed. `..` is allowed only while it stays at or below `/mnt/archil`; climbing above it returns `UNSUPPORTED_PATH`.
- Spaces and Unicode are kept as they are. NUL returns `INVALID_ARGUMENT`. There is no URL decoding and no shell expansion.

**Checkout paths:**
- Relative `checkoutPaths` entries resolve from `/mnt/archil`; absolute entries must be `/mnt/archil` or below it. Repeated slashes and `.` are collapsed, and `..` is allowed only while the result remains under `/mnt/archil`.
- The mount root itself, `.archil` directly under the disk root, NUL, duplicates after normalization, and paths nested under another requested path are rejected with `INVALID_ARGUMENT`. The list allows at most 16 paths and each path at most 4,096 characters; the embedded dedicated bootstrap must also fit the provider's 100 KiB command limit.
- The path must already exist on the disk when the command starts; the server does not pre-stat it from the host. Canonical paths are part of `operationId` argument equivalence, so retrying with the same ID and equivalent path spellings replays, while different paths return `OPERATION_CONFLICT`.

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

**Starting a command safely.** Pass an `operationId` to `exec_command`. If the reply is lost, call again with the same `operationId` and the same arguments: you get the original execution with `(replayed)` after its handle, and nothing new runs. The same `operationId` with different arguments returns `OPERATION_CONFLICT`. The arguments compared are the command, working directory, environment, size, time budget, input, terminal and canonical `checkoutPaths`. `label`, `maxOutputBytes`, `raw` and `verbose` are not compared.

**Sending input safely.** Pass a `writeId` to `write_stdin`. Repeating it with the same data and `closeStdin` returns the original delivery result, marked `(replayed)`; different input returns `WRITE_CONFLICT`. The last 256 settled `writeId`s per execution are remembered.

**Retention:**
- Active and uncleaned executions are always kept.
- Up to 64 completed executions are kept as well, for up to 24 hours each. After that a record and its output are discarded, and its `executionId` returns `EXECUTION_NOT_FOUND`.
- A completed task execution whose result has not been fetched is kept even beyond those 64 (for at most 64 such tasks) until 10 minutes after its last status answer. After that it is kept like any other completed execution.
- A task's `ttlMs` reports how long its record is promised: 10 minutes past the latest status answer while it runs, not extended once a cancel has been requested. The answer that delivers a finished task's result reports the time up to that answer, after which the record is kept like any other completed execution.
- Under output pressure, the oldest completed executions' output can be discarded first, which appears as `Output loss: … bytes dropped (reclaimed)` or as `outputLoss` context on a `CURSOR_EXPIRED` error.
- `list_processes` with an `operationId` reports `Operation …: expired` for the last 1,024 discarded operations.
- A missing record never proves that a command did not run; `list_processes` says so when a lookup is `not found` or `expired`.

**Continuation tokens:**
- `list_files` and `glob` together keep at most 128 tokens and 64 MiB of state. A token unused for 15 minutes expires, and the least recently used is evicted first. A token that is gone returns `CURSOR_EXPIRED`; repeat the query without it.
- `list_processes` keeps its own last 4,096 tokens.
- Cursors and continuation tokens are signed for one server process and stop working after a restart. Execution IDs keep working: a later instance over the same state directory finds an earlier instance's execution by ID or ID suffix in the persisted registry.

## Errors

A failed call returns `isError: true` and plain text in this shape:

```text
Error CODE: message
Recovery: next action
contextKey: value
```

`message` explains what happened and `Recovery:` gives the next action, each kept concise and capped at 900 UTF-8 bytes with a `… (truncated)` marker. Context lines follow only when they help: `executionId: …`, `suggestedExecutionId: …` (the one strictly nearest execution of an `EXECUTION_NOT_FOUND`), `lastCursor: …` (a `CURSOR_INVALID` on an execution this instance holds: the cursor at its newest output, which skips anything not yet seen; absent for another instance's record), `holders` (a `CAPACITY_EXCEEDED`: up to five executions holding slots, each with its ID, label, status, time in that status and `slot` reason `starting`, `running`, `cleanupPending`, `unknownUntilDeadline` or `unknownUntilDeleted`), `missingCheckoutPath: …` on a start error, `preWriteEtag: …`, `detail: …` (the object service's or Archil's own code and text for a `DELEGATION_CONFLICT`), `restartCursor: …`, `outputLoss:` with indented `reason`, `droppedBytes` and `exact`, `editIndex`, `matchLines`, `nearestLines` (indented lines), and so on. A context value that is absent prints `none`. A failed file write that may or may not have applied also reports the object service's `status`, `s3Code`, `s3Message` and `retryAfter` when it sent them, plus `sentMd5`, `beforeMd5` and the `observed…` fields described in [Unclear write outcomes](#unclear-write-outcomes); a write proven not applied reports `attempts` and `waitSeconds`. An `OPERATION_CONFLICT` carries `accepted: false`: the earlier execution stands and nothing new was started. Credentials never appear in errors. An unexpected internal failure is reported as `OUTCOME_UNKNOWN`.

Each code and its default recovery text:

<!-- BEGIN GENERATED: errors (yarn run docs) -->

| Code | Meaning | Default recovery advice |
|---|---|---|
| `INVALID_ARGUMENT` | The arguments failed validation. | Correct the arguments and call again. |
| `INVALID_PATTERN` | The glob pattern uses unsupported syntax, or a grep regular expression does not compile or did not finish on a file within the call's budget. | Use *, **, ?, character classes and brace alternatives only. |
| `INVALID_ENCODING` | The file is not valid UTF-8, or the supplied content is not canonical base64. | Request or supply the content with encoding base64. |
| `UNSUPPORTED_PATH` | A file-tool path is outside `/mnt/archil`. Shell commands are not restricted this way. | Use a /mnt/archil path, or a shell command for an execution-local path. |
| `RESERVED_PATH` | The path is inside Archil's reserved `.archil` directory at the disk root. | Choose another path. |
| `IS_DIRECTORY` | A file operation was given a directory. | Address a file path, or use list_files for a directory. |
| `NOT_FOUND` | The path does not exist. | Check the path with list_files or glob. |
| `NOT_DIRECTORY` | A directory operation was given a file. | Use read_file or stat_file for the file, or list its parent. |
| `UNSUPPORTED_FILE_TYPE` | The path is a symbolic link or special file, which the object API cannot read. | Use the link's target path, or run readlink or cat in exec_command. |
| `SYMLINK_NOT_FOLLOWED` | The path is used as a directory but is, or runs through, a symbolic link, which the file tools do not follow. The message names the link; the object API cannot read where it points. | Use the path the link points to; run readlink in exec_command to learn it. |
| `FILE_TOO_LARGE` | The file or content exceeds 1 MiB for a write, edit or base64 read, or a forward text read asked for lines beyond the first 64 MiB (read the end with `from: "end"` instead). Nothing partial is returned or written. | Use a shell command to read or produce a selected excerpt. |
| `FILE_CHANGED` | `expectedEtag` did not match the MD5 of the file's current content, or the file no longer exists (nothing was written; `contentMd5` context is the current value), a file changed between base64 chunks, or a file shrank under a `from: "end"` read or below its `beforeByte`. | Read the file again and redo the change against its current content. |
| `EDIT_NO_MATCH` | An edit's `oldText` does not occur; context has `editIndex` and `nearestLines`. Nothing was written. | Copy oldText exactly from the file, including whitespace and line endings. |
| `EDIT_AMBIGUOUS` | An edit's `oldText` matches more than once; context has `matchLines`. Nothing was written. | Make oldText match once, or set replaceAll. |
| `EXECUTION_NOT_FOUND` | No retained execution has this handle. It may have been evicted, or the handle may be a near miss: context has `candidates`, and `suggestedExecutionId` when exactly one is strictly nearest. | Use list_processes; do not restart the command automatically. |
| `EXECUTION_AMBIGUOUS` | The reference matches more than one execution by label or ID suffix; context lists the candidates. | Use a longer ID suffix or the full executionId from the candidates, or list_processes. |
| `STALE_HANDLE` | A full execution ID carrying another server instance's tag that neither this instance nor the persisted registry in its state directory holds, with no execution a typo away; an earlier instance's execution is still found by ID. | Use list_processes on this instance. |
| `OPERATION_CONFLICT` | The `operationId` was already used with different arguments. | Use a new operationId. |
| `WRITE_CONFLICT` | The `writeId` was already used with different input. | Use a new writeId. |
| `CURSOR_INVALID` | The cursor or continuation token was not issued for this execution or query, or the cursor is beyond the retained output. An output cursor error carries its own recovery: pass the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or use from (write_stdin: omit cursor). Context has `lastCursor`, the newest output, for an execution this instance holds. | Use a cursor from a previous response. |
| `CURSOR_EXPIRED` | The cursor points at output or listing state that is no longer retained. | Continue from the restart cursor. |
| `STDIN_UNAVAILABLE` | The execution was started without `stdin` or `terminal`. | Start the command with stdin or terminal set to true. |
| `STDIN_CLOSED` | Standard input was already closed. | Observe the execution with read_process. |
| `TERMINAL_EOF_UNSUPPORTED` | `closeStdin` was used on a terminal execution. Nothing from that write was sent. | Send the program's control characters, or use terminate_process. |
| `CAPACITY_EXCEEDED` | The server is already running its maximum number of executions. Nothing was queued. Context has `holders`, the executions holding slots and why. | Use list_processes to see every execution. If you no longer need a running execution started through this server, stop it with terminate_process; an ended one, or one whose outcome is unknown, frees its slot by itself. Retry once a slot is free. |
| `RESOURCE_UNAVAILABLE` | Archil or the account cannot provide what was requested right now, including a transient provider fault reported while starting a command (such as an internal server error or an unreachable VM). Also returned by any tool when the server's background Archil checks failed in a way a retry may fix; the next call runs them again. | Check the account, region, image and requested size, then retry. |
| `PROVIDER_REJECTED` | Archil refused the request, for example because of permissions, region, image or size. Only a known refusal is reported this way; an unrecognized provider error at start is treated as an unknown outcome instead. Also returned by every tool when the server's Archil checks found a rejected key, an unknown disk or denied object access; restart the server after fixing its configuration. | Check the account permissions, region, image and requested size. |
| `DELEGATION_CONFLICT` | Another client holds an exclusive checkout or conflicting delegation over the path, so a file write or checkout could not proceed. The message names the holders; context `detail` has the service's own text. A checkout may also have timed out waiting for the holder during `exec_command`; the command did not run. | Retry after the holder finishes, pass a longer checkoutWaitSeconds, or use paths outside its checkout. |
| `FILE_OPERATION_TIMEOUT` | A file operation ran out of its 30-second budget before completing. Nothing was changed. | Retry, narrow the request, or use the returned continuation token. |
| `WRITE_NOT_APPLIED` | A file write failed, verification reads confirmed that it did not land, and it was not resent: the resend bound was reached or the wait would not fit the remaining budget. Context has `attempts`, `waitSeconds` and `sentMd5`; a retry after that wait is safe. If the retry, made with `expectedEtag`, is refused with `FILE_CHANGED` whose `contentMd5` equals that `sentMd5`, the earlier write landed late and must not be redone. | Nothing was written: retry the call after waitSeconds. |
| `OUTCOME_UNKNOWN` | A change was sent but its result could not be confirmed. It may or may not have happened. A file write reaches this only when reading the file back finds neither the sent content nor the content it replaced; context has `sentMd5`, `beforeMd5` when known, `preWriteEtag` when comparing it with `stat_file` can settle the outcome, and `observedState` with what the read saw, to compare with `read_file`'s Content MD5. An `exec_command` run whose outcome is unknown is not reported with this error: it returns a result with status `unknown`, and `operationIdSet` is a field of that result. | Inspect the current state before retrying. |

<!-- END GENERATED: errors -->

### Invalid arguments

When a call's arguments fail the tool's schema, the `INVALID_ARGUMENT` text teaches the expected shape. The schemas are strict, and no key is ever accepted in place of another, so the next call has to use the accepted keys.

- **Problems.** Each unknown key comes first, at the path of the object that holds it (`edits.0:`; no path at the top level), with the nearest accepted key when one is close enough. Up to three other problems follow, such as a missing required key or a wrong type. When the list would pass the 900-byte cap, it stops with `and N more`. An echoed key is cut to 40 characters and quoted, with control, format, bidirectional and line-separator characters escaped as `\uXXXX`.
- **Accepted keys.** Then come the keys the tool accepts, required ones first and marked `(required)`. If an unknown key sat in a nested object, the keys that object accepts follow too, such as `Each edits item accepts: …`. The problem list is cut before these sentences, so they always arrive whole.
- **Recovery.** A minimal valid call for the tool, after `Send only accepted keys, for example:` when there is an unknown key, or `Correct the arguments, for example:` when there is not (a missing key, a wrong type or a rule between keys). A rule that has its own advice puts it first: `env` holding `PATH` leads with `Extend PATH inside the command (export PATH=/dir:$PATH), or ask the operator to add directories with the path setting.`

The nearest key comes from the first of these rules that matches, tried in order:

1. a key this server renamed (`charOffset` and `char_offset` suggest `lineCharOffset`);
2. equal once case and punctuation are ignored (`max_outputBytes`);
3. a few characters different (`checkoutPath`);
4. a one-word abbreviation that keeps the first letter and is not one of the accepted key's words (`cmd`);
5. the same first word as an accepted key of more than one word, with every other word of the sent key matching one of that key's other words (`old_string`, `waitMs`, `max_output_tokens`, `memoryMib`). A one-word key must be that first word itself, ignoring a plural `s` and synonyms, and the accepted key's other words may only give a unit or measure such as seconds, count, size, MiB, bytes or ID (`timeout`, `vcpus` and `memory` get `timeoutSeconds`, `vcpuCount` and `memSizeMib`);
6. the sent key ending with the whole accepted key, its leading words naming no other accepted key (`file_path` suggests `path`, `max_wait_seconds` suggests `waitSeconds`), or the sent key being the accepted key without a leading `max`, `min`, `num` or `total` (`outputBytes` suggests `maxOutputBytes`).

Words match when they are equal, one starts the other, or they name the same thing (`string` and `text`, `ms` and `seconds`, `tokens` and `bytes`, `mem` and `memory`). A shared first word alone is not enough, because it is often a modifier: `max_wait`, `max_duration` and `max_memory` get no suggestion rather than `maxOutputBytes`, and `wait_until` and `wait_exit` get none rather than `waitSeconds`. Only a leading size modifier is ever dropped from the accepted key, so `stdin` does not suggest `closeStdin`, which would close the input. For the same reason `replace` and `replacement` get no suggestion rather than `replaceAll`, and `close` gets none rather than `closeStdin`: the word names an action the accepted key only qualifies.

If the deciding rule matches more than one accepted key, or the sent key's words also name a different accepted key, there is no suggestion: `lineOffset` could mean `offset` or `lineCharOffset`, and `line` could mean `lineNumbers` or `lineCharOffset`. A key that matches no rule gets no suggestion either, such as `yield_time_ms`, `tty` or `from_line` (a line number, not a `from`), because a wrong hint costs more than none. A suggestion, including a renamed key, is only a hint in the text: the call still fails until it uses the accepted key.

```text
Error INVALID_ARGUMENT: unknown key "cmd" (did you mean "command"?); command: Invalid input: expected string, received undefined. exec_command accepts: command (required), label, cwd, env, vcpuCount, memSizeMib, timeoutSeconds, checkoutPaths, checkoutWaitSeconds, waitSeconds, stdin, terminal, operationId, maxOutputBytes, raw, verbose.
Recovery: Send only accepted keys, for example: exec_command {"command":"ls"}
```

```text
Error INVALID_ARGUMENT: edits.0: unknown key "old_string" (did you mean "oldText"?); edits.0: unknown key "new_string" (did you mean "newText"?); edits.0.oldText: Invalid input: expected string, received undefined; edits.0.newText: Invalid input: expected string, received undefined. edit_file accepts: path (required), edits (required), expectedEtag, mode. Each edits item accepts: oldText (required), newText (required), replaceAll.
Recovery: Send only accepted keys, for example: edit_file {"path":"notes.txt","edits":[{"oldText":"old","newText":"new"}]}
```

Other `INVALID_ARGUMENT` errors, such as a rule the server checks after the schema passes, keep the default recovery shown in the table.

## Example call sequences

These are illustrative: identifiers, cursors and timestamps are shortened, and most fields are omitted. Codex adds its `Wall time: …` and `Output:` wrapper around the text shown here.

**A short command that finishes in the first call:**

```text
→ exec_command {"command": "npm test", "operationId": "ci-run-1"}
← Execution exe-… is the handle for this run; final result; nothing after this page
  Exited with code 0 in 4.2s
  Run: 2 vCPU, 4096 MiB; operationId ci-run-1
  Output:
  …
```

**A failing build with long output, its end shown in the first result:**

```text
→ exec_command {"command": "make"}
← Execution exe-… is the handle for this run; final result; the rest: read_process executionId=exe-… cursor=c1
  Exited with code 2 in 8.1s
  Run: 2 vCPU, 4096 MiB; operationId op-…
  Shown: bytes 0–18432 of 304298, then the last 6141 bytes (298157–304298) after the "[… 279725 bytes not shown …]" marker; rest: the call on line 1; end: read_process executionId=exe-… from: "end"
  Output:
  …
  [… 279725 bytes not shown …]
  …error: undefined reference to `main'
```

**A long command, followed with cursors and then stopped:**

```text
→ exec_command {"command": "./train.sh", "timeoutSeconds": 3600, "label": "train"}
← Execution exe-… (label: train) is the handle for this run; next: read_process executionId=exe-… cursor=c1 (until: "exit" waits for the end)
  Running for 10.8s; waited 10.0s; quiet for 0.4s (output redirected to a file is not shown here: read it with read_file)
  Run: 2 vCPU, 4096 MiB; operationId op-…
  Output:
  epoch 1 …
→ read_process {"executionId": "exe-…", "cursor": "c1", "waitSeconds": 50}
← Execution exe-… (label: train) is the handle for this run; next: read_process executionId=exe-… cursor=c2 (until: "exit" waits for the end)
  Running for 60.9s; waited 50.0s; quiet for 1.2s (output redirected to a file is not shown here: read it with read_file)
  Output:
  epoch 2 …
→ terminate_process {"executionId": "exe-…", "cursor": "c2", "waitSeconds": 20}
← Execution exe-… (label: train) is the handle for this run; final result; nothing after this page
  Stopped on request after 62.4s
  Durability unverified: the command was stopped before completing; writes it had not flushed with fsync may be lost — files this command wrote may be incomplete; check them with stat_file or read_file before relying on them
  Output:
  epoch 3 …
```

**An interactive program over stdin:**

```text
→ exec_command {"command": "python3 -i", "stdin": true}
← Execution exe-… is the handle for this run; next: read_process executionId=exe-… cursor=c1 (until: "exit" waits for the end)
  Running for 0.9s; waited 0.9s; quiet for 0.1s (output redirected to a file is not shown here: read it with read_file); stdin open
  Run: 2 vCPU, 4096 MiB; operationId op-…
  Output:
  Python 3.12 …
  >>>
→ write_stdin {"executionId": "exe-…", "data": "print(6*7)\n", "writeId": "w1"}
← Execution exe-… is the handle for this run; next: read_process executionId=exe-… cursor=c2 (until: "exit" waits for the end)
  Input w1 handed off; still running (1.0s elapsed), stdin open
  Output:
  42
  >>>
→ write_stdin {"executionId": "exe-…", "closeStdin": true, "writeId": "w2"}
← Execution exe-… is the handle for this run; final result; nothing after this page
  Input w2 handed off; exited with code 0 in 1.2s
```

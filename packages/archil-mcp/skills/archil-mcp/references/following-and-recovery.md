# Following commands and recovering from lost replies

## Positions in read_process

`read_process` never consumes output: any read can be repeated. Pick its start with one of these.

| You pass | The page starts at | Use it to |
|---|---|---|
| `cursor` (from the call on the latest result's first line) | exactly where the last page stopped | read everything in order |
| `from: "start"` | the earliest retained byte | replay from the beginning |
| `from: "end"` | the last `maxOutputBytes` of output | read failures and summaries |
| `until: "exit"` alone | the end of the retained output, once the command ends or `waitSeconds` passes | wait for the result; a task's result is this page |
| nothing | the current end; only output new to this call | watch live progress |

`cursor` cannot be combined with `from`. A read that skips earlier output says so on its `Shown:` line, `the <n> earlier bytes are not shown (from: "start" reads them)`, so an ended command read with no position shows an empty page and that count.

Each result's first line names the execution and the call to make next, cursor included: `next: read_process …` while the command can still change, `final result; the rest: read_process …` once it cannot but output after the page is unread, and `final result; nothing after this page` when there is nothing left to read after it.

## Waiting for a long command without a task

When `exec_command` returns `Running for …` with an execution ID, follow it:

```text
→ exec_command {"command": "cd /mnt/archil/repo && yarn test", "operationId": "test-7", "label": "unit tests", "timeoutSeconds": 1200}
← Execution exe-… (label: unit tests) is the handle for this run; next: read_process executionId=exe-… cursor=c1 (until: "exit" waits for the end)
  Running for 10.0s; waited 10.0s; quiet for 0.4s (output redirected to a file is not shown here: read it with read_file)
  Run: 2 vCPU, 4096 MiB; operationId test-7
  Output:
  …
→ read_process {"executionId": "exe-…", "until": "exit", "waitSeconds": 50}
← Execution exe-… (label: unit tests) is the handle for this run; next: read_process executionId=exe-… cursor=c2 (until: "exit" waits for the end)
  Running for 60.3s; waited 50.0s; quiet for 1.2s (output redirected to a file is not shown here: read it with read_file)
  Shown: bytes 18211–42787 of 42787; the 18211 earlier bytes are not shown (from: "start" reads them)
  Output:
  …
→ read_process {"executionId": "exe-…", "until": "exit", "waitSeconds": 50}
← Execution exe-… (label: unit tests) is the handle for this run; final result; nothing after this page
  Exited with code 1 in 95.1s
  Shown: bytes 99853–124429 of 124429; the 99853 earlier bytes are not shown (from: "start" reads them)
  Output:
  …the end of the output: the failures and the summary
```

Each `until: "exit"` call waits up to 50 seconds. Keep calling until the first line says `final result`. Do not put `sleep` loops inside another `exec_command` to wait. `waited` is how long the call waited; `quiet for` is how long since the command last wrote to stdout or stderr, so a command that writes only to a log looks quiet here.

A client waiting on an MCP task does this waiting itself. The task's result is the same `until: "exit"` page, and cancelling the task stops the command as `terminate_process` does.

## Reading the rest of the output

The `until: "exit"` page is the end of the retained output. A `Shown:` line means more output is retained than the page shows. Read it instead of running the command again:

```text
→ read_process {"executionId": "exe-…", "from": "start"}
← Execution exe-… (label: unit tests) is the handle for this run; final result; the rest: read_process executionId=exe-… cursor=c3
  Exited with code 1 in 95.1s
  Shown: bytes 0–18432 of 124429, then the last 6120 bytes (118309–124429) after the "[… 99877 bytes not shown; line break added …]" marker; rest: the call on line 1; end: read_process executionId=exe-… from: "end"
  Output:
  …the first page
  [… 99877 bytes not shown; line break added …]
  …the end of the output
→ read_process {"executionId": "exe-…", "cursor": "c3"}
← Execution exe-… (label: unit tests) is the handle for this run; final result; the rest: read_process executionId=exe-… cursor=c4
  Exited with code 1 in 95.1s
  Shown: bytes 18432–43008 of 124429; 81421 bytes after are unread (the last 6120 of them were shown as an earlier result's tail); rest: the call on line 1; end: read_process executionId=exe-… from: "end"
  Output:
  …the next page
```

The first page of an ended run whose output does not fit, whether from `exec_command` or `from: "start"`, gives up to a quarter of its space to the end of the output, after a marker line the `Shown:` line names; the marker is the server's, not the command's. The cursor still continues from the first part, so paging on reaches those last bytes again. Make the call on each result's first line in turn until it says `nothing after this page`. `from: "end"` reads the last page again. A result is whole only when it has no `Shown:` line and no `Output loss` line.

## When output was dropped

The server keeps up to 256 MiB of output per command and 2 GiB across all commands. Past either limit it drops the newest output and adds a line such as `Output loss: <n> bytes dropped (<reason>)`:

```text
→ read_process {"executionId": "exe-…", "until": "exit", "waitSeconds": 50}
← Execution exe-… is the handle for this run; final result; nothing after this page
  Exited with code 2 in 41.0s
  Shown: bytes 268410880–268435456 of 268435456; the 268410880 earlier bytes are not shown (from: "start" reads them)
  Output loss: 1048576 bytes dropped (transcript limit)
  Output:
  …the end of what was kept, not the end of the output
```

`nothing after this page` means nothing more was kept, not that nothing was lost. Paging cannot recover it: the end of the output, with the failures and the summary, was never kept, and the page you have is the end of what was kept. Run the command again with its output sent to a log under `/mnt/archil`, print only what you need to stdout, and end the command with the log's last lines (afterwards, `read_file` with `from: "end"` reads the log's end and `grep` searches it, without starting compute):

```bash
cd /mnt/archil/repo
yarn build > /mnt/archil/logs/build.log 2>&1; status=$?
tail -n 40 /mnt/archil/logs/build.log
exit "$status"
```

## Keeping the answer on stdout

Output sent to a file never reaches `read_process`. When a command must write a log, end the command by printing what you need and keep its exit code:

```bash
cd /mnt/archil/repo
yarn test > /mnt/archil/logs/test.log 2>&1; status=$?
tail -n 40 /mnt/archil/logs/test.log
exit "$status"
```

Or stream it to both: `yarn test 2>&1 | tee /mnt/archil/logs/test.log`. Commands run with pipefail on, so the pipeline still exits with `yarn test`'s failure.

## After a lost reply from exec_command

`Connection closed`, a client timeout, `OUTCOME_UNKNOWN` or `STALE_HANDLE` means the command may have started. Look it up first:

```text
→ list_processes {"operationId": "test-7", "includeCompleted": true}
← Operation test-7: found on this server instance
  - exe-… (unit tests): cd /mnt/archil/repo && yarn test
    running for 42.0s, quiet for 3.1s, 9120 bytes output
    Run: 2 vCPU, 4096 MiB; operationId test-7
```

The server keeps operations in memory, so what the lookup says depends on what it still holds:

- `found`: follow it with `read_process` using the execution ID shown. Copy the ID exactly. Calling `exec_command` again with the same `operationId` and the same arguments also returns it, marked `(replayed)`, and nothing new runs. That includes a record that shows `Failed to start`, even `Failed to start: OUTCOME_UNKNOWN`: sending it again returns the same failure. Check its effects on disk, then retry with a new `operationId`.
- `expired on this server instance (its record was discarded; this does not prove the command never ran)`: the command ran long enough ago that its record is gone. Check its effects on disk (the files it writes, `git log`, its log under `/mnt/archil`) before running it again.
- `not found on this server instance (a missing record does not prove the command never ran)`: the server never saw it, has restarted since, or discarded the record so long ago that it no longer remembers the ID (it remembers the last 1,024 discarded operations). Running it again, even with the same `operationId`, starts a new execution, so check its effects first.

A replayed failed start looks like this; `the command did not run` is why a new `operationId` is safe once its effects are checked:

```text
→ exec_command {"command": "./deploy.sh", "operationId": "deploy-3", "timeoutSeconds": 3600}
← Execution exe-… (replayed) is the handle for this run; final result; nothing after this page
  Failed to start: OUTCOME_UNKNOWN — Sandbox creation had an unknown outcome: socket closed; the command did not run
  Run: 2 vCPU, 4096 MiB; operationId deploy-3
  Cleanup unverified: a sandbox may have been created; ownership reconciliation continues.
```

The same `operationId` with different arguments fails with `OPERATION_CONFLICT` and starts nothing. Use a new `operationId` for a different command. Without an `operationId`, call `list_processes {"includeCompleted": true}` and match it by its `label` and the command's first line. Without `includeCompleted`, the listing leaves out finished runs and says how many, as in `Executions on this server instance (srv-…): <n> listed; <n> completed hidden (includeCompleted: true)`.

A label or a unique ID suffix works wherever an execution ID does, except for tasks:

```text
→ read_process {"executionId": "unit tests", "until": "exit", "waitSeconds": 50}
→ terminate_process {"executionId": "9a8b7c6d"}
```

`EXECUTION_AMBIGUOUS` lists every execution the reference matched; read or stop the one you mean by its full ID. `EXECUTION_NOT_FOUND` means the record was discarded or the reference is wrong; its candidates are the executions whose ID or label is one or two characters off. When one is strictly nearest, the error asks `did you mean <id> ("<label>", <state>)?` and returns it as `suggestedExecutionId`: retry with it only if it is the execution you meant. On a tie it lists every near candidate and suggests none. A candidate marked as run by another server instance cannot be read or stopped from here. `STALE_HANDLE` means a full ID from another server instance that neither this server nor the registry in its state directory knows. In all three cases use `list_processes` and check effects on disk; do not restart the command automatically.

`CURSOR_INVALID` from `read_process`, `write_stdin` or `terminate_process` carries `lastCursor`, the cursor at the execution's newest output. Reading from it skips anything you have not yet seen; to keep your place, use the cursor from the latest result instead. The two causes read differently: `was not issued for this execution by this server instance` (another execution's cursor, or one from an earlier server instance) and `is beyond the retained output`. A record from another instance gets no `lastCursor`.

`CAPACITY_EXCEEDED` names the executions holding slots and why. An ended execution waiting for cleanup, and an unknown one, free their slot by themselves (an unknown serverless outcome 60 seconds after its deadline); reading a result frees nothing. Stop only a running execution of your own that you no longer need.

## After a restart or reconnect

The client may restart the server, for example on `Connection closed`. The new server keeps the earlier one's executions in its state directory: look before rerunning anything.

```text
→ list_processes {"operationId": "test-7", "includeCompleted": true}
← Operation test-7: found on this server instance
  - exe-… (unit tests)
    exited with code 0 in 412.0s, from an earlier server instance, no output kept
```

`read_process` on that ID (or an ID suffix) gives the status only: the output stayed with the earlier server. Read the command's own log or result files with `read_file`. A run the earlier server stopped at shutdown reads `Stopped by server shutdown`; one that was still running when it died reads `Outcome unknown after …: The server instance ended while it was running`. Records of another server that is still running on the same state directory say `from another live server instance` and cannot be stopped from here. A server that started while the earlier one was still shutting down finds its executions a few seconds after it exits.

## Outcome unknown

A state line `Outcome unknown after <t>: <reason>`, such as a lost connection to the command, means the server lost track of it. It may have run to the end, and its writes are unconfirmed:

```text
→ read_process {"executionId": "exe-…", "until": "exit", "waitSeconds": 50}
← Execution exe-… is the handle for this run; final result; nothing after this page
  Outcome unknown after 31.0s: The connection to the execution was lost before its exit was observed; the command may have run — look it up with list_processes operationId=build-42, then call exec_command with the same operationId and arguments to rejoin it rather than start a second run; last contact 4.0s ago
  Durability unverified: the execution's writes could not be confirmed — files this command wrote may be incomplete; check them with stat_file or read_file before relying on them
  Output:
  …
```

If you set the `operationId`, the line says to call `exec_command` with the same `operationId` and arguments to rejoin the run. If you did not, it says no `operationId` was set and a rerun starts a second command, so check its side effects first. The elapsed time stops at the last contact, and `last contact <t> ago` says how long ago that was. A lost serverless connection stops the command on Archil's side, so an unknown outcome usually means it was cut short. If the command did finish, it left its exit status on the disk, and the next `read_process` or `list_processes` before its deadline plus a minute turns the result into `Exited with code …` (durability still unverified). Otherwise the outcome stays unknown. A stop on it says `not delivered`: nothing is left to stop. Check its effects on disk before running it again.

## After an uncertain file write

The file tools already read a file back when a write's reply fails. They resend only when that read proves the write did not land, and report `OUTCOME_UNKNOWN` only when they cannot tell what happened. `WRITE_NOT_APPLIED` means nothing was written: wait the `waitSeconds` it gives, then send the same call again.

Guard every write of a file you have read. Pass the `Content MD5` from `read_file`, or from your previous `write_file` or `edit_file` result, as `expectedEtag`:

`write_file {"path": "repo/src/app.ts", "content": "…", "expectedEtag": "<Content MD5>"}`

`edit_file {"path": "repo/src/app.ts", "edits": [{"oldText": "…", "newText": "…"}], "expectedEtag": "<Content MD5>"}`

If the file changed since, or no longer exists, the call is refused with `FILE_CHANGED` and nothing is written. The error's `contentMd5` is the current value: read the file again, redo the change against what is there, and retry with that value. One exception: if that `contentMd5` equals the `sentMd5` of your earlier `WRITE_NOT_APPLIED` or `OUTCOME_UNKNOWN` for the file, your earlier write landed late. The change is already there; do not make it twice. Keep the guard on. Do not pass the `ETag` instead: it can be stale (see [disk-behaviour.md](disk-behaviour.md)), and the guard compares content.

**After `OUTCOME_UNKNOWN`:** the error carries `sentMd5`, `beforeMd5` when the server read the file first, and what its read-back saw.

```text
→ read_file {"path": "repo/src/app.ts"}
```

- When the error carries `preWriteEtag`, call `stat_file` on the path first: the same ETag means the write did not land, a different one means it did. It is absent when that comparison could not settle it; then use the content MD5 below.
- `Content MD5` equal to `sentMd5`: the write landed; you are done.
- Equal to `beforeMd5`: it did not land. A guarded call can be retried with the same `expectedEtag`, which is refused if the first attempt landed after all.
- Anything else: something else changed the file. Read it and redo your change against the new text.

An unguarded `write_file` over an existing file reports no `beforeMd5`, because the server read nothing first. Compare with `sentMd5` and write again only if it differs, this time with `expectedEtag`.

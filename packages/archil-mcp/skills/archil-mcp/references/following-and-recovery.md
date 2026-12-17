# Following commands and recovering from lost replies

## Positions in read_process

`read_process` never consumes output: any read can be repeated. Pick its start with one of these.

| You pass | The page starts at | Use it to |
|---|---|---|
| `cursor` (the previous `Next cursor`) | exactly where the last page stopped | read everything in order |
| `from: "start"` | the earliest retained byte | replay from the beginning |
| `from: "end"` | the last `maxOutputBytes` of output | read failures and summaries |
| `until: "exit"` alone | the end of the retained output, once the command ends or `waitSeconds` passes | wait for the result; a task's result is this page |
| nothing | the current end; only output new to this call | watch live progress |

`cursor` cannot be combined with `from`. A read that skips earlier output says `<n> earlier bytes skipped (from: "start" reads them)`, so an ended command read with no position shows an empty page and that count.

## Waiting for a long command without a task

When `exec_command` returns `Running for …` with an execution ID, follow it:

```text
→ exec_command {"command": "cd /mnt/archil/repo && yarn test", "operationId": "test-7", "label": "unit tests", "timeoutSeconds": 1200}
← Execution: exe-…
  Running for 10.0s
  Next cursor: c1
  Output:
  …
→ read_process {"executionId": "exe-…", "until": "exit", "waitSeconds": 50}
← Execution: exe-…
  Running for 60.3s; 18211 earlier bytes skipped (from: "start" reads them)
  Next cursor: c2
  Output:
  …
→ read_process {"executionId": "exe-…", "until": "exit", "waitSeconds": 50}
← Execution: exe-…
  Exited with code 1 in 95.1s; 120333 earlier bytes skipped (from: "start" reads them)
  Output:
  …the end of the output: the failures and the summary
```

Each `until: "exit"` call waits up to 50 seconds. Keep calling until the state line says the command ended. Do not put `sleep` loops inside another `exec_command` to wait.

A client waiting on an MCP task does this waiting itself. The task's result is the same `until: "exit"` page, and cancelling the task stops the command as `terminate_process` does.

## Reading the rest of the output

The `until: "exit"` page is the end of the retained output. `<n> earlier bytes skipped` and `<n> bytes unread` both mean more output is retained than the page shows. Read it instead of running the command again:

```text
→ read_process {"executionId": "exe-…", "from": "start"}
← Execution: exe-…
  Exited with code 1 in 95.1s; 103949 bytes unread
  Next cursor: c3
  Output:
  …the first page
→ read_process {"executionId": "exe-…", "cursor": "c3"}
```

Pass each `Next cursor` in turn. `from: "end"` reads the last page again. A result is whole only when it reports neither `bytes unread` nor `earlier bytes skipped`, and has no `Output loss` line.

## When output was dropped

The server keeps up to 256 MiB of output per command and 2 GiB across all commands. Past either limit it drops the newest output and adds a line such as `Output loss: <n> bytes dropped (<reason>)`. Paging cannot recover it: the end of the output, with the failures and the summary, was never kept, and the page you have is the end of what was kept. Run the command again with its output sent to a log under `/mnt/archil`, print only what you need to stdout, and end the command with the log's last lines (afterwards, `read_file` with `from: "end"` reads the log's end and `grep` searches it, without starting compute):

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
← Operation test-7: found
  - exe-… (unit tests): cd /mnt/archil/repo && yarn test
    running for 42.0s, 9120 bytes output
```

The server keeps operations in memory, so what the lookup says depends on what it still holds:

- `found`: follow it with `read_process` using the execution ID shown. Copy the ID exactly. Calling `exec_command` again with the same `operationId` and the same arguments also returns it, marked `(replayed)`, and nothing new runs. That includes a record that shows `Failed to start`, even `Failed to start: OUTCOME_UNKNOWN`: sending it again returns the same failure. Check its effects on disk, then retry with a new `operationId`.
- `expired (its record was discarded; this does not prove the command never ran)`: the command ran long enough ago that its record is gone. Check its effects on disk (the files it writes, `git log`, its log under `/mnt/archil`) before running it again.
- `not found (a missing record does not prove the command never ran)`: the server never saw it, has restarted since, or discarded the record so long ago that it no longer remembers the ID (it remembers the last 1,024 discarded operations). Running it again, even with the same `operationId`, starts a new execution, so check its effects first.

The same `operationId` with different arguments fails with `OPERATION_CONFLICT` and starts nothing. Use a new `operationId` for a different command. Without an `operationId`, call `list_processes {"includeCompleted": true}` and match it by its `label` and the command's first line.

`EXECUTION_NOT_FOUND` means the record was discarded or the ID is wrong. `STALE_HANDLE` means the handle came from another server instance, so this server has no record of it. In both cases use `list_processes` and check effects on disk; do not restart the command automatically.

## Outcome unknown

A state line `Outcome unknown after <t>: <reason>`, such as a lost connection to the command, means the server lost track of it. It may have run to the end. `read_process` will show nothing more for it. Check its effects on disk before running it again.

## After an uncertain file write

The file tools already read a file back when a write's reply fails, and report `OUTCOME_UNKNOWN` only when they cannot tell what happened. Inspect before retrying.

**edit_file:**

```text
→ stat_file {"path": "repo/src/app.ts"}
```

- ETag equal to the one from your earlier `read_file` or `stat_file`: the edit did not land. Retry it with that ETag:
  `edit_file {"path": "repo/src/app.ts", "edits": [{"oldText": "…", "newText": "…"}], "expectedEtag": "<earlier ETag>"}`
- ETag changed: `read_file` the file. If your edit is there, you are done. If something else changed it, redo the edit against the new text.

`expectedEtag` makes `edit_file` refuse with `FILE_CHANGED`, writing nothing, if the file changed since. It compares the content's MD5 as well as the ETag, because the ETag can be stale (see [disk-behaviour.md](disk-behaviour.md)). A `FILE_CHANGED` that says the ETag matches but the MD5 differs means an earlier write through the mount left the ETag stale: read the file again and edit without `expectedEtag`. An ETag that is not an MD5 is refused, so omit `expectedEtag` for such a file.

**write_file:** it takes no ETag. `read_file` the path and compare it with the content you meant to write. Write again only if it differs. `stat_file` shows whether the file exists, its size and its modification time without reading it.

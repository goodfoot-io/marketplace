# Following commands and recovering from lost replies

## Positions in read_process

`read_process` never consumes output: any read can be repeated. Pick its start with one of these.

| You pass | The page starts at | Use it to |
|---|---|---|
| `cursor` (the previous `Next cursor`) | exactly where the last page stopped | read everything in order |
| `from: "start"` | the earliest retained byte | replay from the beginning |
| `from: "end"` | the last `maxOutputBytes` of output | read failures and summaries |
| `until: "exit"` alone | the end of the output, once the command ends or `waitSeconds` passes | wait for the result |
| nothing | the current end; only output new to this call | watch live progress |

`cursor` cannot be combined with `from`. A read that skips earlier output says `<n> earlier bytes skipped (from: "start" reads them)`, so an ended command read with no position shows an empty page and that count.

## Waiting for a long command (headless clients)

```text
→ exec_command {"command": "cd /mnt/archil/repo && yarn test", "operationId": "test-7", "label": "unit tests", "timeoutSeconds": 1200}
← Running for 10.0s
  Next cursor: c1
→ read_process {"executionId": "exe-…", "until": "exit", "waitSeconds": 50}
← Running for 60.3s …
→ read_process {"executionId": "exe-…", "until": "exit", "waitSeconds": 50}
← Exited with code 1 in 95.1s; 120333 bytes unread
  Next cursor: c9
```

Each `until: "exit"` call waits up to 50 seconds. Keep calling until the state line says the command exited. Do not put `sleep` loops inside another `exec_command` to wait.

A client with MCP tasks does this waiting itself: the task's result is the `until: "exit"` page, and cancelling the task stops the command as `terminate_process` does.

## Reading an exited result's unread bytes

`<n> bytes unread` means more output is retained after the page you got. Nothing was lost. Read it instead of running the command again:

```text
→ read_process {"executionId": "exe-…", "from": "end"}       the summary and failures
→ read_process {"executionId": "exe-…", "cursor": "c9"}     the next page in order
```

A result with no `Next cursor:` line is complete.

## Keeping the answer on stdout

Output sent to a file never reaches `read_process`. When a command must write a log, end the command by printing what you need and keep its exit code:

```bash
set -o pipefail
cd /mnt/archil/repo
yarn test > /mnt/archil/logs/test.log 2>&1; status=$?
tail -n 40 /mnt/archil/logs/test.log
exit "$status"
```

Or stream it to both: `yarn test 2>&1 | tee /mnt/archil/logs/test.log` under `set -o pipefail`.

## After a lost reply from exec_command

`Connection closed`, a client timeout or `OUTCOME_UNKNOWN` means the command may have started. Look it up first:

```text
→ list_processes {"operationId": "test-7", "includeCompleted": true}
```

- Found: follow it with `read_process` using the execution ID shown. Copy the ID exactly.
- Not found: this does not prove it never ran. Calling `exec_command` again with the same `operationId` and the same arguments is safe: if the first call started it, you get that execution back, marked `(replayed)`, and nothing new runs.
- The same `operationId` with different arguments fails with `OPERATION_CONFLICT` and starts nothing. Use a new `operationId` for a different command.
- Without an `operationId`, call `list_processes {"includeCompleted": true}` and match it by its `label` and the command's first line before deciding to run it again.

`EXECUTION_NOT_FOUND` means the record was discarded or the ID is wrong. `STALE_HANDLE` means the server restarted. In both cases use `list_processes`; do not restart the command automatically.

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

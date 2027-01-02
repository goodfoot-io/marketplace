---
name: archil-mcp
description: "Manual for the archil-mcp server's tools on an Archil disk at /mnt/archil. Load it before running commands with exec_command, following a long command with read_process, choosing checkoutPaths for git or test runs, retrying after a lost reply or an uncertain write, or sizing vcpuCount and memSizeMib. It covers the fresh environment of each command, paging output instead of re-running, exit codes that tell the truth, checkouts with git, recovery with operationId and ETags, and known disk behaviour that is not a new bug."
---

# Working on an Archil disk

Read this once per session. Tables and rarer detail are in the files under `references/`.

## Names

- In Claude Code with the server added as `archil`, tools are `mcp__archil__<tool>`, such as `mcp__archil__exec_command`. Other clients use their own prefix.
- Argument names are exact: `exec_command` takes `command`, `edit_file` takes `edits: [{oldText, newText}]`. An `INVALID_ARGUMENT` lists the accepted keys and an example call: resend with those keys.

## Every command starts fresh

- Only `/mnt/archil` persists. `/tmp`, a home directory outside it, packages installed outside it, exports, the working directory and background processes are gone when the command ends.
- Start each command with the `cd` and `export` lines it needs. Keep any file a later call reads, such as a commit message or a log, under `/mnt/archil`.
- Do not start daemons, `nohup` jobs or `&` jobs expecting them to outlive the call. `pgrep` and `pkill` see only the current command's processes.
- Run tools directly. `bash -l` resets `PATH` and drops the toolchain.
- `PATH` comes from the server's `path` setting and project-wide variables from its `env` setting. A command's own `env` replaces a variable of the same name, except `PATH`, which it cannot set: the call fails with `Error INVALID_ARGUMENT: env: cannot set PATH, which would hide the shared tool directories.` and starts nothing. Do what its recovery says: `Extend PATH inside the command (export PATH=/dir:$PATH), or ask the operator to add directories with the path setting.`
- npm, uv, Cargo installs, corepack and the global cache of Yarn 2 and later live in the tools directory on the disk and stay warm. Yarn Classic's `~/.cache/yarn` does not. Caches under `$HOME` or `/tmp` (pip, Go, Gradle, `~/.cache`) start cold every time; caches inside the repository, under `/mnt/archil`, persist.
- Each command also starts with a cold file cache, so batch related steps into one command.
- Read and search files with `read_file`, `grep`, `glob`, `list_files` and `stat_file`, not `cat`, `tail`, `grep -r`, `ls` or `find`: they start no compute.

## Follow a long command; never re-run it to see output

- Set `waitSeconds` (up to 50) on `exec_command` for a command that finishes within 50 seconds.
- If your client is waiting on an MCP task for the command, wait for the task's result.
- Every execution result opens with its handle and what to call next: `Execution exe-… (label: …) is the handle for this run; next: read_process executionId=exe-… cursor=… (until: "exit" waits for the end)` while the command can still change, or `final result` once it cannot. Copy that call; the cursor appears only there.
- If `exec_command` returned `Running for …`, follow it with `read_process`:
  `read_process {"executionId": "exe-…", "until": "exit", "waitSeconds": 50}`, repeated until the first line says `final result`.
- That `until: "exit"` page, like a task's result, is the end of the retained output. Its `Shown:` line says `the <n> earlier bytes are not shown (from: "start" reads them)` when there was more: read the earlier output with `from: "start"`, then the call each result's first line names.
- A read with no `cursor`, `from` or `until` starts at the current end and returns only new output.
- `<n> bytes after are unread` on a `Shown:` line is not truncation. Make the call the first line names (`final result; the rest: read_process executionId=exe-… cursor=…`), or read the summary with `read_process {"executionId": "exe-…", "from": "end"}`. The first page of an ended run whose output does not fit shows the start, a marker line such as `[… <n> bytes not shown; line break added …]`, then the end; the `Shown:` line names that marker. A result is whole only when it has no `Shown:` line and no `Output loss: <n> bytes dropped (<reason>)` line.
- `Output loss` means the server stopped keeping output (past 256 MiB for one command, or 2 GiB across commands) and dropped the newest, so the end, where failures and summaries are, was never kept. Run the command again with its output sent to a log under `/mnt/archil` (`> log 2>&1`, or `| tee log`) and read the log's end with `tail`.
- `read_process` sees only the command's own stdout and stderr. Output redirected to a file is invisible to it, so a running result's `quiet for <t>` says nothing about a command that writes only to a log. Print the summary lines to stdout at the end, or `tee` the log.
- To watch a job whose output goes to a log under `/mnt/archil` (`cmd > /mnt/archil/logs/run.log 2>&1`), check progress with `read_file {"path": "logs/run.log", "from": "end", "limit": 50}` and find failures with `grep {"pattern": "FAIL", "directory": "logs"}`, not `sleep N; tail log` in another `exec_command`: neither starts compute. A tail page names the call that reads the lines before it. `grep` searches a log that is still growing up to its size when the search reached it and says so; read what was appended since with `read_file` `from: "end"`. Keep such a log outside any checkout.

Worked sequences: [references/following-and-recovery.md](references/following-and-recovery.md).

## Exit codes that tell the truth

- Commands run with `pipefail` on and `errexit` off. A pipeline fails when any stage fails, so `make | tail -n 40` reports `make`'s failure, not `tail`'s success. `set +o pipefail` turns it off for one command.
- With pipefail on, `| head` can exit 141 when it stops reading early (`Killed by SIGPIPE (signal 13), reported as exit code 141`), and `git grep` exits 1 when nothing matches. Neither means the search failed.
- `pipefail` does not cover `;`: the next step still runs after a failure, and the exit code is the last command's, so `yarn build > log; echo $?` reports `echo`. Chain dependent steps with `&&`.
- Wrap a step that may hang in `timeout`, such as `timeout 300 yarn test`.
- Stop your own background processes by PID (`kill $!`) or with `terminate_process`. The command's text is outside every process's arguments, so `pkill -f` on it cannot hit the shell running it, but its pattern can match other processes the command started, and `pkill bash` or `kill 0` stops the command's own shell. When a command that runs `kill`, `pkill` or `killall` dies by a signal other than SIGPIPE, the reason ends `(the command ran kill, pkill or killall, which may have stopped its own shell)`.
- An exit code of 128+N names its signal, as in `Exited with code 137 in 12.0s: Killed by SIGKILL (signal 9), reported as exit code 137`. Archil reports some signal deaths as `Ended by signal (exit code -1)` without naming the signal. Either one with little output on a big build is often memory: see Sizing.
- Search file contents with the `grep` tool first: it skips build output, caps matches and says what it did not search. In a shell, cap search output: `git grep -n 'pattern' -- src | head -n 100`. `git grep` skips ignored build output; with `grep -r`, add `--exclude-dir=node_modules` and the build folders. Do not assume `rg` is installed.

## Checkouts

- `checkoutPaths` holds paths exclusively while the command runs and serves file opens beneath them locally. Check out the narrowest subtrees a command writes or reads heavily, such as one worktree for its test run.
- Never check out a path you are about to change with `edit_file` or `write_file`: they fail with `DELEGATION_CONFLICT` while it is held.
- A checkout is exclusive even for readers: two commands that check out the same path queue behind each other. A read-only command needs no checkout.
- Each path must exist before the call. Create it in an earlier call.
- `EROFS` from a write, or `DELEGATION_CONFLICT` at start, usually means another execution holds the path. `EROFS` inside a command beneath another execution's checkout is a checkout hold, not a read-only disk. The error names the holder. `checkoutWaitSeconds` (default 5) sets how long to queue.

Git worktrees, logs and holders: [references/checkouts-and-git.md](references/checkouts-and-git.md).

## Recover without duplicating work

- Set `operationId` and `label` on every command that changes state or runs long.
- After `Connection closed`, a timeout in the client, `OUTCOME_UNKNOWN` or `STALE_HANDLE`, look the command up with `list_processes`, its `operationId` and `includeCompleted` set, before running it again:
  `list_processes {"operationId": "build-42", "includeCompleted": true}`.
  - `found`: follow it with `read_process`. If it shows `Failed to start`, sending it again with the same `operationId` returns the same failure: the command did not run, so retry with a new `operationId`.
  - `expired`: its record is gone. Check its effects on disk (files, `git log`, its log under `/mnt/archil`) before running it again.
  - `not found`: the server never saw it, has restarted since, or discarded it so long ago that it no longer remembers the ID. Running it again starts a new execution, so check its effects first.
- Calling `exec_command` again with the same `operationId` and arguments returns the original execution only while `list_processes` still finds it.
- A state line `Outcome unknown after <t>` means the command may have run to the end, and it names the `list_processes` lookup to make. `read_process` will show nothing more: check its effects before running it again.
- `Failed to start` ends with `the command did not run`. A `Durability` line for unverified or failed writes ends with what to check: the files the command wrote may be incomplete, so `stat_file` or `read_file` them before relying on them.
- Copy execution IDs and cursors exactly from a result's first line. `read_process`, `write_stdin` and `terminate_process` also take the execution's exact `label` or a unique ID suffix of at least 6 characters. An unmatched reference gives `EXECUTION_NOT_FOUND` with near misses as candidates, and one matching several gives `EXECUTION_AMBIGUOUS` with all of them: pick from the candidates, never guess. Never put a secret in a label: labels are kept on disk.
- After a restart or reconnect, do not rerun: a new server lists the earlier server's executions with `list_processes {"includeCompleted": true}` (or the `operationId` lookup) and reads them by ID, status only (`from an earlier server instance, no output kept`). One that was still running when the earlier server died reads `Outcome unknown`.
- `last contact <t> ago` on an unknown outcome says when the server last heard from the command. A lost serverless connection stops the command on Archil's side, so an unknown outcome usually means it was cut short; it turns into `Exited with code …` only if the command left its exit status.
- `stop requested: user (not delivered …)` means the stop reached nothing: there was no live connection to the command, or another live server runs it and only that server can stop it.
- Pass the `Content MD5` from `read_file`, or from your last `write_file` or `edit_file` result, as `expectedEtag` on `write_file` and `edit_file`. A file that changed since is refused with `FILE_CHANGED` and nothing is written: read it again and retry with the `Content MD5` it reports. Never drop the guard to get past a refusal.
- `WRITE_NOT_APPLIED` means nothing was written: wait `waitSeconds`, then retry the same call.
- After `OUTCOME_UNKNOWN` from `write_file` or `edit_file`, if the error carries `preWriteEtag`, `stat_file` the path: the same ETag means it did not land. Otherwise `read_file` the path and compare its `Content MD5` with the error's `sentMd5` (it landed) and `beforeMd5` (it did not). A call made with `expectedEtag` can simply be retried with the same value: it is refused if the first attempt landed.

Calls for each step: [references/following-and-recovery.md](references/following-and-recovery.md).

## Sizing

- `vcpuCount` and `memSizeMib` are independent: more memory adds no CPUs.
- The defaults (2 vCPU and 4096 MiB unless the server sets others) are too small for builds and full test runs, and the default `timeoutSeconds` (120 unless the server sets another) stops long runs. Set all three per command; each parameter's description states the default that applies.
- Size by workload: 1 vCPU and 256-512 MiB for reads and greps, more only for installs, builds and test suites.
- `timeoutSeconds` includes startup and checkout wait.

Table by workload: [references/sizing.md](references/sizing.md).

## Known disk behaviour (upstream, already reported)

- `flock` locks do not exclude other executions. `fcntl` locks are untested: treat them the same way.
- `git status` shows ` M` on unchanged symlinks while `git diff` is empty.
- The file tools cannot follow symlinks: a path through one fails with `SYMLINK_NOT_FOLLOWED` naming the link, and listings mark links as `symlink or special file`. Use the path the link points to, or `readlink` in `exec_command`.
- An ETag can stay unchanged after a write through the mount.
- The first read after a write moves the file's mtime.
- SQLite, LMDB and other mmap or lock-based stores break when two executions open them.
- Git lock files and a shared `.git` have no protection across executions.
- Metadata-heavy work is slow, and so is `rm -rf` outside a checkout: delete with `delete_files`, which starts no compute. `Incomplete` means some is left: make the same call again, or do what its lines say.

Workarounds: [references/disk-behaviour.md](references/disk-behaviour.md). Do not report these as new issues.

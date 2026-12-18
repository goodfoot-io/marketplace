---
name: archil-mcp
description: "Manual for the archil MCP server (mcp__archil__* tools) on an Archil disk at /mnt/archil. Load it before running commands with exec_command, following a long command with read_process, choosing checkoutPaths for git or test runs, retrying after a lost reply or an uncertain write, or sizing vcpuCount and memSizeMib. It covers the fresh environment of each command, paging output instead of re-running, exit codes that tell the truth, checkouts with git, recovery with operationId and ETags, and known disk behaviour that is not a new bug."
---

# Working on an Archil disk

Read this once per session. Tables and rarer detail are in the files under `references/`.

## Names

- Tools are `mcp__archil__<tool>`, such as `mcp__archil__exec_command`.
- Argument names are exact: `exec_command` takes `command`, `edit_file` takes `edits: [{oldText, newText}]`. An `INVALID_ARGUMENT` lists the accepted keys and an example call: resend with those keys.

## Every command starts fresh

- Only `/mnt/archil` persists. `/tmp`, a home directory outside it, packages installed outside it, exports, the working directory and background processes are gone when the command ends.
- Start each command with the `cd` and `export` lines it needs. Keep any file a later call reads, such as a commit message or a log, under `/mnt/archil`.
- Do not start daemons, `nohup` jobs or `&` jobs expecting them to outlive the call. `pgrep` and `pkill` see only the current command's processes.
- Run tools directly. `bash -l` resets `PATH` and drops the toolchain.
- `PATH` comes from the server's `path` setting and project-wide variables from its `env` setting. A command's own `env` replaces a variable of the same name, so never pass `PATH` there: extend it inside the command (`export PATH="$PATH:/mnt/archil/bin"`).
- npm, uv, Cargo installs, corepack and the Yarn cache live in the tools directory on the disk and stay warm. Other caches start cold every time.
- Each command also starts with a cold file cache, so batch related steps into one command.
- Read files with `read_file`, `glob`, `list_files` and `stat_file`, not `cat`, `ls` or `find`: they start no compute.

## Follow a long command; never re-run it to see output

- Set `waitSeconds` (up to 50) on `exec_command` for a command that finishes within a minute.
- A client with MCP tasks gets a task for a command still running. Wait for the task's result; it is the same page `read_process` with `until: "exit"` returns.
- Without tasks (a headless run), follow it with `read_process`:
  `{"executionId": "exe-…", "until": "exit", "waitSeconds": 50}`, or pass the previous `Next cursor` as `cursor`. A read with no `cursor`, `from` or `until` starts at the current end and returns only new output.
- `<n> bytes unread` on an exited result is not truncation. Page it with the `Next cursor`, or read the summary with `{"executionId": "exe-…", "from": "end"}`.
- `read_process` sees only the command's own stdout and stderr. Output redirected to a file is invisible to it. Print the summary lines to stdout at the end, or `tee` the log.
- To check a log's progress from outside, run a short `exec_command` with `tail -n 50 <log>` at 1 vCPU and 256 MiB. Keep such a log outside any checkout.

Worked sequences: [references/following-and-recovery.md](references/following-and-recovery.md).

## Exit codes that tell the truth

- A bare pipeline's exit code is its last command's: `make | tail -n 40` reports `tail`'s success. Start multi-step scripts with `set -o pipefail`. With it on, `| head` can report 141 when it stops reading early.
- `;` always runs the next step. Chain dependent steps with `&&`.
- Wrap a step that may hang in `timeout`, such as `timeout 300 yarn test`.
- Stop your own processes by PID (`kill "$pid"`) or with `terminate_process`. Never `pkill -f` with a pattern from your command: it matches the command's own shell.
- `Ended by signal (exit code -1)` names no signal. With no output on a big build it is often memory: see Sizing.
- Cap search output: `git grep -n 'pattern' -- src | head -n 100`. `git grep` skips ignored build output; with `grep -r`, add `--exclude-dir=node_modules` and the build folders. Do not assume `rg` is installed.

## Checkouts

- `checkoutPaths` holds paths exclusively while the command runs and serves file opens beneath them locally. Check out the narrowest subtrees a command writes or reads heavily, such as one worktree for its test run.
- Never check out a path you are about to change with `edit_file` or `write_file`: they fail with `DELEGATION_CONFLICT` while it is held.
- A checkout is exclusive even for readers: two commands that check out the same path queue behind each other. A read-only command needs no checkout.
- Each path must exist before the call. Create it in an earlier call.
- `EROFS` from a write, or `DELEGATION_CONFLICT` at start, usually means another execution holds the path. `checkoutWaitSeconds` (default 5) sets how long to queue.

Git worktrees, logs and holders: [references/checkouts-and-git.md](references/checkouts-and-git.md).

## Recover without duplicating work

- Set `operationId` and `label` on every command that changes state or runs long.
- After `Connection closed`, a timeout in the client, or `OUTCOME_UNKNOWN`, look the command up with `list_processes`, its `operationId` and `includeCompleted` set, before running it again:
  `list_processes {"operationId": "build-42", "includeCompleted": true}`. Calling `exec_command` again with the same `operationId` and arguments returns the original execution instead of starting a new one.
- Copy execution IDs and cursors exactly. A guessed ID gives `EXECUTION_NOT_FOUND`.
- After `OUTCOME_UNKNOWN` from `edit_file`, call `stat_file` and compare its ETag with the one you read before. Unchanged: retry with `expectedEtag`. Changed: `read_file` to see whether your edit landed.
- After `OUTCOME_UNKNOWN` from `write_file`, `read_file` the path and compare it with what you meant to write. Write again only if it differs.

Calls for each step: [references/following-and-recovery.md](references/following-and-recovery.md).

## Sizing

- `vcpuCount` and `memSizeMib` are independent: more memory adds no CPUs. The defaults are small; each parameter's description states the configured one.
- Size by workload: 1 vCPU and 256-512 MiB for reads and greps, more only for installs, builds and test suites.
- `timeoutSeconds` includes startup and checkout wait.

Table by workload: [references/sizing.md](references/sizing.md).

## Known disk behaviour (upstream, already reported)

- `flock` and `fcntl` locks do not exclude other executions.
- `git status` shows ` M` on unchanged symlinks while `git diff` is empty.
- An ETag can stay unchanged after a write through the mount.
- The first read after a write moves the file's mtime.
- SQLite, LMDB and other mmap or lock-based stores break when two executions open them.
- Git lock files and a shared `.git` have no protection across executions.
- Metadata-heavy work and `rm -rf` of large trees are slow.

Workarounds: [references/disk-behaviour.md](references/disk-behaviour.md). Do not report these as new issues.

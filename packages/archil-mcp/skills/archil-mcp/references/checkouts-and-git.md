# Checkouts and git

## What a checkout does

`checkoutPaths` takes up to 16 existing paths under `/mnt/archil` and holds each exclusively for the life of the command. While it is held:

- file opens beneath it are served locally, so file-heavy commands (test runners, builds, `find`, `tar`) run much faster;
- another execution writing beneath it fails with `EROFS`;
- your own `write_file` and `edit_file` beneath it fail with `DELEGATION_CONFLICT`;
- another command that asks for the same path, or a path overlapping it, waits up to its `checkoutWaitSeconds` (default 5, at most 600) and then fails to start with `DELEGATION_CONFLICT`.

Reads and writes outside the checked-out paths are unaffected, and a command without a checkout can still read beneath one.

## Choosing paths

- Check out the narrowest subtrees the command writes or reads heavily. For a test run in a worktree, that is the worktree, not the repository root or `/mnt/archil`.
- Never check out a path you will change with `edit_file` or `write_file` while the command runs. Make those changes before the command, or inside it.
- A read-only command needs no checkout. Add one only when it opens many files, and do not run two such commands on the same path at once: the second queues behind the first.
- Each path must exist when the call starts. A missing path fails to start with `NOT_FOUND` or `INVALID_ARGUMENT`, names the path and returns it as `startError.missingCheckoutPath`. Create it (`mkdir -p`, or `write_file` on a file inside it) in an earlier call, then start again.
- The disk root itself, and one path nested under another in the same list, are refused with `INVALID_ARGUMENT`.

## When a checkout is refused

`DELEGATION_CONFLICT` at start names the overlapping held paths when Archil lists them, and who holds the checkout: an execution of this server by its execution ID, `label`, status and time in that status, marked `started through this server`, or `another client`. That is why `label` is worth setting. A refused `write_file` or `edit_file` names the holder the same way. The message offers `terminate_process` only for a running execution of this server; a holder that has ended or whose outcome is unknown frees the path by itself once its release is confirmed, so wait.

- The holder is your own earlier command: wait for it, or stop it with `terminate_process`.
- The holder is someone else: wait with a larger `checkoutWaitSeconds`, or work on another path. Do not remove their files.
- `EROFS` inside a command means another execution holds a path you wrote to. It is a checkout hold, not a read-only disk: wait for the holder or write elsewhere; remounting or changing permissions will not help.

`checkoutWaitSeconds` counts against `timeoutSeconds`.

`list_processes {"includeCheckouts": true}` lists every hold Archil has on the disk: path, state (`active`, `pending` or `orphaned`) and holder. The holder is an execution of this server with its label, or `another client`. A pending entry is shown as `queued by` its holder. The disk root `/mnt/archil` is the implicit hold a writing command takes. It does not block the file tools, and it is shown as this server's running executions or as the implicit mount-root delegation. `listing unavailable` means the server could not ask Archil. It does not mean there are no holds.

## Release after the command

Every result of a run with `checkoutPaths` has a `Checkout:` line:

- `held`: the command is running.
- `releasing (checking until …)`: Archil still lists the run's hold or could not be asked. The run has ended, or its connection was lost and the command may still be running. The server checks again every 5 seconds until the time shown.
- `released`: Archil's listing confirms nothing of this run is left. Another holder may still have the paths; `includeCheckouts` shows who.
- `release unconfirmed: …`: checking stopped. The reason names the path still held and by whom, or why Archil could not be asked.

## Writing beneath a hold

`write_file` and `edit_file` take `checkoutWaitSeconds` (default 0, at most 50) to retry while a checkout refuses them with `DELEGATION_CONFLICT`. The first retry comes 1 second after the conflict, so 1 never retries. Retrying stops 10 seconds before the 50-second limit, so values above 40 wait no longer than 40. Each retry reads the file again:

- An edit is applied to what the holder left.
- With `expectedEtag`, a holder's change is refused with `FILE_CHANGED`.
- An unguarded `write_file` replaces whatever the holder wrote.

When the wait runs out, the last `DELEGATION_CONFLICT` is returned, saying how long it waited and how many attempts it made.

## When writes become visible

- A command that ends on its own has its checkout's writes committed once its result is final, unless its durability line says otherwise. A command stopped by `terminate_process` or its deadline may lose writes it had not flushed.
- Writes inside a checkout may not be visible to other executions until then. Put logs and anything others must read mid-run outside the checkout: a log under `/mnt/archil/logs/` can be read with `tail` from another command while the run goes.

## Git

- Commits do not need `.git` checked out. Git writes the index, objects and refs wherever they are.
- A linked worktree (`git worktree add`) shares the main repository's `.git`. A git write in it also writes `.git/worktrees/<name>/` and shared refs in the main repository, outside the worktree's checkout.
- Nothing stops two executions from writing the shared `.git` at once: git's own lock files are the only guard, and they are not reliable on this disk (see [disk-behaviour.md](disk-behaviour.md)). Give each concurrent job its own worktree, and make commits on the main checkout from one execution at a time.
- `git grep` searches tracked files only, so it skips ignored build output.
- Removing a large worktree with `rm -rf` can take many minutes and prints nothing until it ends. First stop every command still using it (check `list_processes`), then remove it in its own call with a generous `timeoutSeconds`, then run `git worktree prune`.

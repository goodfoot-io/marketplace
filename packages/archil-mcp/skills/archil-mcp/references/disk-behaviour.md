# Known disk behaviour

These come from the Archil filesystem, not from this server, and are already reported upstream. Use the workaround; do not file them again.

## Locks do not exclude other executions

A `flock` lock on a file under `/mnt/archil` works between processes inside one command, but a concurrent command in another sandbox acquires the same lock at once, with no error. `fcntl` record locks have not been tested: treat them the same way until they are.

Workaround: run work that must be serialized inside one command. Otherwise give each concurrent job its own files or worktree, or use `checkoutPaths`, the only exclusion across executions.

## Symlinks look modified to git

In any command after the one that created it, `lstat` reports a symlink's size as 4096 instead of its target's length. Git compares that size with its index, so `git status` lists unchanged symlinks as modified (` M`) while `git diff` is empty, and `git update-index --refresh` cannot clear it. `readlink` and following the link are correct.

Workaround: treat ` M` with an empty `git diff` on a symlink as clean. `git add <link>` records the size the disk now reports, which stays clean until the link is recreated. Do not recreate or "fix" the links.

## ETags can go stale

After a file is written through the object API (`write_file`, `edit_file`) and then changed in place by a command, the object ETag keeps the old value. An ETag comparison can pass while the content differs.

Workaround: rely on `edit_file`'s `expectedEtag`, which also compares the content's MD5 and refuses with `FILE_CHANGED`. To tell whether content changed in any other case, compare the content, not the ETag.

## The first read after a write moves mtime

Reading a file for the first time after it was written changes its modification time by a few milliseconds.

Workaround: do not trust mtime comparisons to decide whether a file changed. Tools that cache or rebuild by mtime may rebuild or decline to cache unchanged files; prefer content hashes where the tool allows it.

## Databases must not be shared between executions

SQLite, LMDB and other stores that rely on memory-mapped files or locks lose commits, corrupt their files or die with a bus error (`SIGBUS`, exit 135) when two executions open them at once, even with `fsync`.

Workaround: open such a store from one execution at a time. For a cache that every command opens, keep a private copy in the sandbox (`/tmp`) for the run and copy results back, or give each job its own store path.

## Git lock files and the shared .git

Exclusive file creation is not reliably exactly-once on the disk, so git can fail with `Unable to create '.git/index.lock': File exists` (or `HEAD.lock`) on its first attempt. Nothing else protects a `.git` shared by several worktrees across executions.

Workaround: delete the lock only when no execution on this disk can be running git in that repository: check `list_processes`, and check that the lock file is empty (`wc -c`). If other agents share the repository, wait and retry instead of deleting it. Keep one writer per worktree, and commit on the main checkout from one execution at a time.

## Metadata-heavy work is slow

Outside a checkout, each file open asks the Archil server (about a millisecond), and directory reads and `stat` calls are network round trips too. Walking large trees (`du`, `find`, `cp -a` of `node_modules`, scans of ignored build output) and `rm -rf` of large trees can take many minutes and print nothing meanwhile.

Workaround: use `checkoutPaths` on the subtree for file-heavy commands, exclude build output from searches, avoid copying dependency trees, and give large removals their own call and a generous `timeoutSeconds`. Slow is not hung: check `list_processes` before assuming a lock.

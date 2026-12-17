---
name: archil-mcp
description: How Archil disks perform and how shell commands run under archil-mcp. Load before running shell commands with exec_command, especially file-heavy ones (test runners, linters, find, tar) on /mnt/archil.
---

Opening a file on an Archil disk asks the Archil server each time (about a millisecond), except beneath a `checkoutPaths` checkout, where the client answers locally, so file-heavy commands run markedly faster with `checkoutPaths` on the narrowest subtrees they read.

## Shell habits

- Chain dependent steps with `&&`. Commands run with `pipefail` on but `errexit` off, so after `;` the next step still runs and the exit code is the last command's: `yarn build > log; echo $?` reports `echo`, not the build.
- `pipefail` makes a pipeline fail when any stage fails, so `rg foo | wc -l` with `rg` missing no longer exits 0. It also means `| head` can give exit code 141 (SIGPIPE) when the producer keeps writing after `head` stops reading; `set +o pipefail` turns it off for one command.
- Stop your own background processes by PID (`kill $!`) or with `terminate_process`, never `pkill -f` on text from the command: the pattern can match other commands of yours, and `pkill bash` or `kill 0` stops the command's own shell.

# Sizing a command

`vcpuCount` (1-32) and `memSizeMib` (256-65536) are set independently: more memory adds no CPUs, and more CPUs add no memory. The defaults are too small for builds and full test runs. The package defaults are 2 vCPU, 4096 MiB and a `timeoutSeconds` of 120, which stops a long run; a server can configure others, and each parameter's description states the default that applies. Set all three per command.

Set them per command, by what the command does:

| Workload | vCPU | Memory |
|---|---|---|
| Reads, `git log`, `git grep`, `tail` of a log | 1 | 256-512 MiB |
| Formatting or checking a few files | 2 | 2 GiB |
| A dependency install, a single package's build or tests | 4-8 | 4-8 GiB |
| A full repository validation or a large compile | 16 | 32 GiB |

Do not copy a large size onto every call: a `tail` does not need 8 vCPU.

## Signs of too little memory

- `Killed by SIGKILL (signal 9), reported as exit code 137`, or `Ended by signal (exit code -1)`, with little or no output from a build, compiler or test run.
- `RangeError: Array buffer allocation failed`, or a compiler or test worker that dies without an error message.

Run it again once with more `memSizeMib` before looking for other causes.

## Time

- `timeoutSeconds` includes environment startup and checkout wait. At the deadline the command is stopped: output so far is kept, but writes not flushed with `fsync` may be lost. Split multi-step work across calls.
- Archil decides the longest `timeoutSeconds`. A budget it does not accept shows `Failed to start` with its message, and the command did not run: use a budget within the range it names.
- A full validation can take more than ten minutes even with warm caches. Set `timeoutSeconds` for the slowest expected run, not the typical one.

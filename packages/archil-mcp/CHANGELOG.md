# @goodfoot/archil-mcp npm package changelog

## 0.1.0
- Added the initial release: a stdio MCP server that exposes one existing Archil disk through ten tools. Five handle the shell lifecycle (`exec_command`, `read_process`, `write_stdin`, `terminate_process`, `list_processes`) and five are native file tools (`read_file`, `write_file`, `list_files`, `stat_file`, `glob`)
- Added automatic routing: commands of 300 seconds or less with no stdin, terminal or cancellation run as streamed serverless executions, and every other command runs in a fresh dedicated sandbox that is stopped and deleted after the command
- Added polled, bounded output with HMAC-sealed cursors, exact output-loss accounting, terminal (PTY) mode and acknowledged stdin delivery
- Added durability and cleanup reporting kept separate from exit status: serverless commands end with an in-guest flush barrier that the server verifies through the object API, and dedicated sandboxes are confirmed by a clean stop before deletion
- Added orphan protection: labeled sandboxes, a private ownership ledger with an exclusive state lock, startup reconciliation and a 30-second shutdown cleanup grace
- Added shared npm, uv and Cargo install prefixes under `/mnt/archil/.tools`, placed on `PATH` in every execution
- Defaulted the guest image to `node:24-bookworm` pinned by digest, which has no uv or Cargo, until the curated runtime image is released

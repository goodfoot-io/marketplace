# @goodfoot/archil-mcp npm package changelog

## 0.6.0
- Added `archil-mcp init`, an interactive setup wizard with no options. It asks for the API key and region, checks the key, lets you enter a disk ID or leave it blank to create a new disk after a confirmation, then writes `./archil-mcp.json` and `./.env.archil` (mode 600) in the working directory, offers to add `.env.archil` to `.gitignore`, and checks the result. Existing files are updated in place, and every change is shown and confirmed first. The missing-key error now suggests running it
- Added the `path` setting (`--path`, `ARCHIL_MCP_PATH`, or an array in `archil-mcp.json`) for directories to put on `PATH` in every command. Entries are absolute guest paths; the placeholder `"$PATH"` marks where the default PATH goes, and without it the list replaces PATH
- Added Tab completion to the interactive shell: built-ins, common commands and programs in the disk's tool directories and `path` directories for the first word, and disk files and folders after it (`cd` offers folders only). Completion reads the object listing and never starts an execution environment
- Made the MCP server answer `initialize` at once. It loads the Archil SDK, checks the key, disk and object access, and reconciles leftover environments in the background; each tool call waits for those checks and returns their failure as a tool error instead of the server exiting. Only local problems (configuration, state lock, log, spool) still stop startup. The shell shows its prompt at once in the same way
- Made commands start faster: each command loads only the modules it needs (`--version`, `--help` and `config` load no SDK), Node's compile cache is turned on, `cp` runs its two checks together, and new executions are polled from 100 ms rather than every second
- Showed tool calls better in Claude Code: shorter tool titles ("Shell", "Read output", "Send input", "Stop execution"), progress messages for calls that take longer than half a second (the command's `label` or first line, or the path or execution waited on), and `exec_command`'s `label` placed right after `command`
- Added diagnostic log events for each execution phase and for the startup checks, with elapsed times

## 0.5.0
- Added `.env.archil` and `.env` files: `ARCHIL_API_KEY` and any other option's `ARCHIL_` variable are read from them in the working directory, or beside a file named with `--config`, so a directory holding `archil-mcp.json` and `.env.archil` starts with no flags or environment variables. `.env.archil` wins over `.env`; both rank below the real environment and above `archil-mcp.json`. `--env-file=<path>` reads one named file and `--no-env-file` reads none
- Kept env files safe: values are literal and never added to the process environment, a working-directory env file cannot set `ARCHIL_BASE_URL` or `ARCHIL_S3_BASE_URL`, a world-writable file is refused, a file other users can read draws a warning, and startup names the file the API key came from
- Showed env files and the settings they supply in `archil-mcp config`, and listed the recognised variables in docs/configuration.md

## 0.4.0
- Added the `archil-mcp.json` config file for settings other than credentials, using the camelCase option names plus a `cp` section (`parallel`, `exclude`). `./archil-mcp.json` is merged key by key over `~/.config/archil-mcp.json` (or `$XDG_CONFIG_HOME/archil-mcp.json`); `--config=<path>` or `ARCHIL_MCP_CONFIG` reads one named file instead. Options and environment variables still take precedence
- Refused credentials in config files: unknown keys, credential-like keys and values that look like an API key are errors, and a project file cannot set `baseUrl` or `s3BaseUrl`
- Added `archil-mcp config`, which shows every effective setting and its source without contacting Archil
- Published `archil-mcp.schema.json`, a JSON Schema for the config file generated from the same key table the parser uses

## 0.3.0
- Added `archil-mcp cp`, which copies files and directories between your computer and the disk through Archil's object API, written `archil-mcp cp [options] SOURCE... DEST` with disk paths as `archil:PATH`. It follows `cp` placement rules, replaces existing files by default, and supports `-r`, `-p`, `-n`, `-L`, `--exclude`, `--dry-run`, `-j`, `-q`, `-v` and `-` for stdin or stdout
- Made each copied file appear in one step: uploads over 64 MiB go in 16 MiB parts, downloads are renamed into place, failed requests are retried and a download whose connection drops resumes where it stopped
- Fixed the error for a write whose path runs through an existing file: it is now `NOT_DIRECTORY` instead of `IS_DIRECTORY`

## 0.2.0
- Added `archil-mcp shell`, a command-line shell on the disk. Each line runs once as a fresh serverless execution, exactly as `exec_command` runs it, while the shell keeps the working directory and exported variables between lines
- Added the shell's built-in commands (`cd`, `pwd`, `export`, `unset`, `help`, `exit`), script mode for piped input, `--command` for a single line, and exit statuses 124 (deadline), 125 (could not start) and 130 (stopped following)
- Gave the shell its own default state directory, `<state-base>/archil-mcp/<disk-id>-shell`, so it can run beside an MCP server for the same disk

## 0.1.0
- Added the initial release: a stdio MCP server that exposes one existing Archil disk through ten tools. Five handle the shell lifecycle (`exec_command`, `read_process`, `write_stdin`, `terminate_process`, `list_processes`) and five are native file tools (`read_file`, `write_file`, `list_files`, `stat_file`, `glob`)
- Added automatic routing: commands of 300 seconds or less with no stdin, terminal or cancellation run as streamed serverless executions at the requested size, and every other command runs in a fresh dedicated sandbox that is stopped and deleted after the command
- Added polled, bounded output with HMAC-sealed cursors, exact output-loss accounting, terminal (PTY) mode and acknowledged stdin delivery
- Added durability and cleanup reporting kept separate from exit status: serverless commands end with an in-guest flush barrier that the server verifies through the object API, and dedicated sandboxes are confirmed by a clean stop before deletion
- Added orphan protection: labeled sandboxes, a private ownership ledger with an exclusive state lock, startup reconciliation and a 30-second shutdown cleanup grace
- Added shared npm, uv and Cargo install prefixes under `/mnt/archil/.tools`, placed on `PATH` in every execution
- Defaulted the guest image to `node:24-bookworm` pinned by digest, which has no uv or Cargo
- Added setup guides for Claude Code, Claude Desktop, Codex CLI, OpenCode, Antigravity, VS Code, ChatGPT and the OpenAI Agents SDK
- Added `yarn run docs`, which generates the tool reference, option list, error table and `docs/tools.json` from source

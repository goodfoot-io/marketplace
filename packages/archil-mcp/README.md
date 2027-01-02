# Archil MCP

`@goodfoot/archil-mcp` is an MCP server that gives an AI assistant a shell and a file system on one of your [Archil](https://docs.archil.com/) disks. The assistant runs commands in Archil's cloud compute with the disk mounted at `/mnt/archil`, and reads and writes files on the same disk directly. Nothing runs on your own machine except this small server, which your MCP client starts for you.

It provides thirteen tools:

- **Shell:** `exec_command`, `read_process`, `write_stdin`, `terminate_process`, `list_processes`
- **Files:** `read_file`, `write_file`, `edit_file`, `delete_files`, `list_files`, `stat_file`, `glob`, `grep`

Every command starts in a fresh environment, so only what is written to the disk carries over between commands. Tools installed with `npm install --global` land on the disk and stay available to later commands.

The same package also gives you commands of your own: [`archil-mcp init`](#quick-setup) to set up a project, [`archil-mcp shell`](#interactive-shell) to run commands on the disk, and [`archil-mcp cp`](#copying-files) to copy files between your computer and the disk.

**Contents:** [Before you start](#before-you-start) · [Credentials and settings](#credentials-and-settings) · [Add it to your client](#add-it-to-your-client) · [How commands run](#how-commands-run) · [Interactive shell](#interactive-shell) · [Copying files](#copying-files) · [Tools](#tools) · [Limitations](#limitations) · [More documentation](#more-documentation)

## Before you start

You need:

1. **Node.js 22.19.0 or later** on the machine where your MCP client runs. The client launches the server with `npx`.
2. **An Archil API key.** Create one in the Archil console. Keys start with `key-` and belong to one region.
3. **A disk** in a region that has compute (or let [`init`](#quick-setup) create one): `aws-us-east-1`, `aws-us-west-2` or `aws-eu-west-1`. Note its ID (for example `dsk-0123456789abcdef`). `gcp-us-central1` has storage only and is refused.

### Quick setup

In your project directory, run the setup wizard:

```bash
npx -y @goodfoot/archil-mcp init
```

It asks for your API key (hidden as you type) and region, checks the key, then asks for a disk ID from the list it shows; leave it blank to create a new disk after confirming its name. An optional step, skipped with Enter, sets the owner of files the file tools write, whether commands run as that owner, and static environment variables for every command. In a directory that is already set up, Enter keeps the stored key, the configured disk and every optional setting. It writes `./archil-mcp.json` and `./.env.archil` (the key only, mode 600), offers to add `.env.archil` to `.gitignore`, checks the result as the server would at startup, and prints the command that adds the server to Claude Code. Existing files are updated only after you confirm the changes. Details are in [docs/configuration.md](docs/configuration.md#setup-wizard).

### Try it by hand

Try it from a terminal first. The server talks MCP over stdin and stdout, so on success it waits silently; press Ctrl-C to stop it. A problem with the key, region or disk is printed on stderr, but the server keeps running and returns that failure from each tool call, so an MCP client shows it. Only a local problem (configuration, the state directory, the log or the spool directory) ends the process, with exit code 2 for configuration and 1 for the others.

```bash
export ARCHIL_API_KEY=key-...            # your API key
npx -y @goodfoot/archil-mcp --disk-id=dsk-0123456789abcdef --region=aws-us-east-1
npx -y @goodfoot/archil-mcp --help       # every option; needs no credentials
```

## Credentials and settings

The server reads its settings from command-line options, environment variables, optional [env files](#env-files) and an optional [config file](#config-file). A command-line option wins over the matching environment variable, which wins over the env files, which win over the config file.

| Setting | How to set it | Default |
|---|---|---|
| API key | `ARCHIL_API_KEY`, in the environment or an env file **only** | Required |
| Disk | `--disk-id=<id>` or `ARCHIL_DISK_ID` | Required |
| Region | `--region=<region>` or `ARCHIL_REGION` | `aws-us-east-1` |
| Image | `--base-image=<ref>` or `--image-id=<id>` (or `ARCHIL_BASE_IMAGE` / `ARCHIL_IMAGE_ID`) | `node:24-bookworm`, pinned by digest |
| Command size and budget | `--vcpu-count`, `--mem-size-mib`, `--timeout-seconds` | 2 vCPU, 4096 MiB, 120 s |
| Result size | `--result-bytes=<n>` or `ARCHIL_MCP_RESULT_BYTES` | 40,000 bytes |

The API key is deliberately not accepted as a command-line option, because arguments are visible to other processes and are often saved in shared config files. Give it to the server through your client's `env` setting, or put it in the project's [`.env.archil`](#env-files). Where the client can, reference a variable from your own environment rather than pasting the key into a config file; each client section below shows how.

The key never reaches the commands the assistant runs, and it is removed from error messages and logs. The full list of options, local state and exit codes is in [docs/configuration.md](docs/configuration.md).

### Config file

Everything except the API key can also go in `archil-mcp.json`, using the camelCase option names:

```json
{
  "$schema": "https://unpkg.com/@goodfoot/archil-mcp/archil-mcp.schema.json",
  "diskId": "dsk-0123456789abcdef",
  "region": "aws-us-west-2",
  "vcpuCount": 4,
  "env": { "NODE_ENV": "test" },
  "cp": { "parallel": 16, "exclude": ["node_modules/", "*.log"] }
}
```

- **Where:** `./archil-mcp.json` in the directory the process starts in, merged key by key over your user file, `~/.config/archil-mcp.json` (or `$XDG_CONFIG_HOME/archil-mcp.json`). `--config=<path>` or `ARCHIL_MCP_CONFIG` reads one named file instead.
- **Precedence:** command-line option, then environment variable, then `.env.archil`, then `.env`, then the project file, then the user file, then the default.
- **Variables for every command:** `env` sets environment variables for every command. Values are used exactly as written, with no `$` expansion; the project and user files merge variable by variable, and a call's own `env` wins. See [variables for every command](docs/configuration.md#working-directory-and-shared-tools).
- **Commands as the file owner:** commands run as root. With `fileUid` and `fileGid` set, `"commandUser": "file-owner"` runs them as that account instead, so files they create get the same owner as those the file tools write; it needs an image that starts commands as root and has `setpriv`, as the default image does. See [file owner](docs/configuration.md#file-owner).
- **Instructions for the model:** `instructions` adds your own text after the server's built-in instructions, which Claude Code puts in the session context when the server connects. A project file's text replaces the user file's, and no length limit is set, though Claude Code accepts 4,096 characters in all and the built-in text keeps to half of that. See [instructions for the model](docs/configuration.md#instructions-for-the-model).
- **No secrets:** a file holding an API key, a credential-like key or an unknown key is refused. A project file also cannot set `baseUrl` or `s3BaseUrl`, since those decide where your key is sent; put them in the user file.
- **Check it:** `npx -y @goodfoot/archil-mcp config` prints every effective setting and where it came from, without contacting Archil or printing the key.

The `$schema` line gives your editor completion. Details are in [docs/configuration.md](docs/configuration.md#config-file).

### Env files

The API key, and any other `ARCHIL_` setting, can come from a `.env.archil` or `.env` file in the same directory. With both files in place, the server starts with no flags or environment variables:

```text
project/
├── archil-mcp.json     {"diskId": "dsk-0123456789abcdef"}
└── .env.archil         ARCHIL_API_KEY=key-…
```

- **Where:** the working directory, or the directory of a file named with `--config`. `.env.archil` wins over `.env`. `--env-file=<path>` reads one named file instead; `--no-env-file` reads none.
- **Precedence:** your real environment always wins, so a file cannot replace a key you already export. Env files win over `archil-mcp.json`.
- **What is read:** only Archil variables (`ARCHIL_API_KEY`, `ARCHIL_DISK_ID`, `ARCHIL_REGION`, `ARCHIL_MCP_*`, ...), as literal `NAME=value` lines with no `$VAR` expansion. Other names in a shared `.env` are ignored, and nothing is added to the process environment.
- **Security:** an env file in the working directory cannot set `ARCHIL_BASE_URL` or `ARCHIL_S3_BASE_URL`. A world-writable file is refused, and one other users can read draws a warning: run `chmod 600 .env.archil`. When the key comes from a file, startup prints `archil-mcp: using ARCHIL_API_KEY from <path>` on stderr.
- **Add `.env.archil` to `.gitignore`** so the key is never committed.

Details are in [docs/configuration.md](docs/configuration.md#env-files).

## Add it to your client

Name the server `archil`, with no hyphen or underscore, as each example does: models rewrite a hyphenated key such as `archil-mcp` to `archil_mcp` and then call tools that do not exist. The server reports the same name in `initialize`.

Replace `dsk-0123456789abcdef` with your disk ID in each example. On first use, `npx` downloads the package, which can take longer than later starts.

With a [config file](#config-file) holding `diskId`, you can drop `--disk-id` from these examples. A client that starts the server from your project directory, such as Claude Code, reads that project's `./archil-mcp.json`. Clients that start it elsewhere, such as Claude Desktop, see only your user file, so put the disk there or pass `--config=<path>`. For ChatGPT, the tunnel client starts the server for you, so use the user file or `--config` there too. A `.env.archil` beside the file named with `--config` is read as well, so `--config` alone can supply both the disk and the key.

### Claude Code

Claude Code starts the server in your project directory. If the project holds `archil-mcp.json` and `.env.archil` ([above](#env-files)), no flags or keys are needed:

```bash
claude mcp add archil -- npx -y @goodfoot/archil-mcp
```

Otherwise, add the server for yourself, in every project:

```bash
claude mcp add archil --scope user \
  -e ARCHIL_API_KEY="$ARCHIL_API_KEY" -e ARCHIL_REGION=aws-us-east-1 \
  -- npx -y @goodfoot/archil-mcp --disk-id=dsk-0123456789abcdef
```

This stores the key in your private `~/.claude.json`. To share the setup with a project instead, commit a `.mcp.json` at the project root that references the key from each user's environment. Claude Code expands `${VAR}` and `${VAR:-default}`:

```json
{
  "mcpServers": {
    "archil": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@goodfoot/archil-mcp", "--disk-id=dsk-0123456789abcdef"],
      "env": {
        "ARCHIL_API_KEY": "${ARCHIL_API_KEY}",
        "ARCHIL_REGION": "${ARCHIL_REGION:-aws-us-east-1}"
      }
    }
  }
}
```

Check it with `claude mcp list` (look for `✔ Connected`) or `/mcp` inside a session. Claude Code asks before using a project's `.mcp.json` servers for the first time. If the first start fails with `Connection closed`, the first `npx` download may have outlasted Claude Code's startup timeout; start Claude Code with a longer one, such as `MCP_TIMEOUT=60000 claude` (milliseconds), or run `claude --debug` to see the server's own message. [Claude Code MCP docs](https://code.claude.com/docs/en/mcp)

While a call takes more than half a second, the server sends progress that Claude Code shows under its `Calling archil` line: the command's `label` when the model gives one, otherwise `$ ` and the command's first line, or the path or execution being worked on. Press Ctrl+O to see each call as `archil - Shell (MCP)(command: "…")` with its result. Claude Code displays, and gives the model, a tool's plain-text result: labelled lines for state, metadata and output, with raw command output under `Output:` rather than JSON.

### Claude Desktop

Open **Settings → Developer → Edit Config** and add the server to `claude_desktop_config.json`. This file does not expand environment variables, so the key goes in as text:

```json
{
  "mcpServers": {
    "archil": {
      "command": "npx",
      "args": ["-y", "@goodfoot/archil-mcp", "--disk-id=dsk-0123456789abcdef"],
      "env": {
        "ARCHIL_API_KEY": "key-...",
        "ARCHIL_REGION": "aws-us-east-1"
      }
    }
  }
}
```

The file is at `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS and `%APPDATA%\Claude\claude_desktop_config.json` on Windows. Quit and reopen Claude Desktop, then look for the server under the connectors menu. Logs are in `~/Library/Logs/Claude/mcp*.log` on macOS. [Connect local servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

### Codex CLI

Add the server to `~/.codex/config.toml`. `env_vars` passes the named variables through from the environment Codex runs in, so the key is not written to the file. Allow extra startup time for the first `npx` download:

```toml
[mcp_servers.archil]
command = "npx"
args = ["-y", "@goodfoot/archil-mcp", "--disk-id=dsk-0123456789abcdef"]
env_vars = ["ARCHIL_API_KEY", "ARCHIL_REGION"]
startup_timeout_sec = 30
```

Alternatively, `codex mcp add archil --env ARCHIL_REGION=aws-us-east-1 -- npx -y @goodfoot/archil-mcp --disk-id=dsk-0123456789abcdef` writes the entry for you; add the `env_vars` line for the key afterwards. Check it with `codex mcp list` or `/mcp` in a session. A project's `.codex/config.toml` is used only in trusted projects. [Codex MCP docs](https://developers.openai.com/codex/mcp)

### OpenCode

Add the server to `opencode.json` in your project, or to your global config with `opencode mcp add --global`. OpenCode substitutes `{env:NAME}` from your environment:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "archil": {
        "type": "local",
        "command": ["npx", "-y", "@goodfoot/archil-mcp", "--disk-id=dsk-0123456789abcdef"],
        "environment": {
          "ARCHIL_API_KEY": "{env:ARCHIL_API_KEY}",
          "ARCHIL_REGION": "aws-us-east-1"
        }
      }
    }
  }
}
```

`opencode mcp add archil --env ARCHIL_REGION=aws-us-east-1 -- npx -y @goodfoot/archil-mcp --disk-id=dsk-0123456789abcdef` writes the same entry. Check it with `opencode mcp list` or `/mcps` in a session. [OpenCode MCP docs](https://opencode.ai/docs/mcp-servers/)

### Antigravity

Add the server from the command line. Flags must come before the server name:

```bash
agy mcp add -e ARCHIL_API_KEY="$ARCHIL_API_KEY" -e ARCHIL_REGION=aws-us-east-1 \
  archil -- npx -y @goodfoot/archil-mcp --disk-id=dsk-0123456789abcdef
```

This writes the key as text to `~/.gemini/config/mcp_config.json`. You can also edit that file, or a workspace's `.agents/mcp_config.json`, through **MCP Servers → Manage MCP Servers → View raw config**. It uses the same `mcpServers` format as Claude Desktop. Check it with `agy mcp list` or `/mcp`. [Antigravity MCP docs](https://antigravity.google/docs/mcp)

### VS Code (GitHub Copilot)

Add the server to `~/.copilot/mcp-config.json`. Copilot expands `${NAME}` from the environment of the machine running the server; a bare `$NAME` is not expanded:

```json
{
  "mcpServers": {
    "archil": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@goodfoot/archil-mcp", "--disk-id=dsk-0123456789abcdef"],
      "env": {
        "ARCHIL_API_KEY": "${ARCHIL_API_KEY}",
        "ARCHIL_REGION": "aws-us-east-1"
      },
      "tools": ["*"]
    }
  }
}
```

Run **MCP: List Servers** to check it, then make one tool call: VS Code notes that a configured server is not proven usable until a session calls it. [VS Code MCP docs](https://code.visualstudio.com/docs/copilot/customization/mcp-servers)

### ChatGPT

ChatGPT cannot start a local server; it connects only to MCP servers reachable over HTTPS. To use this server from ChatGPT, run it behind OpenAI's [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels), whose `tunnel-client` runs on your machine, starts a stdio server and connects outward to OpenAI. Create a tunnel in the OpenAI Platform, then:

```bash
export CONTROL_PLANE_API_KEY=sk-...      # a runtime key allowed to use the tunnel
export ARCHIL_API_KEY=key-...            # inherited by the server that tunnel-client starts
tunnel-client init --sample sample_mcp_stdio_local --profile archil \
  --tunnel-id tunnel_<id> \
  --mcp-command "npx -y @goodfoot/archil-mcp --disk-id=dsk-0123456789abcdef --region=aws-us-east-1"
tunnel-client run --profile archil
```

In ChatGPT, add a custom MCP server and select the tunnel. Custom MCP servers are available on ChatGPT Business, Enterprise and Edu, on the web. Anyone who can use the connector can run commands on your disk with your Archil key, so keep the tunnel private. This route has not yet been tested with this server. [ChatGPT custom MCP servers](https://help.openai.com/en/articles/12584461-developer-mode-apps-and-full-mcp-connectors-in-chatgpt-beta)

### OpenAI Agents SDK

The Python Agents SDK starts stdio servers with `MCPServerStdio`. Its default session timeout is 5 seconds. The server answers `initialize` without waiting for Archil, but a first tool call waits for the background checks and a call can wait up to 50 seconds before it returns, so raise it:

```python
from agents import Agent
from agents.mcp import MCPServerStdio

async with MCPServerStdio(
    name="archil",
    params={"command": "npx", "args": ["-y", "@goodfoot/archil-mcp", "--disk-id=dsk-0123456789abcdef"]},
    client_session_timeout_seconds=30,
) as archil:
    agent = Agent(name="Assistant", mcp_servers=[archil])
```

Set `ARCHIL_API_KEY` and `ARCHIL_REGION` in the environment of the Python process. [Agents SDK MCP docs](https://openai.github.io/openai-agents-python/mcp/)

### Other clients

Any client that launches stdio MCP servers can use the same three parts: the command `npx -y @goodfoot/archil-mcp --disk-id=<id>`, `ARCHIL_API_KEY` in the server's environment, and optionally `ARCHIL_REGION`. Allow about 30 seconds for the first `npx` download. A tool call can wait up to 50 seconds before it returns.

## How commands run

- **Where:** every command runs as an Archil serverless execution at the requested size, including one that takes input or a terminal. No idle compute is kept running.
- **What is shared:** the disk, mounted at `/mnt/archil`, which is also the default working directory. Every command starts in a fresh environment: the working directory, environment variables, `/tmp`, background processes and shell state do not survive between commands.
- **Non-interactive by default:** pagers are set to `cat`, Git does not prompt for credentials, apt does not ask questions, pip and tqdm draw no progress bars, and colour is off outside a terminal. A command's `env` can replace any of these.
- **Bash options:** each command runs in a fresh non-login Bash with `pipefail` on and `errexit` off, so `rg foo | wc -l` with `rg` missing reports a failure instead of `wc`'s 0; `set +o pipefail` turns it off for one command. `pipefail` does not change `;`, so chain dependent steps with `&&`. The command's text, the working directory and the tools paths reach the guest in the launch environment, outside every process's argument list: a `pkill -f` on any of them cannot hit the shells running the command, though `pkill bash` or `kill 0` still can. Error messages keep their `bash: line N:` prefix and line numbers, except that a syntax error reads `bash: eval: line N:`, because the shell `eval`s the command. Under `SHELLOPTS=xtrace` the trace starts with the `cat` that reads the command and an `eval` of it, and command lines nest one level deeper (`++`). A `SHELLOPTS` passed in `env` stays exported, as Bash always keeps an imported `SHELLOPTS`, so child Bash scripts then inherit `pipefail` too; without one they start with Bash's defaults.
- **Signals:** when a signal ends a command with status 128+N, the result names it, for example `Exited with code 135 in 2.0s: Killed by SIGBUS (signal 7), reported as exit code 135`; statuses from signals that do not end a process by default, such as SIGCHLD or SIGTSTP, are left as ordinary exit codes. Archil reports some signal deaths as exit code -1 without naming the signal, and the result says so. Either way, when the command itself ran `kill`, `pkill` or `killall`, the reason adds that it may have stopped its own shell, except for SIGPIPE (141), which comes from a closed reader. Once the command is running, the server's wrapper adds nothing to its stderr, not even the job report Bash prints for a killed child. Before that, a bootstrap failure is reported behind a sentinel line that the server removes and turns into a start error, but an error from executing `env`, `setpriv` or Bash itself for the command (for example a missing `setpriv` binary) reaches stderr as that program printed it.
- **Installed tools:** `npm install --global` installs under `/mnt/archil/.tools`, which is on `PATH` in every later command. uv and Cargo use the same directory when the image provides them; the default image does not. To put your own disk directories on `PATH`, set `"path": ["$PATH", "/mnt/archil/bin"]` in `archil-mcp.json` (see [configuration](docs/configuration.md)); a call's `env` cannot set `PATH`.
- **Long commands:** `exec_command` waits up to 10 seconds, then returns a handle. Use `read_process` to follow the output (`from: "end"` reads the last part, where failures usually are, and `until: "exit"` waits for the end), and `terminate_process` to stop an execution. A client that supports MCP tasks (protocol 2026-07-28) gets a task instead of the handle: it polls the task outside the model's turn and receives the same result `read_process` with `until: "exit"` would return once the command ends, and cancelling the task stops the command.
- **Handles and restarts:** `read_process`, `write_stdin` and `terminate_process` take the full execution ID, the `label` given to `exec_command`, or a unique ID suffix of at least 6 characters; a handle that matches several executions fails with `EXECUTION_AMBIGUOUS` and lists them. When the connection to a command is lost, its status becomes `unknown` with the time since last contact, and the server settles it from the exit-status file the command leaves on the disk. Executions are recorded under the state directory, so after a restart `list_processes` with `includeCompleted` still lists the earlier instance's executions (without their output) and they can still be read by ID: look there before running a command again. See [lost connections and restarts](docs/results.md#lost-connections-and-restarts).
- **Small results:** every tool result is plain text and stays within the server's result byte budget (40,000 UTF-8 bytes by default, set with `--result-bytes`), measured on the rendered text the model receives, which keeps it within what MCP clients show inline. Execution results are compact by default and a page holds up to 24 KiB of output; large output, file reads and listings are paged losslessly with cursors or continuation tokens. `verbose: true` returns the full record as labeled lines; terminal output is shown without escape sequences unless `raw: true` is set.
- **Finished means saved:** the full record prints `Durability confirmed` once the command's writes to the disk are known to be committed: Archil commits them before it returns the exit. A `Cleanup …` line reports whether a checkout that ended abnormally was released. A compact result omits both lines when nothing is left to do and prints a `Durability …` or `Cleanup …` warning whenever they have not.
- **Cleanup after a crash:** the server records each checkout it takes and, on its next start, releases any it left behind. It only ever revokes a checkout whose client is gone.

[docs/results.md](docs/results.md) explains the plain-text result format and errors.

## Interactive shell

`archil-mcp shell` lets you work on the disk the same way the assistant does. Each line you type runs once as a fresh Archil serverless execution, exactly like `exec_command`: Bash, the disk at `/mnt/archil`, and the shared tools directory on `PATH`. The shell itself remembers your working directory and exported variables between lines.

```bash
export ARCHIL_API_KEY=key-...
npx -y @goodfoot/archil-mcp shell --disk-id=dsk-0123456789abcdef            # interactive
npx -y @goodfoot/archil-mcp shell --disk-id=dsk-0123456789abcdef --command='ls -la'
printf 'cd project\nnpm test\n' | npx -y @goodfoot/archil-mcp shell --disk-id=dsk-0123456789abcdef
```

Each `npx` launch checks the registry and its cache before the shell starts, which adds about a second. If you use the shell or `cp` often, install the package once and run `archil-mcp` directly:

```bash
npm install --global @goodfoot/archil-mcp
archil-mcp shell --disk-id=dsk-0123456789abcdef
```

Update it with the same `npm install --global` command. MCP clients can keep using `npx`, which picks up new releases on its own.

With a terminal on stdin you get a prompt such as `archil:/mnt/archil$ `, which also shows the last nonzero status (`archil:/mnt/archil [1]$ `). Piped input runs one command per line and exits with the last status; `--command` runs a single line. Output streams as the command produces it.

- **Built-in commands:** `cd [dir]` (checked on the disk; `cd -` returns to the previous directory), `pwd`, `export NAME=value` (with no arguments, lists your variables), `unset NAME`, `help`, and `exit [n]` or `quit`. Built-ins take values literally, so write `export P=/opt/bin` rather than `export P=$PATH`. A line that combines a built-in with other shell syntax, such as `cd dir && make`, runs remotely as one command and changes nothing locally.
- **Tab completion:** Tab completes command names and file and directory names on the disk, relative to your working directory; after `cd` it offers directories only. Command names come from the built-ins, a fixed list of common commands, the programs in the shared tool directories (`npm/bin`, `corepack/bin`, `uv/bin`, `uv/python-bin`, `cargo/bin`), and the programs in any directory on the disk named by the `path` setting. Completion reads the disk's file listing and never starts a command; each listing is reused for 5 seconds, and a listing that takes longer than 300 ms offers nothing. Programs that exist only in the image are offered only when they are among the common commands.
- **Ctrl-C:** stops the running command at once and returns you to the prompt. The command gets no signal it could handle, so it cannot clean up. Ctrl-D at the prompt leaves the shell.
- **Exit status:** the command's own exit code; 124 when it reached its deadline; 125 when it could not start; 130 after you stopped it with Ctrl-C; 1 for a shell or service error. A signal that ends `--command` or script mode stops the running command and exits 130 (`SIGINT`) or 143 (`SIGTERM`), never the status of an earlier line.
- **Beside an MCP server:** the shell takes the same options and runs the same Archil checks and cleanup as the server. The prompt appears without waiting for the checks; the first command that needs Archil waits for them. It keeps its own default state directory (`<state-base>/archil-mcp/<disk-id>-shell`), so it can run alongside a server for the same disk.

Limitations:

- **No interactive programs.** Commands get no terminal and their stdin is closed, so editors, pagers and programs that prompt for input do not work.
- **stdout and stderr can arrive out of order.** Archil delivers each stream in separate chunks, so lines written to both in quick succession may print grouped by stream (for example `err1` before `out1`). Nothing is lost, and output spaced out in time keeps its order; add `2>&1` to a command when the exact interleaving matters.
- **Only the disk persists.** `$?`, background jobs, `/tmp` and anything set inside a command (for example `cd` inside `cd a && ls`) are gone by the next line.
- **Each line has a budget.** It is `--timeout-seconds`, 120 seconds by default.
- **Every line is a billed execution** with its own start-up time, usually around a second. The first command after the image changes can take much longer while Archil prepares it.

The full help text, including every option, is in [docs/configuration.md](docs/configuration.md#shell).

## Copying files

`archil-mcp cp` copies files and directories between your computer and the disk, in the style of `scp`. Write a disk path as `archil:PATH`, where `PATH` is relative to the disk root (`/mnt/archil`) or an absolute path below it; `archil:` alone is the root. Every other operand is a local path. It talks to Archil's object API directly and starts no execution environment.

```bash
export ARCHIL_API_KEY=key-...
export ARCHIL_DISK_ID=dsk-0123456789abcdef
npx -y @goodfoot/archil-mcp cp -r ./src archil:project/                 # upload a directory
npx -y @goodfoot/archil-mcp cp archil:project/out/report.pdf .          # download a file
npx -y @goodfoot/archil-mcp cp -r --exclude=node_modules archil:project ./backup
tar czf - ./data | npx -y @goodfoot/archil-mcp cp - archil:data.tgz     # upload from stdin
npx -y @goodfoot/archil-mcp cp archil:data.tgz - | tar xzf -           # download to stdout
```

- **Where files land:** as with `cp`. When DEST is an existing directory, or ends in `/`, each SOURCE goes inside it under its own name; otherwise SOURCE is copied to DEST itself. With several sources DEST must be a directory. A SOURCE of `.` or `archil:` copies the directory's contents.
- **Options:** `-r` copies directories, `-n` skips files that already exist, `-p` uploads exact permission bits, `-L` follows symlinks inside directories, `--exclude=GLOB` skips matches, `--dry-run` lists what would be copied, `-j N` sets requests in flight (default 8), `-q` and `-v` set how much is printed.
- **Existing files are replaced,** each in one step: an upload becomes visible only when complete, and a download is written beside its target and renamed into place. Interrupting with Ctrl-C leaves no partial files.
- **Large files** over 64 MiB upload in 16 MiB parts. Failed requests are retried, and a download whose connection drops resumes from where it stopped (within the same run). A single download stream ran at about 20 MiB/s in testing; many files copy in parallel.
- **Not kept:** modification times, and permissions on download (the object API does not report them; downloaded files get your umask's defaults). Uploads keep read and execute bits.
- **Symlinks:** local symlinks inside directories are skipped with a warning unless you pass `-L`; one named as a SOURCE is followed. Symlinks and special files on the disk cannot be read through the object API and are skipped with a warning.
- **Exit status:** 0 when everything was copied (skipped files included), 1 when nothing could be copied, 2 for a usage error, 23 when some files failed, 130 when interrupted.

The full help text is in [docs/configuration.md](docs/configuration.md#copy).

## Tools

This section is generated from the server's source with `yarn run docs`. Each tool lists what it is for, then the description and parameters exactly as your MCP client receives them. The same definitions are in machine-readable form in [docs/tools.json](docs/tools.json).

<!-- BEGIN GENERATED: tools (yarn run docs) -->

### `exec_command`

Runs a Bash command against the shared disk, which is mounted at `/mnt/archil` in every execution. Every command starts in a fresh environment: no working directory, exported variable, file in `/tmp` or background process carries over to the next call. Only files on the shared disk persist, so pass `cwd` and `env` with each command that needs them.

Commands run non-interactively. Before the command, the server sets `PAGER`, `GIT_PAGER`, `GH_PAGER` and `MANPAGER` to `cat`, `GIT_TERMINAL_PROMPT=0`, `DEBIAN_FRONTEND=noninteractive`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1`, `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, `COREPACK_ENABLE_AUTO_PIN=0` and, without a terminal, `NO_COLOR=1`, plus `LANG=C.UTF-8` when the image sets no `LANG`. Any of them can be replaced through `env`. `PATH` cannot: a call whose `env` sets it fails with `INVALID_ARGUMENT`, because replacing it would hide the shared tool directories; add directories with the `path` setting instead.

Each command runs once in a fresh non-login Bash with `pipefail` on and `errexit` off. A pipeline reports the failure of any stage, so `rg foo | wc -l` with `rg` missing exits non-zero, and `set +o pipefail` turns this off for the command. `pipefail` does not change `;`: `make > log; echo $?` still continues after a failure and reports `echo`'s status, so chain dependent steps with `&&`. A `| head` that stops reading early can make the pipeline exit 141 (SIGPIPE). The command's text, the working directory and the tools paths reach the guest outside every process's argument list, so `pkill -f` on any of them cannot match the shells running the command; `pkill bash` or `kill 0` still can. Error messages keep the `bash: line N:` prefix and line numbers, except that a syntax error reads `bash: eval: line N:`. A `SHELLOPTS` passed in `env` stays exported, so child Bash scripts then inherit `pipefail` too. A status of 128+N names the signal that ended the command when that signal terminates by default, as in `Exited with code 135 in 2.0s: Killed by SIGBUS (signal 7), reported as exit code 135`. Archil reports some signal deaths as exit code -1 without naming the signal, and the result then says so. Either reason except SIGPIPE's adds that the command may have stopped its own shell when it ran `kill`, `pkill` or `killall`.

The command runs as an Archil serverless execution at the requested size, whether or not it takes input or a terminal. The server passes the time budget to Archil without a limit of its own; one Archil does not accept fails the start with Archil's error. The call waits up to 10 seconds for the command to finish; with `stdin` or `terminal` set it waits only about a second, for the program's first output, so you can send input. A command still running after that returns its handle and output so far; follow it with `read_process`. The default time budget is 120 seconds. Starting can itself be slow. Archil prepares an image the first time it is used, which has taken about 30 seconds; later commands usually start within half a second, or within about 10 seconds when the account is at capacity. While a command is still starting after 30 seconds, the result says `Still starting after …`: Archil has not confirmed the start. A transient provider failure while starting (for example an internal server error or an unreachable VM) reports `Failed to start: CODE — message; the command did not run` with `RESOURCE_UNAVAILABLE`, which is worth resubmitting with a new `operationId`; a connection that closes before Archil confirms the start reports `Outcome unknown` instead, because the command may have run, and the result names the `list_processes` lookup to make before running it again.

Optional `checkoutPaths` takes Archil delegations over existing paths under `/mnt/archil` before the command runs. A checkout acts as an exclusive write lock over the path subtree: concurrent executions writing beneath it fail with `EROFS`, and `write_file` or `edit_file` beneath it fail with `DELEGATION_CONFLICT`. Paths are absolute under `/mnt/archil` or relative to it, normalized like the file tools; the mount root, `.archil`, escapes, duplicates and nested paths are rejected with `INVALID_ARGUMENT`. Acquisition waits up to `checkoutWaitSeconds` (5 by default, at most 600, and less than `timeoutSeconds`, which the wait counts against) for another client to release a path; failure prevents the command from running and returns `NOT_FOUND`, `INVALID_ARGUMENT`, `DELEGATION_CONFLICT` or `BOOTSTRAP_FAILED` as appropriate. A `DELEGATION_CONFLICT` names the checked-out paths that overlap the request when Archil's delegation listing shows them, including a path beneath a requested parent, which blocks the parent. A checkout also makes file access beneath it faster: opening a file on a path no execution has checked out asks the Archil server each time (about a millisecond), while beneath a checkout the client answers locally, so file-heavy commands such as test runners, linters, `find` and `tar` run markedly faster with `checkoutPaths` on the narrowest subtrees they read. `flock` and `fcntl` locks on `/mnt/archil` exclude only processes in the same command, never other executions; `checkoutPaths` is the only lock across executions. Archil acquires the paths before the command starts and releases them when it finishes normally; after an abnormal end the server may revoke orphaned delegations as a forced release, which can lose unsent writes and is reported as a cleanup issue if it fails. Whatever the ending, the result's `Checkout:` line reports whether Archil's delegation listing confirms the paths released (`released`), is still being checked (`releasing`, for up to 20 minutes; the result never waits more than 4 seconds for the first check), or could not be confirmed (`release unconfirmed` with the reason).

Pass the same `operationId` when retrying after a lost reply: the server returns the original execution instead of running the command twice.

A client that declares the MCP Tasks extension (protocol 2026-07-28) gets a task instead of the handle when the command is still running after the wait and has neither `stdin` nor `terminal` set; a command that ends within the wait still answers inline. The task ID is the execution ID, so `read_process`, `list_processes` and `terminate_process` accept it, and replaying the `operationId` while the command runs returns the same task. While the command runs, the task is `working` and its status message is the compact status line, such as `Running for 42.0s; quiet for 31.2s`. Once the command has ended and its cleanup has finished, or has stopped short of confirmation (a deletion that could not be confirmed, for example), the task is `completed`, and its result is exactly what `read_process` with `until: "exit"` and `waitSeconds: 0` returns at that moment, using the call's `maxOutputBytes`, `raw` and `verbose`, plus the `Run:` line of a first result; a non-zero exit, a failed start and an unknown outcome are `completed` too, with `isError` set exactly when the tool would set it. Cancelling the task stops the command as `terminate_process` does: the task stays `working` until the stop is confirmed and then ends `cancelled`; it ends `completed` instead if the command had already ended or if cleanup after the stop could not be confirmed, and its output stays readable with `read_process`. A finished task whose result has not been fetched is kept, even beyond the 64-record limit, until 10 minutes after its last status answer; `ttlMs` reports that promise. After that the record is kept like any other completed execution, among the 64 most recent for at most 24 hours, and once it is discarded the task is not found (`-32602`), as is any task on another server instance. With 64 tasks outstanding, a further command answers inline as for a client without tasks. A client without tasks, and every 2025-era session, never gets a task.

**Description** sent to the model, with title "Shell" (changes state, destructive, not idempotent):

> Run a Bash command in a fresh sandbox; only /mnt/archil persists. Returns output, or an execution ID while it runs (a client with MCP tasks gets a task). Continue a partial page with read_process and its cursor; from: "end" usually holds failures and summaries. Durability unverified means its writes may not have landed: check the files before relying on them. Runs in non-login Bash with pipefail on (set +o pipefail to turn it off); chain dependent steps with &&. At most maxConcurrentExecutions (list_processes includeServerInfo) hold a slot at once; a slot frees once the command has ended, its output is closed and its cleanup confirmed, or 60 s after the deadline of an execution whose outcome is unknown. Reading the result does not matter. CAPACITY_EXCEEDED names the holders.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `command` | string, 1–65,536 chars | **required** | Bash source to execute; runs with pipefail on and errexit off. |
| `label` | string, 1–128 chars | — | Short label shown with the execution ID on the first line of compact results and in list_processes entries, verbose records, progress notifications and a DELEGATION_CONFLICT that names this execution as the holder; one line of text. It is also a handle: read_process, write_stdin and terminate_process accept it in place of the executionId. Labels are kept in the server's state directory, so never put a secret in one. |
| `cwd` | string, 1–4,096 chars | — | Defaults to the configured workdir; relative paths resolve from /mnt/archil. |
| `env` | object of string values, up to 128 entries, names match `^(?!PATH$)(?!ARCHIL_MCP_INTERNAL_)[A-Za-z_][A-Za-z0-9_]*$` | `{}` | Merged over server defaults; the MCP host's environment is not forwarded. PATH is refused: extend it inside the command (export PATH=/dir:$PATH) or ask the operator to use the path setting. A SHELLOPTS set here stays exported, so child Bash scripts inherit pipefail too. |
| `vcpuCount` | integer, 1–32 | server default, initially `2` | Virtual CPUs; defaults to 2. Set independently of memSizeMib: more memory does not add CPUs. |
| `memSizeMib` | integer, 256–65,536 | server default, initially `4096` | Memory in MiB; defaults to 4096. Set independently of vcpuCount: more CPUs do not add memory. |
| `timeoutSeconds` | integer, at least 1 | server default, initially `120` | Time budget in seconds, including environment startup and checkout wait; defaults to 120. At the deadline the command is stopped: its output so far is kept, but writes it had not flushed with fsync may be lost, so split multi-step work across calls. This server sets no maximum: a budget Archil does not accept fails the start with Archil's error. |
| `checkoutPaths` | array | — | Paths under /mnt/archil (or relative to it) held exclusively while the command runs; each must already exist, so create it in an earlier call. A read-only command needs one only for speed. While held, other executions' writes beneath fail with EROFS (a hold, not a read-only disk), and your write_file and edit_file with DELEGATION_CONFLICT. A git write in a linked worktree also writes the main repository's .git/worktrees/<name>/. A command that ends on its own has its writes committed once its result is final, unless its durability says otherwise; a stopped one may lose unflushed writes. |
| `checkoutWaitSeconds` | integer, 0–600 | — | How long checkout acquisition queues behind other holders before failing with DELEGATION_CONFLICT; defaults to 5. Counts against timeoutSeconds, which defaults to 120. |
| `waitSeconds` | integer, 0–50 | — | How long to wait for the command to finish before returning while it still runs (as a task, for a client with MCP tasks); defaults to 10, at most 50 (the server's --max-wait-seconds can lower it). With stdin or terminal the call waits about a second instead. Waiting does not extend the deadline. |
| `stdin` | boolean | `false` | Keep standard input open for write_stdin. |
| `terminal` | boolean | `false` | Allocate a pseudo-terminal; implies stdin. Output is cleaned unless raw. |
| `operationId` | string, 1–128 chars | — | Set one on any command that changes state or runs long, so a lost reply can be found with list_processes operationId instead of running the command again. Reusing the ID with the same arguments returns the original execution; different arguments fail with OPERATION_CONFLICT. |
| `maxOutputBytes` | integer, 4–65,536 | `24576` | Maximum output bytes in this page. |
| `raw` | boolean | `false` | Return output exactly as received, including escapes and carriage-return redraws. |
| `verbose` | boolean | `false` | Return the full execution record. |

### `read_process`

Reports an execution's state and returns a page of its retained output as plain text. Reading never consumes output: the result's first line names the execution and gives the exact call that continues, `cursor` included, or says the result is final. Without `cursor` or `from`, a read starts at the current end and returns only output that arrives during the call, and the result says how many earlier bytes it did not show; `from: "start"` reads from the earliest retained byte instead. Pages are sized to the result byte budget, ending at a byte boundary so output is never truncated inside a page. With `from: "end"` it returns the last part of the output instead, starting at a whole line, which is where a failing build or test run usually says what went wrong; the result says how many earlier bytes it skipped.

Use `waitSeconds` (at most 50) to wait for output new to this call or a state change. A read with no cursor or `from` waits for and returns only output that arrives after the call begins; a `from: "start"` read returns its page from the earliest retained byte but likewise waits for output new to the call, so earlier output that is already present does not end the wait; a cursor read returns at once when unread output already follows the cursor, and a `from: "end"` read waits for output past the current end. Once output arrives the call keeps collecting until the output has been quiet for about a second, the page is full, the wait ends or the execution finishes, so one call returns a whole burst rather than its first line. When output remains after the page, the result's `Shown:` line says how many bytes are unread; continue with the cursor on the first line to read them. A wait that times out, or a cancelled MCP request, ends only the wait; the command keeps running. After the command has ended, a read returns once cleanup and durability are final, not for each step on the way. To wait for the end instead of each burst, pass `until: "exit"`: the read keeps waiting through output until the command has ended or `waitSeconds` passes and, without `cursor` or `from`, returns the end of the output, so a long build or test run can be followed with a few 50-second reads that return only its result.

Results are compact by default. The first line names the execution ID as the handle to keep, with its label, and gives the next call or says the result is final. A grouped status line follows; a running command's says how long the call waited and how long the command has been quiet. The first result for a run adds a `Run:` line with its vCPU, memory and `operationId`. A `Shown:` line appears when the page leaves output out: it gives the byte range shown, the calls that read the rest and the end, and, on a first look at an ended run whose output does not fit, the end of the output after a marker line it names. Output follows when there is any, with cleanup and durability shown only when they are not the expected outcome, each with what to do about it. `verbose: true` returns the full record as labeled lines. Output from a terminal is shown without escape sequences and with each redrawn line in its final state; `raw: true` returns it as received.

**Description** sent to the model, with title "Read output" (read-only, non-destructive, idempotent):

> Wait for output or a state change from an execution and return a page; reading consumes nothing.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `executionId` | string, 1–128 chars | **required** | Execution to inspect: its full ID, its exact label, or a unique ID suffix of at least 6 characters; a reference that matches more than one execution fails with EXECUTION_AMBIGUOUS and lists the candidates. |
| `cursor` | string, 1–4,096 chars | — | Cursor to continue from, usually the one on the latest result's first line (in a verbose result, next on its Page: line). Without cursor or from, the read starts at the current end and returns only output that arrives during the call; with until: "exit" it returns the end of the output instead. |
| `from` | `"start"` or `"end"` | — | "start" reads from the earliest retained output; "end" reads the last part of it. Omit both this and cursor to read only output new to the call, or, with until: "exit", the end of the output. |
| `waitSeconds` | integer, 0–50 | `10` | Longest wait in seconds; defaults to 10, at most 50 (the server's --max-wait-seconds can lower it). The read returns sooner as until describes. Waiting does not extend the execution deadline. |
| `until` | `"output"` or `"exit"` | — | Defaults to "output", which returns after a burst of output, on a state change, or when waitSeconds passes. "exit" keeps waiting until the command ends or waitSeconds passes and, without cursor or from, returns the end of the output. |
| `maxOutputBytes` | integer, 4–65,536 | `24576` | Maximum output bytes in this page. |
| `raw` | boolean | `false` | Return output exactly as received, including escapes and carriage-return redraws. |
| `verbose` | boolean | `false` | Return the full execution record. |

Do not combine `cursor` and `from`.

### `write_stdin`

Sends text to an execution started with `stdin: true` or `terminal: true`, then waits briefly (`waitSeconds`, 1 by default) and returns the output that follows, so one call covers one exchange with an interactive program. Include any newline the program expects. Control characters can be written as JSON string escapes, such as `\u0003` for Ctrl-C. Set `closeStdin` to signal end of input to a program reading a pipe; a terminal has no pipe to close, so send its own control characters instead (for example `\u0004` for Ctrl-D).

Input written before the environment is ready is queued and delivered in order. Pass a `writeId` to make a retried write safe: the server reports the original delivery instead of sending the text again.

**Description** sent to the model, with title "Send input" (changes state, destructive, not idempotent):

> Send input to an execution started with stdin or terminal and return the output that follows.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `executionId` | string, 1–128 chars | **required** | Execution with open standard input: its full ID, its exact label, or a unique ID suffix of at least 6 characters; a reference that matches more than one execution fails with EXECUTION_AMBIGUOUS and lists the candidates; nothing is sent then. |
| `data` | string, up to 87,384 chars | `""` | Text to send, including any newline the program expects. |
| `encoding` | `"utf8"` or `"base64"` | `"utf8"` | Use base64 for control characters or non-UTF-8 bytes. |
| `closeStdin` | boolean | `false` | Close stdin after sending data; nonterminal executions only. |
| `writeId` | string, 1–128 chars | — | Reusing the same ID with identical data and closeStdin recovers the original result. |
| `cursor` | string, 1–4,096 chars | — | Omit to start when the input was accepted; a cursor can include unread earlier output. |
| `waitSeconds` | integer, 0–50 | `1` | Wait for the output that follows, in seconds, starting once the input is handed off; defaults to 1, at most 50 (the server's --max-wait-seconds can lower it). Waiting does not extend the execution deadline. |
| `maxOutputBytes` | integer, 4–65,536 | `24576` | Maximum output bytes in this page. |
| `raw` | boolean | `false` | Return output exactly as received, including escapes and carriage-return redraws. |
| `verbose` | boolean | `false` | Return the full execution record. |

At least one must hold: `data` is non-empty, or `closeStdin` is `true`.

### `terminate_process`

Stops a running execution and its whole environment. The result reports whether the stop and any cleanup were confirmed, and carries a page of output as `read_process` returns it: from `cursor` when one is given, otherwise the end of the output (`from: "start"` reads from the beginning instead).

The stop is a hard one: the command receives no signal it could handle, so it cannot clean up, and writes it had not flushed may be lost; the result shows a `Durability unverified` warning. A stopped serverless execution reports `Stopped on request` or the applicable stop reason rather than an exit status, because Archil sends no exit status for a command it was asked to stop. Terminating an execution that has already finished changes nothing and returns its record.

**Description** sent to the model, with title "Stop execution" (changes state, destructive, idempotent):

> Stop an execution immediately with no signal it can handle and return a page of its output.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `executionId` | string, 1–128 chars | **required** | Execution to stop: its full ID, its exact label, or a unique ID suffix of at least 6 characters; a reference that matches more than one execution fails with EXECUTION_AMBIGUOUS and lists the candidates; nothing is stopped then. Stopping a finished execution is a no-op. |
| `cursor` | string, 1–4,096 chars | — | Output cursor from a previous result. |
| `from` | `"start"` or `"end"` | — | Where the returned page starts without a cursor: "end" is the latest output, "start" the earliest retained; defaults to "end". |
| `waitSeconds` | integer, 0–50 | `10` | Wait for stop and cleanup confirmation, in seconds; defaults to 10, at most 50 (the server's --max-wait-seconds can lower it). Zero returns after requesting the stop. |
| `maxOutputBytes` | integer, 4–65,536 | `24576` | Maximum output bytes in this page. |
| `raw` | boolean | `false` | Return output exactly as received, including escapes and carriage-return redraws. |
| `verbose` | boolean | `false` | Return the full execution record. |

Do not combine `cursor` and `from`.

### `list_processes`

Lists this server's executions. The first line names this server instance and says how many executions are listed and, when completed ones are left out, how many and that `includeCompleted: true` shows them, so a listing never says none while it hides finished runs. Each entry is compact by default: a bullet with the execution handle, its label and the first line of its command, then a state line with its status, elapsed time, quiet time while running, stdin availability and output size, and a `Run:` line with its vCPU, memory and `operationId`, with stop, start-failure, cleanup, durability and output-loss details only when they are not the expected outcome, and, for an execution with `checkoutPaths`, a `Checkout:` line saying whether Archil's delegation listing confirms them released. `verbose: true` prints full records instead. With `includeServerInfo` it also reports the server's configuration: the shared workspace root, the contract version, default resources and image, input and terminal support, and the server's limits. It never starts compute, so it is a safe first call.

A page fits the result byte budget; when the result ends with `Continue with continuationToken …`, call again with the same arguments and that token for the remaining entries. Pass an `operationId` to find out what happened to a start whose reply was lost; a result saying `not found` or `expired` warns that this does not prove the command never ran.

`includeCheckouts: true` adds every checkout hold Archil lists on the disk, up to 50 sorted by path: its state (`active`, `pending` or `orphaned`) and its holder. The holder is an execution of this server, with its label, when the server has evidence the entry is that execution's or an active entry lies exactly at a checkout path of a running serverless execution, whose granted checkout is exclusive. An unattributed entry on the disk root is the implicit hold a writing mount takes, which does not block the file tools: `this server's running executions` while any of its serverless executions runs, otherwise `implicit mount-root delegation`. Any other entry is `another client`, and a pending one reads `queued by`. A listing that fails says `listing unavailable` with the reason, never that there are no holds.

**Description** sent to the model, with title "List executions" (read-only, non-destructive, idempotent):

> List executions with status, exit code, output size, timing and checkout hold; includeServerInfo adds defaults, limits and the contract version; includeCheckouts adds every checkout hold on the disk and its holder.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `includeCompleted` | boolean | `false` | Include recently completed executions. |
| `includeServerInfo` | boolean | `false` | Include server defaults, capabilities and limits. |
| `includeCheckouts` | boolean | `false` | Include every checkout hold Archil lists on the disk: path, state (active, pending or orphaned) and holder: an execution of this server, another client, or for the disk-root delegation a writing mount takes, this server's running executions or the implicit mount root. A failed listing is reported as unavailable, never as no holds. |
| `operationId` | string, 1–128 chars | — | Retry ID to look up, including completed results; not found does not prove the command never ran. |
| `label` | string, 1–128 chars | — | List only executions with exactly this label; combines with includeCompleted, not with operationId. |
| `limit` | integer, 1–100 | `100` | Maximum execution records to return. |
| `continuationToken` | string, 1–4,096 chars | — | Previous page token; repeat all other arguments unchanged. |
| `verbose` | boolean | `false` | Return full records, including timestamps. |

### `read_file`

Reads a text file from the shared disk through Archil's object API, without starting any compute, one page of lines at a time. A page holds up to `limit` lines (2,000 by default) and ends rather than exceed the server's plain-text result byte budget, so every page stays below the client's result truncation limit. The result prints the path, the returned line range (with the file's total when the read reached its end), size, ETag, modification time and raw content, and when more lines follow it prints the offset to continue from; when a page ends inside a long line it prints the line that was cut and both the offset and `lineCharOffset` to resume from, so even a single oversized line is read losslessly. Text pages read forward work on files of any size, as long as the requested lines start within the file's first 64 MiB. Only the returned lines must be valid UTF-8. The ETag line is the object API's ETag, which Archil does not refresh after an in-place write through the mount. When the read saw the whole file, which every page of a file within 1 MiB does, a `Content MD5` line follows: the value `write_file` and `edit_file` take as `expectedEtag`.

With `from: "end"` the read returns the last `limit` lines instead, from a ranged read of the file's end, however large the file: the way to check a running command's log without starting compute. A file within the 1 MiB read limit is read whole in one request, so its lines come from a single version of it and the page says which lines it holds out of the total and prints the forward `offset` and `limit` that read the lines before it. Past that size lines are not counted: the page gives the byte range it holds and the earlier page is `from: "end"` with `beforeByte` set to the page's first byte. Byte positions stay valid while a log grows, because appends never move earlier bytes; a file that shrank below `beforeByte` returns `FILE_CHANGED`. Each tail page reports the size, ETag and modification time its read saw, and for a file within 1 MiB its Content MD5. A line longer than the page is returned in pieces from its end, and `beforeByte` continues inside it. `from: "end"` cannot be combined with `offset`, `lineCharOffset` or base64.

A path that passes through a symbolic link in a parent directory is not followed: the read fails with `SYMLINK_NOT_FOLLOWED` naming the link, because the object API cannot read where a link points. Reading a link itself returns `UNSUPPORTED_FILE_TYPE` ("a symbolic link or special file"). Use the path the link points to; `readlink` in `exec_command` tells you what that is.

For binary data, `encoding: "base64"` returns the file, up to 1 MiB, in lossless chunks within the result byte budget. The result prints the byte range covered and a `Continue with continuationToken …` line while more remains; pass that token back until a result has no such line. Chunks are aligned so their base64 content concatenates to the complete file, and a file that changes between chunks returns `FILE_CHANGED`. A file returned whole in one chunk also reports its Content MD5; a read that takes several chunks reports none, because no single response saw the whole file. For such a file, run `md5sum` on it with `exec_command` to get the value `expectedEtag` takes.

**Description** sent to the model, with title "Read file" (read-only, non-destructive, idempotent):

> Read a UTF-8 text file a page of lines at a time (the result names the call that continues), from the start or, with from: "end", the end (a log tail that pages back), or binary as base64 chunks up to 1 MiB. Symlinks are not followed: a path through a symlinked directory fails with SYMLINK_NOT_FOLLOWED naming the link; use exec_command (readlink, or cat, which follows links).

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | File path relative to /mnt/archil, or absolute within it. |
| `encoding` | `"utf8"` or `"base64"` | `"utf8"` | Text reads require valid UTF-8. |
| `from` | `"start"` or `"end"` | — | Defaults to start. "end" returns the last limit lines (a log tail) and names the call that reads the page before it. |
| `offset` | integer, 1–100,000,000 | — | First line to return, starting at 1. |
| `limit` | integer, 1–100,000 | — | Maximum lines to return. |
| `lineNumbers` | boolean | — | Prefix each line with its number and tab; prefixes are not part of the file. |
| `lineCharOffset` | integer, 0–1,000,000,000 | — | Characters to skip at the start of line offset, counted from 0 within that line; not a file offset. Pass the value a cut page reports. |
| `beforeByte` | integer, 0–1,000,000,000,000,000 | — | With from "end": end the page before this byte, from a previous tail page, to page backwards. |
| `continuationToken` | string, 1–4,096 chars | — | Continue a base64 read from the previous chunk; repeat other arguments unchanged. |

### `write_file`

Creates or replaces a file on the shared disk without starting any compute. Missing parent directories are created. The file and any directories created for it are owned by root, or by the user and group set with `--file-uid` and `--file-gid`. The write is all-or-nothing, and the result reports the size, ETag and Content MD5 of what was written. If the write fails ambiguously (a 5xx, transport failure or exhausted budget), the server reads the file back. It reports success when the new content landed, and resends the same bytes only while each read proves the previous attempt did not apply: the file still holds the content the guard read or, for a new file, is still absent. Resends are bounded, back off, honour `Retry-After` and stay inside the 30-second budget. A write proven not applied that was not resent returns `WRITE_NOT_APPLIED`, which says how long to wait before a retry. `OUTCOME_UNKNOWN` is returned only when the read shows neither state, and it carries `sentMd5`, `beforeMd5` when known and what the read saw, to compare with the Content MD5 `read_file` reports. Without `expectedEtag`, replacing an existing file reads none of its content first, so an unclear outcome there cannot be settled; pass `expectedEtag` to make it decidable.

Pass the Content MD5 from `read_file`, or from an earlier `write_file` or `edit_file` result, as `expectedEtag` to write only if the file still holds that content. The server reads the whole file and refuses with `FILE_CHANGED`, writing nothing, when its MD5 differs or the file no longer exists; the error's `contentMd5` context is the current value to retry with. An existing file over 1 MiB is refused with `FILE_TOO_LARGE`. The guard compares content, not the object's ETag, so it holds for files written or created through the mount, whose ETags Archil leaves stale or not an MD5. Archil's object API cannot make a write conditional, so a write by another client landing between the check and the write, or after a resend whose first attempt the service applies late, is overwritten.

`checkoutWaitSeconds` (0 by default, at most 50) retries while another execution's checkout refuses the write with `DELEGATION_CONFLICT`. The first retry comes 1 second after the conflict and pauses double up to 4, so 1 never retries; retrying stops with 10 seconds of the 50-second total left, so a wait above 40 retries no longer than 40. Each retry repeats the whole call from the read, so a guarded write refuses a holder's change with `FILE_CHANGED`; an unguarded one overwrites it. When the wait ends, the last conflict is returned with `waitedSeconds` and `attempts`.

The object API does not wait for commands that have the file open. A running command that keeps writing to the file through an already open descriptor never reaches the new file: its later writes are silently lost or fail with an I/O error.

**Description** sent to the model, with title "Write file" (changes state, destructive, idempotent):

> Create or replace a file up to 1 MiB, creating parent directories; a symlink is replaced, not followed. A running command that has the file open keeps writing to the old file. expectedEtag (the Content MD5 from read_file or a write result) refuses with FILE_CHANGED if the content changed since. Use edit_file for partial changes.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | Destination path relative to /mnt/archil, or absolute within it. |
| `content` | string, up to 1,398,104 chars | **required** | Complete replacement contents in the selected encoding. |
| `encoding` | `"utf8"` or `"base64"` | `"utf8"` | Content encoding. |
| `mode` | integer, 0–511 | `420` | Unix permission bits in decimal (420 = 0644, 493 = 0755); existing permissions are not preserved. |
| `expectedEtag` | string, 1–256 chars | — | The Content MD5 that read_file, write_file or edit_file last reported for this file, not its ETag, which can be stale. If the content changed since or the file is gone, the call fails with FILE_CHANGED and nothing is written: read it again and retry with the Content MD5 it reports. Retrying with the same value after WRITE_NOT_APPLIED or OUTCOME_UNKNOWN is safe. There is no conditional write, so another client's write landing just before this one, or after a resend whose first attempt lands late, is overwritten. |
| `checkoutWaitSeconds` | integer, 0–50 | `0` | Seconds to keep retrying while a checkout holds the path (DELEGATION_CONFLICT); defaults to 0, which fails at once, at most 50. The first retry comes 1 s after the conflict and pauses then double up to 4 s, so 1 never retries; retrying stops with 10 s of the 50 s total left, so values above 40 wait no longer than 40. Each retry reads the file again, so expectedEtag is checked against the content the holder left. Without expectedEtag a write that waits overwrites whatever the holder wrote; pass expectedEtag to keep it. |

### `edit_file`

Changes part of a UTF-8 text file without sending the whole file back: each edit names the exact text to replace (`oldText`) and its replacement. The server reads the file, applies the edits in order in memory, and writes the result in one request, so either every edit lands or none does. If that write fails ambiguously, the server reads the file back and resends only while the file still holds the content that was read, as for `write_file`; a write proven not applied that was not resent returns `WRITE_NOT_APPLIED`, and a file that holds neither the old nor the new content returns `OUTCOME_UNKNOWN` with the MD5s to compare. `oldText` must match exactly, including whitespace and line endings, and must be unique unless `replaceAll` is set. When it is not found, the error quotes the nearest lines with their numbers; when it is ambiguous, the error lists the lines where it occurs. The result reports the replacement count, changed line ranges, new size, ETag and Content MD5.

Pass the Content MD5 from `read_file` or an earlier write result as `expectedEtag` to refuse the edit when the content changed since it was read, or the file no longer exists (`FILE_CHANGED`, with the current `contentMd5` to retry with). It is compared with the MD5 of the content being edited, not with the object's ETag, so it works for files written or created through the mount. Archil's object API cannot make a write conditional, so a write landing in the moment between that read and the edit's write, or after a resend whose first attempt the service applies late, is overwritten. The object API also cannot report a file's permissions or owner: the edited file gets the configured file owner (root unless `--file-uid` and `--file-gid` are set) and is written with `mode`. Without `mode`, a file whose text begins with `#!` is written as 0755 and any other as 0644, so pass `mode: 493` to keep an executable that is not a script executable.

`checkoutWaitSeconds` waits out a checkout as for `write_file`. Each retry reads the file again, so the edits and `expectedEtag` are checked against what the holder left: text the holder removed returns `EDIT_NO_MATCH`.

A path that passes through a symbolic link in a parent directory is not followed: the edit fails with `SYMLINK_NOT_FOLLOWED` naming the link. Edit the path the link points to, or use a shell command.

**Description** sent to the model, with title "Edit file" (changes state, destructive, not idempotent):

> Replace exact text in a UTF-8 file up to 1 MiB; all edits apply or none. expectedEtag (the Content MD5 from read_file or a write result) refuses with FILE_CHANGED if the content changed since. Symlinks are not followed: use exec_command.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | File path relative to /mnt/archil, or absolute within it. |
| `edits` | array | **required** | Replacements applied in order; each matches the text left by the previous. |
| `expectedEtag` | string, 1–256 chars | — | The Content MD5 that read_file, write_file or edit_file last reported for this file, not its ETag, which can be stale. If the content changed since or the file is gone, the call fails with FILE_CHANGED and nothing is written: read it again and retry with the Content MD5 it reports. Retrying with the same value after WRITE_NOT_APPLIED or OUTCOME_UNKNOWN is safe. There is no conditional write, so another client's write landing just before this one, or after a resend whose first attempt lands late, is overwritten. |
| `mode` | integer, 0–511 | — | Unix permission bits in decimal (420 = 0644, 493 = 0755); defaults to 0755 for #! files, else 0644. |
| `checkoutWaitSeconds` | integer, 0–50 | `0` | Seconds to keep retrying while a checkout holds the path (DELEGATION_CONFLICT); defaults to 0, which fails at once, at most 50. The first retry comes 1 s after the conflict and pauses then double up to 4 s, so 1 never retries; retrying stops with 10 s of the 50 s total left, so values above 40 wait no longer than 40. Each retry reads the file again, so expectedEtag and the edits are checked against the content the holder left. Pass expectedEtag to refuse if the holder changed the file. |

### `delete_files`

Deletes files, symbolic links and, with `recursive: true`, whole directories through the object API, without starting compute. Deletion is permanent. `dryRun: true` counts what would go and deletes nothing.

Every path is checked first, and one refused path leaves all of them in place: the disk root, the `.archil` namespace, a directory without `recursive`, and a path that leads through a symbolic link. A link named as a path, or found inside a directory, is deleted itself; what it points to is not touched. A path that does not exist is reported as `Did not exist`.

Archil can accept a delete and still leave the path in place, so the server lists the paths again afterwards and reports `Deleted …; confirmed by listing` only when nothing is left. Otherwise the result starts with `Incomplete` and says what failed, what is still there and what to do next. Files inside another execution's checkout are refused one by one, and the rest are deleted; when nothing could be deleted for that reason, the call fails with `DELEGATION_CONFLICT`. The deletion is not atomic, and there is no undo.

One call works within the 30-second file operation budget. If that runs out, making the same call again continues with what is left. For very large trees, `rm -rf` in `exec_command` with `checkoutPaths` on the directory is faster, because the sandbox then deletes without a round trip per file.

**Description** sent to the model, with title "Delete files" (changes state, destructive, idempotent):

> Delete files and, with recursive, whole directories without starting compute; prefer it to rm -rf. Permanent: dryRun counts first. Every path is checked before anything is deleted, and the result is confirmed by listing. Symlinks are deleted, never followed. A call that runs out of time reports Incomplete: make the same call again to continue. For trees of over about 50,000 files, run rm -rf in exec_command with checkoutPaths on the directory.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `paths` | array | **required** | Paths to delete, relative to /mnt/archil or absolute within it; no wildcards. One that does not exist is reported, not an error. |
| `recursive` | boolean | `false` | Delete directories with everything in them; without it, a directory refuses the whole call. |
| `dryRun` | boolean | `false` | Count what would be deleted and delete nothing. |

### `list_files`

Lists a directory on the shared disk without starting any compute. An immediate listing includes subdirectories; a recursive listing returns files only. The object API lists a symbolic link or special file (a FIFO or socket) as an empty file, so the listing checks each 0-byte entry with one HEAD request and prints the ones the object API refuses to read as `symlink or special file`; a page checks at most 64 such entries and ends with a continuation token before the first one it has not checked. A directory that is a symbolic link, or that lies beneath one, returns `SYMLINK_NOT_FOLLOWED` naming the link. Results are plain text and paged to fit the result byte budget: when the result ends with `Continue with continuationToken …`, pass that token with otherwise identical arguments to continue until every entry is returned.

A recursive listing leaves out `.git` and `node_modules` directories at any depth unless `exclude` names other directories, or is empty to include everything. Excluded directories are skipped without being read, and the result prints an `Excluded …` line counting and naming the ones it met, so their files are not mistaken for missing.

**Description** sent to the model, with title "List files" (read-only, non-destructive, idempotent):

> List a directory's entries; recursive lists only files and skips .git and node_modules unless exclude says otherwise. Use it instead of ls or find. Symlinks and special files are marked as such and not followed; a symlinked directory as path fails with SYMLINK_NOT_FOLLOWED: inspect links with exec_command (readlink).

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | `"."` | Directory path relative to /mnt/archil, or absolute within it. |
| `recursive` | boolean | `false` | List files recursively. |
| `limit` | integer, 1–1,000 | `200` | Maximum entries to return. |
| `exclude` | array | `[".git","node_modules"]` | Directory names or wildcard patterns to skip in recursive listings. |
| `continuationToken` | string, 1–4,096 chars | — | Previous page token; repeat all other arguments unchanged. |

### `stat_file`

Reports whether a path is a file or a directory as one plain-text summary line, with its size and content type for a file, and its ETag and modification time on following lines when available, without starting any compute.

A symbolic link or special file is reported as one (`Symlink or special file …`, with its modification time): the object API cannot read it, cannot say which of the two it is, and cannot say where a link points. A path that passes through a symbolic link in a parent directory is not followed and returns `SYMLINK_NOT_FOLLOWED` naming the link. Learn a link's target with `readlink` in `exec_command`, or stat the path it points to.

**Description** sent to the model, with title "Inspect file" (read-only, non-destructive, idempotent):

> Return a file's or directory's metadata, including its ETag, without reading it; expectedEtag takes the Content MD5 that read_file reports, not this ETag. A symlink or special file is reported as kind special, not followed: use exec_command (readlink).

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | File or directory path relative to /mnt/archil, or absolute within it. |

### `glob`

Finds files on the shared disk that match a glob pattern, without starting any compute. Supported syntax: `*`, `**` (as a whole path segment), `?`, character classes such as `[a-z]` and `[!0-9]`, and brace alternatives such as `{ts,tsx}`. A search scans at most 10,000 entries per call and stops before the result exceeds the result byte budget; when it stops early the result says the scan limit was reached and gives a continuation token, even if nothing has matched yet. The `Scanned:` line counts the entries examined by that call alone. Matching takes time proportional to the pattern and path lengths, whatever the pattern. A matched 0-byte entry is checked with one HEAD request, and one the object API refuses to read is marked `(symlink or special file)`; at most 64 are checked per page, as in `list_files`. A search directory that is a symbolic link returns `SYMLINK_NOT_FOLLOWED`.

`.git` and `node_modules` directories are left out unless `exclude` says otherwise, except where the pattern names them in its literal leading part (`node_modules/react/**` searches that package). The result names the directories that were skipped on an `Excluded …` line.

**Description** sent to the model, with title "Find files" (read-only, non-destructive, idempotent):

> Find files matching a glob pattern, skipping .git and node_modules unless exclude says otherwise; use it instead of find. Returns files only, marking symlinks and special files without following them; a symlinked directory fails with SYMLINK_NOT_FOLLOWED: use exec_command.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `pattern` | string, 1–4,096 chars | **required** | Glob pattern relative to directory or absolute; supports ** (whole segments) and brace alternatives; matches dotfiles. |
| `directory` | string, 1–4,096 chars | `"."` | Directory for relative patterns, resolved from /mnt/archil; omit for absolute patterns. |
| `limit` | integer, 1–1,000 | `200` | Maximum matching paths to return. |
| `exclude` | array | `[".git","node_modules"]` | Directory names or wildcard patterns to skip. |
| `continuationToken` | string, 1–4,096 chars | — | Previous page token; repeat all other arguments unchanged. |

### `grep`

Searches the text of files under a directory on the shared disk for a pattern, without starting any compute: it lists the directory and fetches the files through the object API, up to 16 at a time. Each match prints as `path:line:text`, in path order, with a line longer than 240 characters cut to a window around its first match and marked with `…`. The pattern is literal text unless `regex` is set, in which case it is a JavaScript regular expression with the `u` flag; `ignoreCase` works with both. `include` is a glob over paths relative to `directory`, such as `**/*.ts`, and narrows the listing to its literal leading directories.

By default it leaves out `.git`, `node_modules`, `.wrangler`, `dist`, `build`, `target`, `.next`, `.turbo`, `.cache`, `coverage`, `__pycache__` and `.venv` at any depth; `exclude` replaces that list, and `[]` searches everything. The directories it skipped are named on an `Excluded …` line, so a real source directory called `build` is never silently left out. A file over 1 MiB, such as a long log, is searched in 1 MiB ranges with its lines numbered across them; a file that grows meanwhile, like the log of a running command, is treated as appended to only while its first 4 KiB and the 4 KiB before the point the search reached, re-read each time the file is seen at a new size, still match: it is searched up to the size it had when its search began and named as grown, with what was appended left for `read_file` with `from: "end"`. A file that shrinks, changes in place (a new ETag at the same size), or grows with those bytes changed, as a rerun of `cmd > out.log` does, is searched again from line 1, once. It never fetches 0-byte entries (empty files, symbolic links and special files, which the listing cannot tell apart), and counts a file with a NUL byte in its first 8 KiB or invalid UTF-8 as binary; the `Scanned:` line counts each kind it skipped, so a link's target directory is never mistaken for searched. A file it could not search in full, because a line is over 1 MiB (the lines around it are searched), because it changed on every read, or because it grew during the search, is named under `Not searched in full:` with how to search it instead; later pages keep counting it, so no page of that search says `Search complete`.

A page holds up to `limit` matches (100 by default, at most 1,000) and stops before the result exceeds the result byte budget, before the 30-second call budget runs out, or once the call has read 64 MiB. A `Stopped:` line says which, and a continuation token is given exactly when something remains, so a capped search never reads as complete; `Search complete` means every text file was searched in full; when one was not, the last page says `Search finished, except for the files not searched in full` instead. Pass the token with the same arguments to continue from the next unreported line, which may lie inside a large file. A file that changed during the search is searched again from its first line, and the page says `Restarted:`. Listing counts as progress, so a slow listing of files that `include` rejects ends a page with a token rather than a timeout. A regular expression runs in a worker thread that is stopped when the budget runs out, so a pathological pattern ends the page early, or fails with `INVALID_PATTERN` when it ran for half the budget on a page's first file without finishing. A `directory` that is a file returns `NOT_DIRECTORY` with the parent directory and an `include` that searches just that file.

**Description** sent to the model, with title "Search files" (read-only, non-destructive, idempotent):

> Search file contents under a directory for a literal or regular-expression pattern without starting compute; returns path:line:text, searches large files in ranges, skips build output and binary files, and reports what it scanned, skipped or could not search in full.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `pattern` | string, 1–1,000 chars | **required** | Text to find within one line; a literal unless regex is true. |
| `regex` | boolean | `false` | Treat pattern as a JavaScript regular expression (u flag) instead of literal text. |
| `ignoreCase` | boolean | `false` | Match letters regardless of case. |
| `directory` | string, 1–4,096 chars | `"."` | Directory to search relative to /mnt/archil, or absolute within it. |
| `include` | string, 1–4,096 chars | — | Glob over paths relative to directory that a file must match, such as **/*.ts. |
| `exclude` | array | `[".git","node_modules",".wrangler","dist","build","target",".next",".turbo",".cache","coverage","__pycache__",".venv"]` | Directory names or wildcard patterns to skip; replaces the default list, so [] searches everything. |
| `limit` | integer, 1–1,000 | `100` | Maximum matching lines to return. |
| `continuationToken` | string, 1–4,096 chars | — | Previous page token; repeat all other arguments unchanged. |

<!-- END GENERATED: tools -->

## Skills

The server serves one skill, `skill://archil-mcp/SKILL.md`, through the MCP Skills extension (`io.modelcontextprotocol/skills`). A client that supports the extension lists it with `skills/list` and loads it only when it needs it, so the guidance costs no context until then. The skill ships in the package and is the same for every install: it needs no setting, no Archil credentials and no reachable disk. It is the usage manual for agents: `SKILL.md` holds the core rules (the fresh environment of each command, following long commands and paging their output instead of re-running them, exit codes that tell the truth, checkouts, recovery after a lost reply or an uncertain write, and sizing), and four files beside it under `references/` hold the detail a client reads only when it needs it: following and recovery, checkouts and git, sizing by workload, and known disk behaviour with workarounds. Every file is listed in the skill's entry with its own digest, so a client verifies each one it reads. The manual carries no project-specific text; a project's own guidance belongs in its config `instructions`. A client without the extension sees one extra resource and resource template and is otherwise unaffected.

## Limitations

- **The default image has no uv or Cargo.** It is `node:24-bookworm` with Bash, Node.js, npm, Python 3 and a C toolchain. Select another image with `--base-image` or `--image-id` if you need them.
- **Archil limits the time budget.** The server sets no limit of its own. Archil currently refuses a budget over 86,400 seconds, and the command then reports `Failed to start` with Archil's message.
- **Stopping a command is abrupt.** `terminate_process` and the shell's Ctrl-C stop the command and its environment without a signal the command could handle. To interrupt a program gracefully, start it with `terminal: true` and send Ctrl-C with `write_stdin`.
- **Sizes are not checked in advance.** A size your Archil plan does not allow is refused by Archil when the command starts.
- **stdout and stderr can arrive grouped.** Archil buffers each stream, so lines a command writes to both in quick succession may not keep their interleaving. Nothing is lost; use `2>&1` inside the command when the order matters. This applies to the tools and the shell alike.
- **File writes do not wait for open files.** `write_file` and `edit_file` replace a file even while a running command has it open for writing; that command's later writes through its open file are lost or fail with an I/O error. Stop the command first, or let it write the file itself.
- **`edit_file` cannot keep permissions.** Archil's object API reports neither a file's mode nor its owner, so an edited file gets the configured owner (root unless `--file-uid` and `--file-gid` are set; see [file owner](docs/configuration.md#file-owner)) and the `mode` you pass. Without one, a file that begins with `#!` is written as 0755 and any other as 0644.
- **The write guard is not atomic.** The object API cannot make a write conditional, so `expectedEtag` on `write_file` and `edit_file` is checked by reading the file just before the write. A write by another client landing in that moment is overwritten, and so can be one landing after a resend whose first attempt the service applies late. The guard compares the content's MD5 (the `Content MD5` that `read_file` reports), not the ETag, which Archil leaves stale after an in-place write through the mount and does not make an MD5 for a file created there.
- **`delete_files` is neither atomic nor reversible.** It works for up to 30 seconds per call and reports `Incomplete` with what is left when it stops early; the same call continues. A file whose name is not valid UTF-8 is invisible to Archil's object API, so the result reports its directory as still there; delete it with `rm` in `exec_command`. A running command may still see deleted files for a short time through its own cache.
- **The file tools do not follow symbolic links.** Archil's object API cannot read a link, tell it from a FIFO or socket, or say where it points. `stat_file`, `list_files` and `glob` show such an entry as a `symlink or special file`, and a path through a link returns `SYMLINK_NOT_FOLLOWED` naming it; `grep` counts it as skipped. Use the path the link points to, or a shell command (`readlink`, `cat`) in `exec_command`.
- **Symlinks on the disk can report the wrong size.** In commands after the one that created it, `lstat` on the mounted disk can return 4096 as a symbolic link's size instead of the length of its target. Git compares that size with the one in its index, so `git status` can list an unchanged symlink, for example one in a freshly cloned repository, as modified (` M`) while `git diff` is empty, and `git update-index --refresh` cannot clear it. `readlink` and following the link are unaffected. This comes from Archil's filesystem, not from this server, and no Git setting avoids it; `git add <link>` records the size the disk now reports, which stays clean until the link is recreated.
- **Not yet verified live:** the ChatGPT tunnel route.

## More documentation

| Document | Read it to |
|---|---|
| [docs/configuration.md](docs/configuration.md) | See every option and environment variable, the config file and its keys, env files, local state, logging and exit codes, and the full `shell`, `cp` and `config` help |
| [docs/results.md](docs/results.md) | Interpret plain-text results, output paging, retries and error codes |
| [docs/tools.json](docs/tools.json) | Get the tool definitions in the form `tools/list` returns them |
| [archil-mcp.schema.json](archil-mcp.schema.json) | Validate an `archil-mcp.json` config file, or point your editor at it |
| [CHANGELOG.md](CHANGELOG.md) | See what changed in each release |
| [AGENTS.md](AGENTS.md) | Work on this package's source |

## Development

Run checks for this package only:

```bash
yarn workspace @goodfoot/archil-mcp run typecheck
yarn workspace @goodfoot/archil-mcp run lint
yarn workspace @goodfoot/archil-mcp run test
yarn workspace @goodfoot/archil-mcp run build
yarn workspace @goodfoot/archil-mcp run docs        # regenerate the generated docs
yarn workspace @goodfoot/archil-mcp run test:live   # creates and deletes real Archil resources
yarn workspace @goodfoot/archil-mcp run smoke:pack  # pack and run the tarball through npx (before a release)
```

From a checkout, point a client at `node /path/to/packages/archil-mcp/build/dist/src/main.js` instead of `npx`.

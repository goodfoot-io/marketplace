# Archil MCP

`@goodfoot/archil-mcp` is an MCP server that gives an AI assistant a shell and a file system on one of your [Archil](https://docs.archil.com/) disks. The assistant runs commands in Archil's cloud compute with the disk mounted at `/mnt/archil`, and reads and writes files on the same disk directly. Nothing runs on your own machine except this small server, which your MCP client starts for you.

It provides ten tools:

- **Shell:** `exec_command`, `read_process`, `write_stdin`, `terminate_process`, `list_processes`
- **Files:** `read_file`, `write_file`, `list_files`, `stat_file`, `glob`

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

It asks for your API key (hidden as you type) and region, checks the key, then asks for a disk ID from the list it shows; leave it blank to create a new disk after confirming its name. It writes `./archil-mcp.json` and `./.env.archil` (the key only, mode 600), offers to add `.env.archil` to `.gitignore`, checks the result as the server would at startup, and prints the command that adds the server to Claude Code. Existing files are updated only after you confirm the changes. Details are in [docs/configuration.md](docs/configuration.md#setup-wizard).

### Try it by hand

Try it from a terminal first. The server talks MCP over stdin and stdout, so on success it waits silently; press Ctrl-C to stop it. A problem with the key, region or disk is reported on stderr with exit code 1.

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
| Command size and budget | `--vcpu-count`, `--mem-size-mib`, `--timeout-seconds` | 2 vCPU, 4096 MiB, 300 s |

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
  "cp": { "parallel": 16, "exclude": ["node_modules/", "*.log"] }
}
```

- **Where:** `./archil-mcp.json` in the directory the process starts in, merged key by key over your user file, `~/.config/archil-mcp.json` (or `$XDG_CONFIG_HOME/archil-mcp.json`). `--config=<path>` or `ARCHIL_MCP_CONFIG` reads one named file instead.
- **Precedence:** command-line option, then environment variable, then `.env.archil`, then `.env`, then the project file, then the user file, then the default.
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

Check it with `claude mcp list` (look for `✔ Connected`) or `/mcp` inside a session. Claude Code asks before using a project's `.mcp.json` servers for the first time. [Claude Code MCP docs](https://code.claude.com/docs/en/mcp)

While a call takes more than half a second, the server sends progress that Claude Code shows under its `Calling archil` line: the command's `label` when the model gives one, otherwise `$ ` and the command's first line, or the path or execution being worked on. Press Ctrl+O to see each call as `archil - Shell (MCP)(command: "…")` with its result. Claude Code displays, and gives the model, a tool's structured result, so results appear as JSON rather than plain command output.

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

The Python Agents SDK starts stdio servers with `MCPServerStdio`. Its default session timeout is 5 seconds. The server answers `initialize` without waiting for Archil, but a first tool call waits for the background checks and a command can take up to 20 seconds to return, so raise it:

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

Any client that launches stdio MCP servers can use the same three parts: the command `npx -y @goodfoot/archil-mcp --disk-id=<id>`, `ARCHIL_API_KEY` in the server's environment, and optionally `ARCHIL_REGION`. Allow about 30 seconds for the first `npx` download. A tool call can wait up to 20 seconds before it returns.

## How commands run

- **Where:** a command with a budget of at most 300 seconds, and no `stdin`, `terminal` or `cancellable`, runs as an Archil serverless execution at the requested size. Any other command gets its own dedicated sandbox, which is stopped and deleted when the command ends. No idle compute is kept running.
- **What is shared:** the disk, mounted at `/mnt/archil`, which is also the default working directory. `/tmp`, background processes and shell state do not survive between commands.
- **Installed tools:** `npm install --global` installs under `/mnt/archil/.tools`, which is on `PATH` in every later command. uv and Cargo use the same directory when the image provides them; the default image does not. To put your own disk directories on `PATH`, set `"path": ["$PATH", "/mnt/archil/bin"]` in `archil-mcp.json` (see [configuration](docs/configuration.md)).
- **Long commands:** `exec_command` waits up to 10 seconds, then returns a handle. Use `read_process` to follow the output, and `terminate_process` to stop a dedicated execution.
- **Finished means saved:** a result reports `durability: confirmed` once the command's writes to the disk are known to be committed, and `cleanup: confirmed` once its sandbox is deleted.
- **Cleanup after a crash:** the server records each sandbox it creates and, on its next start, deletes any it left behind. It only ever deletes sandboxes that it labelled itself.

[docs/results.md](docs/results.md) explains every result field and error.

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
- **Tab completion:** Tab completes command names and file and directory names on the disk, relative to your working directory; after `cd` it offers directories only. Command names come from the built-ins, a fixed list of common commands, the programs in the shared tool directories (`npm/bin`, `uv/bin`, `uv/python-bin`, `cargo/bin`), and the programs in any directory on the disk named by the `path` setting. Completion reads the disk's file listing and never starts a command; each listing is reused for 5 seconds, and a listing that takes longer than 300 ms offers nothing. Programs that exist only in the image are offered only when they are among the common commands.
- **Ctrl-C:** serverless commands cannot be stopped. The first Ctrl-C explains this; the second returns you to the prompt while the command finishes on its own. Ctrl-D at the prompt leaves the shell.
- **Exit status:** the command's own exit code; 124 when it reached its deadline; 125 when it could not start; 130 after you stopped following it with Ctrl-C; 1 for a shell or service error.
- **Beside an MCP server:** the shell takes the same options and runs the same Archil checks and cleanup as the server. The prompt appears without waiting for the checks; the first command that needs Archil waits for them. It keeps its own default state directory (`<state-base>/archil-mcp/<disk-id>-shell`), so it can run alongside a server for the same disk.

Limitations:

- **No interactive programs.** Commands get no terminal and their stdin is closed, so editors, pagers and programs that prompt for input do not work.
- **stdout and stderr can arrive out of order.** Archil delivers each stream in separate chunks, so lines written to both in quick succession may print grouped by stream (for example `err1` before `out1`). Nothing is lost, and output spaced out in time keeps its order; add `2>&1` to a command when the exact interleaving matters.
- **Only the disk persists.** `$?`, background jobs, `/tmp` and anything set inside a command (for example `cd` inside `cd a && ls`) are gone by the next line.
- **Each line has a budget.** It is `--timeout-seconds`, 300 seconds by default. A budget over 300 seconds runs each line in a dedicated sandbox instead, which takes longer to start.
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

Runs a Bash command against the shared disk, which is mounted at `/mnt/archil` in every execution. Each call gets a fresh environment: nothing in `/tmp`, no background process and no shell state carries over to the next call. Only files on the shared disk persist.

The server chooses where the command runs. A command with a budget of at most 300 seconds and no `stdin`, `terminal` or `cancellable` runs as an Archil serverless execution at the requested size. Anything else gets a fresh dedicated sandbox, which is stopped and deleted when the command ends. The call waits up to 10 seconds for the command to finish (not at all when `stdin` or `terminal` is set, so you can send input). A command still running after that returns its handle and output so far; follow it with `read_process`.

Pass the same `operationId` when retrying after a lost reply: the server returns the original execution instead of running the command twice.

**Description** sent to the model, with title "Shell" (changes state, destructive, not idempotent):

> Run a shell command in the shared workspace. Return its result or an execution handle for subsequent observation and input.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `command` | string, 1–65,536 chars | **required** | Bash source to execute once. At most 65,536 UTF-8 bytes; a fresh shell is used for each new execution. |
| `label` | string, 1–128 chars | — | Optional short description of what the command does, such as "Run the test suite". Shown in execution listings and in the client's progress display while the command runs. |
| `cwd` | string, 1–4,096 chars | — | Working directory for the command. Omission uses the startup workdir, initially /mnt/archil. Relative paths start at /mnt/archil; absolute paths use the command's filesystem. |
| `env` | object of string values, up to 128 entries, names match `^(?!ARCHIL_MCP_INTERNAL_)[A-Za-z_][A-Za-z0-9_]*$` | `{}` | Explicit string environment overrides for this command. The MCP host's environment is not forwarded. Overrides also replace shared-tool defaults if their names match. At most 128 entries and 65,536 UTF-8 bytes in total; ARCHIL_MCP_INTERNAL_ names are reserved. |
| `vcpuCount` | integer, 1–32 | server default, initially `2` | Allocated vCPUs. Omission uses the startup default, initially 2. The account and region must support the requested size. |
| `memSizeMib` | integer, 256–65,536 | server default, initially `4096` | Allocated memory in MiB. Omission uses the startup default, initially 4096. The account and region must support the requested size. |
| `timeoutSeconds` | integer, 1–86,400 | server default, initially `300` | Finite execution budget and host deadline from acceptance, including setup. Omission uses the startup default, initially 300. The provider receives the remaining runtime at submission; in-flight startup and network delays can extend actual remote completion. Polling never renews the budget. |
| `stdin` | boolean | `false` | Keep standard input available for later writes. False closes nonterminal input before the command runs. |
| `terminal` | boolean | `false` | Allocate a pseudo-terminal for terminal-aware programs. Implies open standard input and combines output into a terminal channel. |
| `cancellable` | boolean | `false` | Guarantee that explicit cancellation can be requested while the command is running. Actual termination is reported only after confirmation. |
| `operationId` | string, 1–128 chars | — | Optional caller-chosen retry identity. Reusing it with the same execution arguments returns the existing execution; conflicting arguments fail. A new identity is generated when omitted. |
| `maxOutputBytes` | integer, 4–65,536 | `32768` | Maximum UTF-8 output bytes returned in this response. Retained output remains available through a cursor. |

### `read_process`

Reports an execution's state and returns a page of its retained output. Reading never consumes output: pass `nextCursor` from the previous result to continue, or omit `cursor` to start again from the earliest retained byte.

Use `waitSeconds` to wait for new output or a state change. A wait that times out, or a cancelled MCP request, ends only the wait; the command keeps running. `completionConfirmed` and `observationComplete` tell you when there is nothing more to wait for.

**Description** sent to the model, with title "Read output" (read-only, non-destructive, idempotent):

> Observe an execution and retrieve retained output without consuming it.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `executionId` | string, 1–128 chars | **required** | Execution handle returned by exec_command in this server instance. |
| `cursor` | string, 1–4,096 chars | — | Output position returned by a previous execution response. Omission begins at the earliest retained output; any earlier output loss is reported explicitly. |
| `waitSeconds` | integer, 0–60 | `10` | Maximum seconds to wait for a relevant state change. Zero returns immediately. Clamped to the startup maximum; does not extend the execution deadline. |
| `maxOutputBytes` | integer, 4–65,536 | `32768` | Maximum UTF-8 output bytes returned in this response. Retained output remains available through a cursor. |
| `knownStateVersion` | integer, 0–9,007,199,254,740,991 | — | Last observed state version. Return immediately when a newer state is already known, even when there is no new output. |

### `write_stdin`

Sends text to an execution started with `stdin: true` or `terminal: true`. Include any newline the program expects. Set `closeStdin` to signal end of input to a program reading a pipe; a terminal has no pipe to close, so send its own control characters instead (for example `\u0004` for Ctrl-D).

Input written before the environment is ready is queued and delivered in order. Pass a `writeId` to make a retried write safe: the server reports the original delivery instead of sending the text again.

**Description** sent to the model, with title "Send input" (changes state, destructive, not idempotent):

> Send text to an active execution or finish its standard input.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `executionId` | string, 1–128 chars | **required** | Execution handle whose standard input is still open. |
| `data` | string, up to 65,536 chars | `""` | UTF-8 text to send, including any desired newline or terminal control characters. At most 65,536 encoded bytes. |
| `closeStdin` | boolean | `false` | After sending the text, close nonterminal standard input. Closing a terminal this way is unsupported and rejects the whole write before any bytes are sent. |
| `writeId` | string, 1–128 chars | — | Optional caller-chosen identity for this input mutation. Repeating it with identical text and close intent recovers its acknowledgment without another write. |

At least one must hold: `data` is non-empty, or `closeStdin` is `true`.

### `terminate_process`

Stops a dedicated execution and its whole environment, then deletes the sandbox. The result reports whether the stop and the cleanup were confirmed.

Short serverless executions cannot be cancelled: for an active one this returns `CANCELLATION_UNSUPPORTED` and the command continues until it finishes or reaches its deadline. Start work with `cancellable: true` when you may need to stop it. Terminating an execution that has already finished changes nothing and returns its record.

**Description** sent to the model, with title "Stop execution" (changes state, destructive, idempotent):

> Request that an execution stop and report whether termination has been confirmed.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `executionId` | string, 1–128 chars | **required** | Execution handle to terminate. A completed execution is an idempotent no-op. |
| `waitSeconds` | integer, 0–60 | `10` | Maximum seconds to wait for a relevant state change. Zero returns immediately. Clamped to the startup maximum; does not extend the execution deadline. |

### `list_processes`

Lists this server's executions and reports its configuration: the shared workspace root, default resources and image, which shared tools (Bash, npm, uv, Cargo) the image provides, and the server's limits. It never starts compute, so it is a safe first call.

Pass an `operationId` to find out what happened to a start whose reply was lost.

**Description** sent to the model, with title "List executions" (read-only, non-destructive, idempotent):

> List active executions and inspect retained execution results.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `includeCompleted` | boolean | `false` | Include recently completed executions in addition to active or unresolved executions. |
| `operationId` | string, 1–128 chars | — | Look up one retry identity, including its retained completed result regardless of includeCompleted. A missing result does not prove that the command never ran. |
| `limit` | integer, 1–100 | `100` | Maximum execution records to return. |
| `continuationToken` | string, 1–4,096 chars | — | Opaque continuation token from the preceding matching request. Repeat all other query arguments unchanged; tokens expire with this server instance. |

Do not combine `operationId` and `continuationToken`.

### `read_file`

Reads a whole file from the shared disk through Archil's object API, without starting any compute. Text must be valid UTF-8; use `encoding: "base64"` for binary files. Files larger than 1 MiB are refused rather than truncated; read an excerpt with a shell command instead.

**Description** sent to the model, with title "Read file" (read-only, non-destructive, idempotent):

> Read the complete contents of a file in the shared workspace.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | File path, relative to /mnt/archil or absolute within /mnt/archil. Paths outside the shared workspace are unsupported. |
| `encoding` | `"utf8"` or `"base64"` | `"utf8"` | Represent the complete file as strict UTF-8 text or standard padded base64. |

### `write_file`

Creates or replaces a file on the shared disk without starting any compute. Missing parent directories are created. The write is all-or-nothing and is never retried automatically: if the outcome is uncertain the server says so (`OUTCOME_UNKNOWN`) instead of guessing.

**Description** sent to the model, with title "Write file" (changes state, destructive, idempotent):

> Create or replace a file in the shared workspace.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | Destination file path, relative to /mnt/archil or absolute within /mnt/archil. Paths outside the shared workspace are unsupported. |
| `content` | string, up to 1,398,104 chars | **required** | Complete replacement contents in the selected encoding. At most 1,048,576 decoded bytes; empty content creates an empty file. |
| `encoding` | `"utf8"` or `"base64"` | `"utf8"` | Represent the complete file as strict UTF-8 text or standard padded base64. |
| `mode` | integer, 0–511 | `420` | Unix permission bits as a decimal integer, such as 420 for 0644 or 493 for 0755. The replacement receives these permissions; existing permissions are not preserved. |

### `list_files`

Lists a directory on the shared disk without starting any compute. An immediate listing includes subdirectories; a recursive listing returns files only. Results are paged: pass `continuationToken` with otherwise identical arguments to continue.

**Description** sent to the model, with title "List files" (read-only, non-destructive, idempotent):

> List files and directories in the shared workspace.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | `"."` | Directory to list, relative to /mnt/archil or absolute within it. |
| `recursive` | boolean | `false` | Include descendant entries. False returns immediate children. |
| `limit` | integer, 1–1,000 | `1000` | Maximum returned entries, counting both object entries and directories. |
| `continuationToken` | string, 1–4,096 chars | — | Opaque continuation token from the preceding matching request. Repeat all other query arguments unchanged; tokens expire with this server instance. |

### `stat_file`

Reports whether a path is a file or a directory, with its size, ETag and modification time when available, without starting any compute.

**Description** sent to the model, with title "Inspect file" (read-only, non-destructive, idempotent):

> Inspect metadata for a file or directory in the shared workspace.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | File or directory path, relative to /mnt/archil or absolute within it. |

### `glob`

Finds paths on the shared disk that match a glob pattern, without starting any compute. Supported syntax: `*`, `**` (as a whole path segment), `?`, character classes such as `[a-z]` and `[!0-9]`, and brace alternatives such as `{ts,tsx}`. A search scans at most 10,000 entries per call; when it stops early it says so and returns a continuation token, even if nothing has matched yet.

**Description** sent to the model, with title "Find files" (read-only, non-destructive, idempotent):

> Find paths matching a glob pattern in the shared workspace.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `pattern` | string, 1–4,096 chars | **required** | Relative glob pattern beneath directory. Supports *, **, ?, character classes, and brace alternatives. Absolute patterns are accepted only within /mnt/archil when directory is omitted or '.', and are anchored at that root. |
| `directory` | string, 1–4,096 chars | `"."` | Search root relative to /mnt/archil, or an absolute directory within it. Absolute patterns require the default search root. |
| `limit` | integer, 1–1,000 | `1000` | Maximum matching object paths to return. |
| `continuationToken` | string, 1–4,096 chars | — | Opaque continuation token from the preceding matching request. Repeat all other query arguments unchanged; tokens expire with this server instance. |

<!-- END GENERATED: tools -->

## Limitations

- **The default image has no uv or Cargo.** It is `node:24-bookworm` with Bash, Node.js, npm, Python 3 and a C toolchain. Select another image with `--base-image` or `--image-id` if you need them; `list_processes` reports what the current image provides.
- **Short serverless commands cannot be stopped.** Set `cancellable: true` on work you may need to stop.
- **Sizes are not checked in advance.** A size your Archil plan does not allow is refused by Archil when the command starts.
- **stdout and stderr can arrive grouped.** Archil buffers each stream, so lines a command writes to both in quick succession may not keep their interleaving. Nothing is lost; use `2>&1` inside the command when the order matters. This applies to the tools and the shell alike.
- **One server per state directory.** Two servers for the same disk need different `--state-dir` values.
- **Not yet verified live:** the exact response Archil gives when another client holds a file, and the ChatGPT tunnel route.

## More documentation

| Document | Read it to |
|---|---|
| [docs/configuration.md](docs/configuration.md) | See every option and environment variable, the config file and its keys, env files, local state, logging and exit codes, and the full `shell`, `cp` and `config` help |
| [docs/results.md](docs/results.md) | Interpret result fields, output paging, retries and error codes |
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

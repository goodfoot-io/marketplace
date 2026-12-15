# Archil MCP

`@goodfoot/archil-mcp` is an MCP server that gives an AI assistant a shell and a file system on one of your [Archil](https://docs.archil.com/) disks. The assistant runs commands in Archil's cloud compute with the disk mounted at `/mnt/archil`, and reads and writes files on the same disk directly. Nothing runs on your own machine except this small server, which your MCP client starts for you.

It provides eleven tools:

- **Shell:** `exec_command`, `read_process`, `write_stdin`, `terminate_process`, `list_processes`
- **Files:** `read_file`, `write_file`, `edit_file`, `list_files`, `stat_file`, `glob`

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
- **Instructions for the model:** `instructions` adds your own text after the server's built-in instructions, which Claude Code puts in the session context when the server connects. A project file's text replaces the user file's, and no length limit is set. See [instructions for the model](docs/configuration.md#instructions-for-the-model).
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

Check it with `claude mcp list` (look for `✔ Connected`) or `/mcp` inside a session. Claude Code asks before using a project's `.mcp.json` servers for the first time. If the first start fails with `Connection closed`, the first `npx` download may have outlasted Claude Code's startup timeout; start Claude Code with a longer one, such as `MCP_TIMEOUT=60000 claude` (milliseconds), or run `claude --debug` to see the server's own message. [Claude Code MCP docs](https://code.claude.com/docs/en/mcp)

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

- **Where:** a command with a budget of at most 1800 seconds runs as an Archil serverless execution at the requested size, including one that takes input or a terminal. A longer budget gets its own dedicated sandbox, which takes a few seconds to create and is stopped and deleted when the command ends. No idle compute is kept running.
- **What is shared:** the disk, mounted at `/mnt/archil`, which is also the default working directory. Every command starts in a fresh environment: the working directory, environment variables, `/tmp`, background processes and shell state do not survive between commands.
- **Non-interactive by default:** pagers are set to `cat`, Git does not prompt for credentials, apt does not ask questions, pip and tqdm draw no progress bars, and colour is off outside a terminal. A command's `env` can replace any of these.
- **Installed tools:** `npm install --global` installs under `/mnt/archil/.tools`, which is on `PATH` in every later command. uv and Cargo use the same directory when the image provides them; the default image does not. To put your own disk directories on `PATH`, set `"path": ["$PATH", "/mnt/archil/bin"]` in `archil-mcp.json` (see [configuration](docs/configuration.md)).
- **Long commands:** `exec_command` waits up to 10 seconds, then returns a handle. Use `read_process` to follow the output (`from: "end"` reads the last part, where failures usually are), and `terminate_process` to stop an execution.
- **Small results:** execution results are compact by default and a page holds 24 KiB of output, which keeps a result within what MCP clients show inline. `verbose: true` returns the full record; terminal output is shown without escape sequences unless `raw: true` is set.
- **Finished means saved:** the full record reports `durability: confirmed` once the command's writes to the disk are known to be committed (for a serverless command, Archil commits them before it returns the exit), and `cleanup: confirmed` once its sandbox is deleted. A compact result leaves both out when they reach that outcome and shows them whenever they have not.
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
- **Ctrl-C:** stops the running command at once and returns you to the prompt. The command gets no signal it could handle, so it cannot clean up. Ctrl-D at the prompt leaves the shell.
- **Exit status:** the command's own exit code; 124 when it reached its deadline; 125 when it could not start; 130 after you stopped it with Ctrl-C; 1 for a shell or service error. A signal that ends `--command` or script mode stops the running command and exits 130 (`SIGINT`) or 143 (`SIGTERM`), never the status of an earlier line.
- **Beside an MCP server:** the shell takes the same options and runs the same Archil checks and cleanup as the server. The prompt appears without waiting for the checks; the first command that needs Archil waits for them. It keeps its own default state directory (`<state-base>/archil-mcp/<disk-id>-shell`), so it can run alongside a server for the same disk.

Limitations:

- **No interactive programs.** Commands get no terminal and their stdin is closed, so editors, pagers and programs that prompt for input do not work.
- **stdout and stderr can arrive out of order.** Archil delivers each stream in separate chunks, so lines written to both in quick succession may print grouped by stream (for example `err1` before `out1`). Nothing is lost, and output spaced out in time keeps its order; add `2>&1` to a command when the exact interleaving matters.
- **Only the disk persists.** `$?`, background jobs, `/tmp` and anything set inside a command (for example `cd` inside `cd a && ls`) are gone by the next line.
- **Each line has a budget.** It is `--timeout-seconds`, 120 seconds by default. A budget over 1800 seconds runs each line in a dedicated sandbox instead, which takes longer to start.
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

Commands run non-interactively. Before the command, the server sets `PAGER`, `GIT_PAGER`, `GH_PAGER` and `MANPAGER` to `cat`, `GIT_TERMINAL_PROMPT=0`, `DEBIAN_FRONTEND=noninteractive`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1` and, without a terminal, `NO_COLOR=1`, plus `LANG=C.UTF-8` when the image sets no `LANG`. Any of them can be replaced through `env`.

The server chooses where the command runs. A command with a budget of at most 1800 seconds runs as an Archil serverless execution at the requested size, whether or not it takes input or a terminal. A longer budget gets a fresh dedicated sandbox, which takes a few seconds to create and is stopped and deleted when the command ends. The call waits up to 10 seconds for the command to finish; with `stdin` or `terminal` set it waits only about a second, for the program's first output, so you can send input. A command still running after that returns its handle and output so far; follow it with `read_process`. The default time budget is 120 seconds. Starting can itself be slow. Archil prepares an image the first time it is used, which has taken about 30 seconds; later commands usually start within half a second, or within about 10 seconds when the account is at capacity. While a command is still `starting` after 30 seconds, the result includes `startingForSeconds`: Archil has not confirmed the start, and a start this slow is likely a provider fault. A transient provider failure while starting (for example an internal server error or an unreachable VM) returns `failedToStart` with `RESOURCE_UNAVAILABLE`, which is worth resubmitting with a new `operationId`; a connection that closes before Archil confirms the start returns `unknown` instead, because the command may have run.

Pass the same `operationId` when retrying after a lost reply: the server returns the original execution instead of running the command twice.

**Description** sent to the model, with title "Shell" (changes state, destructive, not idempotent):

> Run a Bash command in the shared workspace at /mnt/archil. Every command starts in a fresh environment: no working directory, variables or background processes carry over, and only files under /mnt/archil persist between commands. The call waits up to 10 seconds for the command to finish and returns its output and exit code. If status is still starting or running, call read_process with nextCursor until it has exited. With stdin or terminal set, the call waits only about a second for the program's first output, so that input can be sent. A page holds the first maxOutputBytes of output; when hasMoreOutput is true, failures and summaries are usually at the end, so read_process with from "end" before paging through the rest. The first command with a new image or after a long idle period can take tens of seconds to start; while status is starting after 30 seconds, startingForSeconds reports how long Archil has not confirmed the start. Commands run as root unless the server is set to run them as the owner of the files it writes; list_processes with includeServerInfo reports the account as defaults.user ("root" or "uid:gid"). On the disk, a symbolic link can report a size of 4096 in commands after the one that created it, so git status may list an unchanged symlink as modified while git diff is empty; readlink is unaffected.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `command` | string, 1–65,536 chars | **required** | Bash source to execute once. At most 65,536 UTF-8 bytes; a fresh shell is used for each new execution. |
| `label` | string, 1–128 chars | — | Optional short description of what the command does, such as "Run the test suite". Shown in execution listings and in the client's progress display while the command runs. |
| `cwd` | string, 1–4,096 chars | — | Working directory for the command. Omission uses the startup workdir, initially /mnt/archil. Relative paths start at /mnt/archil; absolute paths use the command's filesystem. |
| `env` | object of string values, up to 128 entries, names match `^(?!ARCHIL_MCP_INTERNAL_)[A-Za-z_][A-Za-z0-9_]*$` | `{}` | Explicit string environment overrides for this command. The MCP host's environment is not forwarded. Overrides also replace the server's configured defaults and shared-tool defaults if their names match. At most 128 entries and 65,536 UTF-8 bytes in total, counting the configured defaults; ARCHIL_MCP_INTERNAL_ names are reserved. |
| `vcpuCount` | integer, 1–32 | server default, initially `2` | Allocated vCPUs. Omission uses the startup default, initially 2. The account and region must support the requested size. |
| `memSizeMib` | integer, 256–65,536 | server default, initially `4096` | Allocated memory in MiB. Omission uses the startup default, initially 4096. The account and region must support the requested size. |
| `timeoutSeconds` | integer, 1–86,400 | server default, initially `120` | Seconds the command may take, counted from acceptance and including environment startup. Omission uses the startup default, initially 120. A budget over 1800 seconds runs in a dedicated environment that takes a few seconds to create and remove. The provider enforces the remaining time from the moment the command starts, so a slow start can let the command run past deadlineAt. Polling never renews the budget. |
| `stdin` | boolean | `false` | Keep standard input open so write_stdin can send text. The call then waits only about a second for the program's first output. False closes nonterminal input before the command runs. |
| `terminal` | boolean | `false` | Allocate a pseudo-terminal for terminal-aware programs. Implies open standard input, so the call waits only about a second for first output, and combines output into a terminal channel, which results show cleaned of escape sequences unless raw is set. A program ended by Ctrl-C usually reports exitCode -1, which means a signal ended it. |
| `operationId` | string, 1–128 chars | — | Optional caller-chosen retry identity. Reusing it with the same execution arguments returns the existing execution; conflicting arguments fail. A new identity is generated when omitted. |
| `maxOutputBytes` | integer, 4–65,536 | `24576` | Maximum output bytes returned in this response. The default keeps a page of ordinary text small enough for MCP clients to show inline; ask for more only when needed. Retained output remains available through a cursor. |
| `raw` | boolean | `false` | For an execution with a terminal, return the output exactly as received. By default terminal output is cleaned: escape sequences are removed and each line shows only its final state after carriage-return redraws. Cursors and byte counts always refer to the raw output. Executions without a terminal are never altered. |
| `verbose` | boolean | `false` | Return the full execution record: timestamps, resources, retention, all cursors, the state version, event offsets, and cleanup and durability detail. By default the result keeps only what is needed to act on it. |

### `read_process`

Reports an execution's state and returns a page of its retained output. Reading never consumes output: pass `nextCursor` from the previous result to continue, or omit `cursor` to start again from the earliest retained byte. With `from: "end"` it returns the last part of the output instead, starting at a whole line, which is where a failing build or test run usually says what went wrong; `skippedBytes` counts what came before.

Use `waitSeconds` (at most 50) to wait for output new to this call or a state change. A read with no cursor waits for output that arrives after the call begins, even when earlier output is already present; a cursor read returns at once when unread output already follows the cursor, and a `from: "end"` read waits for output past the current end. Once output arrives the call keeps collecting until the output has been quiet for about a second, the page is full, the wait ends or the execution finishes, so one call returns a whole burst rather than its first line. When output remains after the page, `unreadBytes` reports how much is already retained there; a no-cursor read that returns a full first page with a large `unreadBytes` has shown only the beginning, so continue with `nextCursor` or read `from: "end"`. A wait that times out, or a cancelled MCP request, ends only the wait; the command keeps running. After the command has ended, a read returns once cleanup and durability are final, not for each step on the way.

Results are compact by default: the status, exit code, output and the few fields needed to continue, with cleanup and durability shown only when they are not the expected outcome. `verbose: true` returns the full record. Output from a terminal is shown without escape sequences and with each redrawn line in its final state; `raw: true` returns it as received.

**Description** sent to the model, with title "Read output" (read-only, non-destructive, idempotent):

> Wait for output or a state change from an execution and return a page of its output. A read with no cursor returns its page from the earliest retained output but waits for output that arrives after the call begins; a cursor read returns at once when unread output already follows the cursor and otherwise waits for output past it; from "end" waits for output past the current end. Once new output arrives, the call keeps collecting until the output has been quiet for about a second, the page is full, the wait ends or the execution finishes, so one call usually returns a whole burst. Reading does not consume output: pass the previous response's nextCursor to receive only what is new, or from "end" to read the last part of the output, where failures and summaries usually are. When more output is retained after the page, unreadBytes gives how many bytes are waiting; a read with no cursor that returns a full first page with a large unreadBytes has only shown the beginning, so follow it with nextCursor or read from "end". Once the command has ended, the call returns when cleanup and durability are final.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `executionId` | string, 1–128 chars | **required** | Execution handle returned by exec_command in this server instance. |
| `cursor` | string, 1–4,096 chars | — | Short opaque output cursor from this server for this execution, normally the previous response's nextCursor. Unread output already past it is returned at once; otherwise the call waits for output past it. Omitting cursor begins at the earliest retained output, repeating output already returned, and waits for output that arrives after the call begins; any earlier output loss is reported explicitly. |
| `from` | `"start"` or `"end"` | — | Where to read when no cursor is given. "start", the default, begins at the earliest retained output and waits for output that arrives after the call begins. "end" returns the last maxOutputBytes of retained output, beginning at a line boundary when there is one, which is where errors and summaries usually are; it waits for output past the current end, skippedBytes reports the earlier output left out, and nextCursor points at the end. Cannot be combined with cursor. |
| `waitSeconds` | integer, 0–50 | `10` | Longest time in seconds to wait for output new to this call or a state change. Once output arrives, the call keeps collecting until it has been quiet for about a second, the page is full or this wait ends. Zero returns immediately. A server started with a lower maximum uses that instead. Waiting never extends the execution deadline. |
| `maxOutputBytes` | integer, 4–65,536 | `24576` | Maximum output bytes returned in this response. The default keeps a page of ordinary text small enough for MCP clients to show inline; ask for more only when needed. Retained output remains available through a cursor. |
| `knownStateVersion` | integer, 0–9,007,199,254,740,991 | — | Last observed stateVersion, from a verbose result. The wait ends early when the state changes past this version; a value older than the version at the call's start is treated as the starting version, so it does not end the wait before a new change. |
| `raw` | boolean | `false` | For an execution with a terminal, return the output exactly as received. By default terminal output is cleaned: escape sequences are removed and each line shows only its final state after carriage-return redraws. Cursors and byte counts always refer to the raw output. Executions without a terminal are never altered. |
| `verbose` | boolean | `false` | Return the full execution record: timestamps, resources, retention, all cursors, the state version, event offsets, and cleanup and durability detail. By default the result keeps only what is needed to act on it. |

Do not combine `cursor` and `from`.

### `write_stdin`

Sends text to an execution started with `stdin: true` or `terminal: true`, then waits briefly (`waitSeconds`, 1 by default) and returns the output that follows, so one call covers one exchange with an interactive program. Include any newline the program expects. Control characters can be written as JSON string escapes, such as `\u0003` for Ctrl-C. Set `closeStdin` to signal end of input to a program reading a pipe; a terminal has no pipe to close, so send its own control characters instead (for example `\u0004` for Ctrl-D).

Input written before the environment is ready is queued and delivered in order. Pass a `writeId` to make a retried write safe: the server reports the original delivery instead of sending the text again.

**Description** sent to the model, with title "Send input" (changes state, destructive, not idempotent):

> Send text to an execution started with stdin or terminal, or close its standard input, then wait briefly and return the output that follows, so one call covers one exchange with an interactive program. Use read_process for output that comes later.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `executionId` | string, 1–128 chars | **required** | Execution handle whose standard input is still open. |
| `data` | string, up to 87,384 chars | `""` | Text to send, including any newline the program expects. For terminal control characters such as Ctrl-C, prefer encoding base64: many clients strip or rewrite control characters in strings. At most 65,536 bytes after decoding. |
| `encoding` | `"utf8"` or `"base64"` | `"utf8"` | How data is encoded. Use base64 for terminal control characters and for bytes that are not valid UTF-8: Aw== is Ctrl-C and BA== is Ctrl-D. A control character that does arrive intact in a utf8 string, such as U+0003, is delivered as that byte. |
| `closeStdin` | boolean | `false` | After sending the text, close nonterminal standard input. Closing a terminal this way is unsupported and rejects the whole write before any bytes are sent. |
| `writeId` | string, 1–128 chars | — | Optional caller-chosen identity for this input mutation. Repeating it with identical text and close intent recovers its acknowledgment without another write. |
| `cursor` | string, 1–4,096 chars | — | Short opaque output cursor from this server for this execution, normally the previous response's nextCursor; the page starts there. Omission begins at the output position when this input was accepted, so the page holds the program's response. |
| `waitSeconds` | integer, 0–50 | `1` | Longest time in seconds to wait for the program's response after the input is handed off. Once output arrives, the call keeps collecting until it has been quiet for about a second, the page is full or this wait ends. Zero returns immediately. A server started with a lower maximum uses that instead. Waiting never extends the execution deadline. |
| `maxOutputBytes` | integer, 4–65,536 | `24576` | Maximum output bytes returned in this response. The default keeps a page of ordinary text small enough for MCP clients to show inline; ask for more only when needed. Retained output remains available through a cursor. |
| `raw` | boolean | `false` | For an execution with a terminal, return the output exactly as received. By default terminal output is cleaned: escape sequences are removed and each line shows only its final state after carriage-return redraws. Cursors and byte counts always refer to the raw output. Executions without a terminal are never altered. |
| `verbose` | boolean | `false` | Return the full execution record: timestamps, resources, retention, all cursors, the state version, event offsets, and cleanup and durability detail. By default the result keeps only what is needed to act on it. |

At least one must hold: `data` is non-empty, or `closeStdin` is `true`.

### `terminate_process`

Stops a running execution and its whole environment; a dedicated sandbox is then deleted. The result reports whether the stop and any cleanup were confirmed, and carries a page of output as `read_process` returns it: from `cursor` when one is given, otherwise the end of the output (`from: "start"` reads from the beginning instead).

The stop is a hard one: the command receives no signal it could handle, so it cannot clean up, and writes it had not flushed may be lost (`durability` is `unverified`). A serverless execution reports `exitCode: null`, because Archil sends no exit status for a command it was asked to stop. Terminating an execution that has already finished changes nothing and returns its record.

**Description** sent to the model, with title "Stop execution" (changes state, destructive, idempotent):

> Stop a running execution and report whether the stop is confirmed. The stop is immediate, with no grace signal, so the command cannot clean up. Returns a page of output as read_process does: from cursor when one is given, otherwise the last part of the output. With waitSeconds 0 the result can still show running; stopRequested shows the stop was accepted.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `executionId` | string, 1–128 chars | **required** | Execution handle to terminate. A completed execution is an idempotent no-op. |
| `cursor` | string, 1–4,096 chars | — | Short opaque output cursor from this server for this execution, normally the previous response's nextCursor, so the result holds only output not yet seen. Omission returns the last part of the output; see from. |
| `from` | `"start"` or `"end"` | — | Where to read when no cursor is given. "end", the default for a stop, returns the last maxOutputBytes of retained output, beginning at a line boundary when there is one; skippedBytes reports the earlier output left out. "start" begins at the earliest retained output, repeating output already returned. Cannot be combined with cursor. |
| `waitSeconds` | integer, 0–50 | `10` | Longest time in seconds to wait for the stop and any cleanup to be confirmed. Zero returns immediately after requesting the stop. A server started with a lower maximum uses that instead. |
| `maxOutputBytes` | integer, 4–65,536 | `24576` | Maximum output bytes returned in this response. The default keeps a page of ordinary text small enough for MCP clients to show inline; ask for more only when needed. Retained output remains available through a cursor. |
| `raw` | boolean | `false` | For an execution with a terminal, return the output exactly as received. By default terminal output is cleaned: escape sequences are removed and each line shows only its final state after carriage-return redraws. Cursors and byte counts always refer to the raw output. Executions without a terminal are never altered. |
| `verbose` | boolean | `false` | Return the full execution record: timestamps, resources, retention, all cursors, the state version, event offsets, and cleanup and durability detail. By default the result keeps only what is needed to act on it. |

Do not combine `cursor` and `from`.

### `list_processes`

Lists this server's executions. Each entry is compact by default: the execution handle, its label and the first line of its command, then its status, exit code, elapsed time and output size, with stop, start-failure, cleanup and durability details only when they are not the expected outcome. `verbose: true` returns full records instead. With `includeServerInfo` it also reports the server's configuration: the shared workspace root, default resources and image, input and terminal support, and the server's limits. It never starts compute, so it is a safe first call.

Pass an `operationId` to find out what happened to a start whose reply was lost.

**Description** sent to the model, with title "List executions" (read-only, non-destructive, idempotent):

> List active executions and inspect retained execution results. Each entry gives the execution's status, exit code, elapsed time and output size, with stop, start-failure, cleanup and durability details only when they are not the expected outcome; set verbose for full records. Set includeServerInfo to also get the server's defaults, image capabilities and limits.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `includeCompleted` | boolean | `false` | Include recently completed executions in addition to active or unresolved executions. Executions are listed oldest first. |
| `includeServerInfo` | boolean | `false` | Also return the workspace root, the defaults applied to new commands (directory, tools directory, size, time budget, image, and the account commands run as), input and terminal support, and the server's limits. |
| `operationId` | string, 1–128 chars | — | Look up one retry identity, including its retained completed result regardless of includeCompleted. A missing result does not prove that the command never ran. |
| `limit` | integer, 1–100 | `100` | Maximum execution records to return. |
| `continuationToken` | string, 1–4,096 chars | — | Opaque continuation token from the preceding matching request. Repeat all other query arguments unchanged; tokens expire with this server instance. |
| `verbose` | boolean | `false` | Return each execution's full record: operationId, timestamps, directory, resources, deadline, retention, state version, and cleanup and durability detail. By default each entry keeps only what is needed to choose an execution and act on it. |

Do not combine `operationId` and `continuationToken`.

### `read_file`

Reads a text file from the shared disk through Archil's object API, without starting any compute, one page of lines at a time. A page holds up to `limit` lines (2,000 by default) and ends early rather than exceed about 36,000 characters, so a default read stays small enough for any client to keep in the conversation. `truncated` is true and `nextOffset` gives the offset to continue from when more lines follow; `totalLines` gives the file's length when the read reached its end. Text pages work on files of any size, as long as the requested lines start within the file's first 64 MiB. Only the returned lines must be valid UTF-8. The returned `etag` is the object API's ETag: Archil does not refresh it after an in-place write through the mount, so `edit_file` checks `expectedEtag` against the content it reads as well as the ETag.

A symbolic link, or a path that passes through one in a parent directory, is not followed: the read fails with `UNSUPPORTED_FILE_TYPE` naming the link, because the object API does not expose a link's target. Read the link's target path, or use a shell command such as `cat` on the path through the link.

For binary data, `encoding: "base64"` returns the whole file instead, up to 1 MiB.

**Description** sent to the model, with title "Read file" (read-only, non-destructive, idempotent):

> Read a text file from the shared workspace at /mnt/archil, a page of lines at a time: up to limit lines (default 2,000) and about 36,000 characters per call. When truncated is true, call again with offset set to nextOffset. totalLines is the file's line count; it is null only when the file is over 1 MiB and the read stopped before its end. lineNumbers prefixes each line with its number and a tab, which are not part of the file. With encoding base64 the whole file, at most 1 MiB, is returned instead, for binary data. Pass the returned etag to edit_file as expectedEtag; Archil does not refresh an ETag after an in-place write through the mount, so edit_file verifies expectedEtag against the content's MD5 and refuses a file whose content no longer matches it. A symbolic link, or a path that passes through one in a parent directory, is not followed: the read fails instead, and the error names the link; read the link's target path or use a shell command.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | File path, relative to /mnt/archil or absolute within it. Relative paths resolve from /mnt/archil, never from a command's cwd; paths outside /mnt/archil are unsupported. |
| `encoding` | `"utf8"` or `"base64"` | `"utf8"` | Represent the complete file as strict UTF-8 text or standard padded base64. |
| `offset` | integer, 1–100,000,000 | — | First line to return, counting from 1. Default 1. Text reads only. |
| `limit` | integer, 1–100,000 | — | Most lines to return. Default 2,000. A page also ends before it would exceed about 36,000 characters. Text reads only. |
| `lineNumbers` | boolean | — | Prefix each line with its number and a tab, as cat -n does. Default false. Text reads only. |

### `write_file`

Creates or replaces a file on the shared disk without starting any compute. Missing parent directories are created. The file and any directories created for it are owned by root, or by the user and group set with `--file-uid` and `--file-gid`. The write is all-or-nothing. If it fails ambiguously (a 5xx, transport failure or exhausted budget), the server reads the file back: it reports success when the new content landed, resends once when the file proves the write did not apply, and says `OUTCOME_UNKNOWN` only when the file matches neither the new content nor a state that makes a resend safe. A write proven not applied that could not be resent returns `WRITE_NOT_APPLIED`.

The object API does not wait for commands that have the file open. A running command that keeps writing to the file through an already open descriptor never reaches the new file: its later writes are silently lost or fail with an I/O error.

**Description** sent to the model, with title "Write file" (changes state, destructive, idempotent):

> Create or replace a file in the shared workspace. Missing parent directories are created. The file and any directories created for it are owned by the user and group the server is configured with, root by default; replacing a file resets its owner to that user. Writing to a path that is a symbolic link replaces the link with a regular file. If a running command has the file open for writing, its later writes through that open file never reach the new file: they are lost or fail with an I/O error. When the object service fails ambiguously (a 5xx, transport failure or exhausted budget), the server reads the file back: it reports success if the new content landed, resends once if the file proves the write did not apply, and otherwise returns OUTCOME_UNKNOWN or, when proven not applied, WRITE_NOT_APPLIED.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | Destination file path, relative to /mnt/archil or absolute within it. Relative paths resolve from /mnt/archil, never from a command's cwd; paths outside /mnt/archil are unsupported. |
| `content` | string, up to 1,398,104 chars | **required** | Complete replacement contents in the selected encoding. At most 1,048,576 decoded bytes; empty content creates an empty file. |
| `encoding` | `"utf8"` or `"base64"` | `"utf8"` | Represent the complete file as strict UTF-8 text or standard padded base64. |
| `mode` | integer, 0–511 | `420` | Unix permission bits as a decimal integer, such as 420 for 0644 or 493 for 0755. The replacement receives these permissions; existing permissions are not preserved. |

### `edit_file`

Changes part of a UTF-8 text file without sending the whole file back: each edit names the exact text to replace (`oldText`) and its replacement. The server reads the file, applies the edits in order in memory, and writes the result in one request, so either every edit lands or none does. If that write fails ambiguously, the server reads the file back and resends once only when the file still matches the content that was read; a resend that cannot be made or also fails after verification returns `WRITE_NOT_APPLIED`, and a file that no longer matches either the old or new content returns `OUTCOME_UNKNOWN`. `oldText` must match exactly, including whitespace and line endings, and must be unique unless `replaceAll` is set. When it is not found, the error quotes the nearest lines with their numbers; when it is ambiguous, the error lists the lines where it occurs. The result reports the new ETag and the changed line ranges.

Pass the ETag from `read_file` as `expectedEtag` to refuse the edit when the file changed since it was read (`FILE_CHANGED`). Archil does not refresh an object's ETag after an in-place write through the mount, so the check requires both the current ETag to match `expectedEtag` and the MD5 of the content being edited to equal it; a stale ETag is refused with `FILE_CHANGED`, and an ETag that is not an MD5 content hash (as on a file created through the mount) cannot be verified and is refused, so omit `expectedEtag` to edit such a file. Archil's object API cannot make a write conditional on an ETag, so a write landing in the moment between that read and the edit's write is overwritten. The object API also cannot report a file's permissions or owner: the edited file gets the configured file owner (root unless `--file-uid` and `--file-gid` are set) and is written with `mode`. Without `mode`, a file whose text begins with `#!` is written as 0755 and any other as 0644, so pass `mode: 493` to keep an executable that is not a script executable.

A path that passes through a symbolic link in a parent directory is not followed: the edit fails with `UNSUPPORTED_FILE_TYPE` naming the link. Edit the link's target path, or use a shell command.

**Description** sent to the model, with title "Edit file" (changes state, destructive, not idempotent):

> Replace exact text in a UTF-8 file of at most 1 MiB in the shared workspace, without rewriting the rest by hand. Each oldText must match the file exactly, byte for byte: the same whitespace, indentation and line endings (a file with CRLF line endings needs \r\n), without the line-number prefixes read_file adds. It must occur exactly once, unless replaceAll is set. Edits apply in order, each to the text the previous ones produced, and either all apply or nothing is written; a miss reports the nearest lines. Pass the etag from read_file as expectedEtag to refuse the edit if the file has changed since: the current ETag must match and the content's MD5 must equal it, so an ETag left stale by an in-place write through the mount is refused, and an ETag that is not an MD5 content hash (as on a file created through the mount) cannot be verified and is refused; omit expectedEtag to edit such a file. The check and the write are separate requests, so a write that lands between them is overwritten. A path that passes through a symbolic link in a parent directory is not followed and returns UNSUPPORTED_FILE_TYPE naming the link; use the link's target path or a shell command. When the write fails ambiguously, the server reads the file back and resends once only if the file still matches the content that was read; otherwise it returns OUTCOME_UNKNOWN or WRITE_NOT_APPLIED. The file is written whole, owned by the user and group the server is configured with (root by default), and the object API cannot report its current owner or permissions: without mode, a file that begins with #! is written as 0755 and any other as 0644.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | File to edit, relative to /mnt/archil or absolute within it. Relative paths resolve from /mnt/archil, never from a command's cwd; paths outside /mnt/archil are unsupported. |
| `edits` | array | **required** | Replacements, applied in order, each to the text the previous ones produced. Either all apply or nothing is written. |
| `expectedEtag` | string, 1–256 chars | — | ETag from read_file or stat_file. The edit is refused with FILE_CHANGED when the file's current ETag differs or its content's MD5 no longer matches it; a non-MD5 ETag is refused because the content cannot be verified. |
| `mode` | integer, 0–511 | — | Unix permission bits for the edited file as a decimal integer, such as 420 for 0644 or 493 for 0755. The file's current permissions cannot be read through the object API, so omission writes 493 (0755) when the edited text begins with #!, as a script does, and 420 (0644) otherwise. Pass 493 to keep any other executable file executable. |

### `list_files`

Lists a directory on the shared disk without starting any compute. An immediate listing includes subdirectories; a recursive listing returns files only. A symbolic link or special file is listed as an empty file; `stat_file` and `read_file` report it as `UNSUPPORTED_FILE_TYPE`. Results are paged: pass `continuationToken` with otherwise identical arguments to continue.

A recursive listing leaves out `.git` and `node_modules` directories at any depth unless `exclude` names other directories, or is empty to include everything. Excluded directories are skipped without being read, and the page's `excluded` field counts and names the ones it met, so their files are not mistaken for missing.

**Description** sent to the model, with title "List files" (read-only, non-destructive, idempotent):

> List the files and directories directly inside a workspace directory, or every file beneath it with recursive. A recursive listing leaves out .git and node_modules directories unless exclude says otherwise, and its excluded field lists the directories it left out. A symbolic link or special file is listed as an empty file.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | `"."` | Directory to list, relative to /mnt/archil or absolute within it. Relative paths resolve from /mnt/archil, never from a command's cwd; paths outside /mnt/archil are unsupported. |
| `recursive` | boolean | `false` | List every file beneath the directory. A recursive listing holds files only; their paths imply the directories. False returns the immediate children, directories included. |
| `limit` | integer, 1–1,000 | `200` | Maximum returned entries. |
| `exclude` | array | `[".git","node_modules"]` | Directory names whose subtrees are left out, at any depth below the searched directory. A name may use *, ? and character classes, such as *.egg-info. An empty list leaves nothing out. Excluded subtrees are skipped without being read; the result's excluded field lists those met. Applies only to a recursive listing. |
| `continuationToken` | string, 1–4,096 chars | — | Opaque continuation token from the preceding matching request. Repeat all other query arguments unchanged; tokens expire with this server instance. |

### `stat_file`

Reports whether a path is a file or a directory, with its size, ETag and modification time when available, without starting any compute.

A symbolic link, or a path that passes through one in a parent directory, is not followed: it returns `UNSUPPORTED_FILE_TYPE` naming the link. Inspect it with `exec_command` (for example `readlink`), or stat the link's target path.

**Description** sent to the model, with title "Inspect file" (read-only, non-destructive, idempotent):

> Inspect metadata for a file or directory in the shared workspace. Symbolic links are not supported by the file tools, whether the path is the link itself or passes through one in a parent directory; the error names the link. Inspect it with exec_command.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `path` | string, 1–4,096 chars | **required** | File or directory path, relative to /mnt/archil or absolute within it. Relative paths resolve from /mnt/archil, never from a command's cwd; paths outside /mnt/archil are unsupported. |

### `glob`

Finds files on the shared disk that match a glob pattern, without starting any compute. Supported syntax: `*`, `**` (as a whole path segment), `?`, character classes such as `[a-z]` and `[!0-9]`, and brace alternatives such as `{ts,tsx}`. A search scans at most 10,000 entries per call; when it stops early it says so and returns a continuation token, even if nothing has matched yet. `scannedEntries` counts the entries examined by that call alone. Matching takes time proportional to the pattern and path lengths, whatever the pattern.

`.git` and `node_modules` directories are left out unless `exclude` says otherwise, except where the pattern names them in its literal leading part (`node_modules/react/**` searches that package). The `excluded` field names the directories that were skipped.

**Description** sent to the model, with title "Find files" (read-only, non-destructive, idempotent):

> Find files matching a glob pattern in the shared workspace. .git and node_modules directories are not searched unless exclude says otherwise or the pattern names them in its literal leading part; the excluded field lists the directories that were skipped. Directories are never returned; a symbolic link is matched as if it were an empty file.

| Parameter | Type | Required / default | Description |
|---|---|---|---|
| `pattern` | string, 1–4,096 chars | **required** | Glob pattern relative to directory, or an absolute pattern within /mnt/archil. Supports *, ** (whole path segments), ?, character classes and brace alternatives. Dotfiles match like any other name. |
| `directory` | string, 1–4,096 chars | `"."` | Directory to search, relative to /mnt/archil or absolute within it; relative paths resolve from /mnt/archil, never from a command's cwd. Leave it out when the pattern is absolute. |
| `limit` | integer, 1–1,000 | `200` | Maximum matching file paths to return. |
| `exclude` | array | `[".git","node_modules"]` | Directory names whose subtrees are left out, at any depth below the searched directory. A name may use *, ? and character classes, such as *.egg-info. An empty list leaves nothing out. Excluded subtrees are skipped without being read; the result's excluded field lists those met. Directories named in the pattern's literal leading part, such as node_modules in node_modules/**/*.js, are searched anyway. |
| `continuationToken` | string, 1–4,096 chars | — | Opaque continuation token from the preceding matching request. Repeat all other query arguments unchanged; tokens expire with this server instance. |

<!-- END GENERATED: tools -->

## Limitations

- **The default image has no uv or Cargo.** It is `node:24-bookworm` with Bash, Node.js, npm, Python 3 and a C toolchain. Select another image with `--base-image` or `--image-id` if you need them.
- **Stopping a command is abrupt.** `terminate_process` and the shell's Ctrl-C stop the command and its environment without a signal the command could handle. To interrupt a program gracefully, start it with `terminal: true` and send Ctrl-C with `write_stdin`.
- **Sizes are not checked in advance.** A size your Archil plan does not allow is refused by Archil when the command starts.
- **stdout and stderr can arrive grouped.** Archil buffers each stream, so lines a command writes to both in quick succession may not keep their interleaving. Nothing is lost; use `2>&1` inside the command when the order matters. This applies to the tools and the shell alike.
- **One server per state directory.** Two servers for the same disk need different `--state-dir` values.
- **File writes do not wait for open files.** `write_file` and `edit_file` replace a file even while a running command has it open for writing; that command's later writes through its open file are lost or fail with an I/O error. Stop the command first, or let it write the file itself.
- **`edit_file` cannot keep permissions or make its check atomic.** Archil's object API reports neither a file's mode nor its owner, so an edited file gets the configured owner (root unless `--file-uid` and `--file-gid` are set; see [file owner](docs/configuration.md#file-owner)) and the `mode` you pass. Without one, a file that begins with `#!` is written as 0755 and any other as 0644. It also cannot make a write conditional on an ETag, and Archil does not refresh an object's ETag after an in-place write through the mount. `expectedEtag` is checked against the content being edited: the current ETag and the content's MD5 must both match, so a stale ETag is refused, and a non-MD5 ETag is refused because it cannot be verified; omit `expectedEtag` to edit a file created through the mount. A write landing in the moment before the edit's own write is still overwritten.
- **Symlinks on the disk can report the wrong size.** In commands after the one that created it, `lstat` on the mounted disk can return 4096 as a symbolic link's size instead of the length of its target. Git compares that size with the one in its index, so `git status` can list an unchanged symlink, for example one in a freshly cloned repository, as modified (` M`) while `git diff` is empty, and `git update-index --refresh` cannot clear it. `readlink` and following the link are unaffected. This comes from Archil's filesystem, not from this server, and no Git setting avoids it; `git add <link>` records the size the disk now reports, which stays clean until the link is recreated.
- **Not yet verified live:** the ChatGPT tunnel route.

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

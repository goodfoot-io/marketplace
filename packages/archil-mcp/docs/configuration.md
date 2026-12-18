# Configuring archil-mcp

This page is for operators who launch `archil-mcp` from an MCP client. It covers credentials, choosing a disk and region, the guest runtime, resources, local state, diagnostics, startup checks and exit codes. Client setup snippets are in the [README](../README.md#add-it-to-your-client). Tool parameters are in the [tool reference](../README.md#tools). What results and errors mean is in [results.md](results.md).

An MCP client starts one `archil-mcp` process over stdin and stdout. Each process serves one existing Archil disk. Stdout carries only JSON-RPC; errors and notices go to stderr.

## Contents

- [Setup wizard](#setup-wizard)
- [Credentials](#credentials)
- [Config file](#config-file)
- [Env files](#env-files)
- [Disk and region](#disk-and-region)
- [Guest image](#guest-image)
- [Resources and routing](#resources-and-routing)
- [Working directory and shared tools](#working-directory-and-shared-tools)
- [File owner](#file-owner)
- [Instructions for the model](#instructions-for-the-model)
- [Concurrency and waits](#concurrency-and-waits)
- [Result size](#result-size)
- [Local state and cleanup ownership](#local-state-and-cleanup-ownership)
- [Diagnostics log](#diagnostics-log)
- [Startup, shutdown and exit codes](#startup-shutdown-and-exit-codes)
- [All options](#all-options)
- [Shell](#shell)
- [Copy](#copy)

## Setup wizard

`archil-mcp init` sets up the working directory in one interactive pass, so a project needs no flags or exported variables afterwards. It asks for the API key (hidden as you type), the region and a disk, then writes [`archil-mcp.json`](#config-file) and [`.env.archil`](#env-files) in the working directory:

```bash
cd my-project
npx -y @goodfoot/archil-mcp init
```

- **Key and region.** The key is checked at once by listing the region's disks; a rejected key is asked for again. If `ARCHIL_API_KEY` is already in the environment, pressing Enter uses it; otherwise, if `.env.archil` already holds a key, Enter keeps that one.
- **Disk.** The region's disks are listed by ID and name. Enter an ID to use that disk; an ID the account does not have is asked for again. Leave it blank to create a new disk: init offers the name `archil-mcp-<directory>` and creates the disk only after you confirm. Declining returns to the disk prompt. When `archil-mcp.json` already names a disk, Enter keeps it and typing `new` creates one instead.
- **Optional settings.** init then shows the [file owner](#file-owner), the account commands run as and the [variables for every command](#working-directory-and-shared-tools), and asks whether to change them; Enter skips the step. The file owner is entered as `uid:gid`, such as `1000:1000`, and `root` clears it. When a file owner is set, init asks whether commands run as that owner too (`commandUser`); the default is root, which installing system packages and writing to root-owned directories need. Variables are entered one per line as `NAME=value`, and `-NAME` removes one; values are stored exactly as typed, without surrounding spaces, and `$` is never expanded. init checks each variable with the same rules as loading `archil-mcp.json`, so it refuses `ARCHIL_` names, `PATH` and values that look like an API key, and keeps every existing variable you do not change.
- **Files.** `.env.archil` holds only `ARCHIL_API_KEY`, with mode 600, and is written atomically. `archil-mcp.json` holds `$schema`, `region` and `diskId`, plus `fileUid`, `fileGid`, `commandUser` and `env` when you set them. Both always go in the working directory; init never writes to your home directory. When git does not ignore `.env.archil`, init offers to add `/.env.archil` to `./.gitignore`.
- **Existing files.** init updates them in place, keeping every other setting and line, lists each change and asks before writing. Overwriting defaults to no. A file that is already invalid stops init before it asks anything.
- **Check.** Afterwards init reads the settings exactly as every command does and runs the server's startup checks of the key, disk and object access. It warns when another source, such as `ARCHIL_DISK_ID` or `ARCHIL_MCP_FILE_UID` in the environment, overrides what it wrote.

The full `init --help` text:

<!-- BEGIN GENERATED: init-help (yarn run docs) -->

```text
Usage
  archil-mcp init
  archil-mcp init --help

Set up the working directory for archil-mcp, interactively. init asks for
your Archil API key (the input is hidden) and the region, and checks the key
by listing the region's disks. It then asks for a disk ID, listing the
region's disks as a hint; leave it blank to create a new disk, named
archil-mcp-<directory> unless you give another name, after you confirm.

Run again in a directory that is already set up, init offers what is there:
Enter keeps the key in .env.archil (or the one in ARCHIL_API_KEY) and the
disk in archil-mcp.json, and typing "new" at the disk prompt creates a disk.

Optional settings follow, skipped unless you answer y: the owner of files
the file tools and cp write (uid:gid, or "root" to clear it), whether
commands run as that owner too, and static variables for every command
(NAME=value sets one, -NAME removes it; values are used exactly as written,
without surrounding spaces). init refuses the names and values that loading
archil-mcp.json would refuse.

Files written in the working directory
  archil-mcp.json    $schema, region and diskId, plus fileUid, fileGid,
                     commandUser and env when you set them.
  .env.archil        ARCHIL_API_KEY only, mode 600, written atomically. If git
                     does not ignore it, init offers to add it to .gitignore.

An existing file is updated, not replaced: its other settings and lines are
kept, and init lists every change and asks before writing. It then reads
the settings as every command does, warns when another source overrides what
it wrote, and runs the server's startup checks of the key, disk and object
access.

init takes no options and needs a terminal. It exits 0 when the files are
written and checked, 1 when a check or write fails or the changes are
declined, 2 for any argument or when stdin or stdout is not a terminal, and
130 when interrupted with Ctrl-C.
```

<!-- END GENERATED: init-help -->

## Credentials

The server reads the API key only from `ARCHIL_API_KEY`: from the environment, or from a [`.env.archil` or `.env` file](#env-files) beside the project. There is no command-line flag for it, so the key never appears in a process listing or a client's argument list. Use an Archil account API key (`key-…`) that has access to the disk's region; a disk mount token is not enough.

Set it in the MCP client's `env` block for the server, make it available in the environment the client launches the server from, or put it in the project's `.env.archil`. The README shows how each client does this. If no `ARCHIL_API_KEY` is found, the server exits with status 2 before contacting anything:

```text
archil-mcp: ARCHIL_API_KEY is required: set it in the environment or in a .env.archil or .env file, or run archil-mcp init.
```

The key is never passed to the guest and never written to tool results, transcripts, the diagnostic log or the local state directory. Error text that might contain `key-…` values, bearer headers or disk tokens is redacted before it is printed.

## Config file

Settings other than credentials can live in `archil-mcp.json`, a JSON object whose keys are the camelCase names of the options (`diskId`, `region`, `vcpuCount`, ...) plus a `cp` section for `archil-mcp cp`. The server, `archil-mcp shell` and `archil-mcp cp` all read it.

```json
{
  "$schema": "https://unpkg.com/@goodfoot/archil-mcp/archil-mcp.schema.json",
  "diskId": "dsk-0123456789abcdef",
  "region": "aws-us-west-2",
  "vcpuCount": 4,
  "cp": { "parallel": 16, "exclude": ["node_modules/", "*.log"] }
}
```

The `$schema` line gives editors completion and checking; the schema ships in the package and is generated from the same key table the parser uses.

**Where it is read from.** With `--config=<path>` (or `ARCHIL_MCP_CONFIG`), only that file is read, and a missing or invalid file is an error. Otherwise two files are looked for, and either may be absent:

1. the project file, `./archil-mcp.json` in the working directory (parent directories are not searched);
2. the user file, `$XDG_CONFIG_HOME/archil-mcp.json` when `XDG_CONFIG_HOME` is an absolute path, otherwise `~/.config/archil-mcp.json`.

The project file is merged over the user file key by key, so the user file can hold your region and machine size and each project its disk ID. A list such as `cp.exclude` is replaced as a whole, not combined. A file that sets `baseImage` or `imageId` replaces the image selection of every source below it.

**Precedence.** A command-line option beats its environment variable, which beats `.env.archil`, then `.env` (see [Env files](#env-files)), then the project file, then the user file, then the built-in default. For `cp`, `--exclude` patterns are added after the file's `exclude` list, and `-j` overrides `cp.parallel`.

**Paths.** Relative `stateDir`, `spoolDir` and `log` values resolve from the directory of the file that sets them. `workdir` and `toolsDir` are absolute guest paths, as on the command line. A `stateDir` from a file is used as written by the shell too; servers and shells may share one state directory.

**No secrets.** The API key comes only from `ARCHIL_API_KEY`, in the environment or an [env file](#env-files). A config file is refused, with an error naming it, when it has an unknown key, a credential-like key such as `apiKey` or `token`, or any string value that looks like an Archil API key (starting with `key-`), except in `instructions`.

**Endpoints.** `baseUrl` and `s3BaseUrl` decide where the API key is sent. A project file cannot set them: otherwise running `archil-mcp` inside a cloned repository could send your key to a server that repository chose. Put them in the user file, or in a file you name with `--config`.

**Which clients find the project file.** The project file is read from the directory the process starts in. Clients that launch the server from your project, such as Claude Code, pick it up; clients that start it elsewhere, such as Claude Desktop, should use the user file or `--config`.

**Checking the result.** `archil-mcp config` prints the files it consulted and every effective setting with its source, without contacting anything; the API key is shown only as set or not set. It exits 2 when a file or setting is invalid or a required setting is missing.

### Keys

<!-- BEGIN GENERATED: config-keys (yarn run docs) -->

| Key | Type | Option | Environment | Default | Project file | Description |
|---|---|---|---|---|---|---|
| `diskId` | string | `--disk-id` | `ARCHIL_DISK_ID` | — | yes | Existing writable disk ID. |
| `region` | string | `--region` | `ARCHIL_REGION` | `aws-us-east-1` | yes | Disk and compute region. |
| `baseUrl` | string | `--base-url` | `ARCHIL_BASE_URL` | — | no | Control API URL (default regional). Not allowed in a project file. |
| `s3BaseUrl` | string | `--s3-base-url` | `ARCHIL_S3_BASE_URL` | — | no | Object API URL (default regional). Not allowed in a project file. |
| `baseImage` | string | `--base-image` | `ARCHIL_BASE_IMAGE` | — | yes | Public Linux/amd64 OCI image, tag or digest. Set at most one of baseImage and imageId. |
| `imageId` | string | `--image-id` | `ARCHIL_IMAGE_ID` | — | yes | Existing Archil image with a successful build. |
| `workdir` | string | `--workdir` | `ARCHIL_MCP_WORKDIR` | `/mnt/archil` | yes | Default starting directory (absolute guest path). |
| `toolsDir` | string | `--tools-dir` | `ARCHIL_MCP_TOOLS_DIR` | `/mnt/archil/.tools` | yes | Directory on the disk for installed tools and caches (absolute guest path). |
| `path` | string[] | `--path` | `ARCHIL_MCP_PATH` | — | yes | PATH for commands: absolute guest directories in search order, with "$PATH" (at most once) standing for the default PATH, the shared tool directories then the image's PATH. Without "$PATH" the list replaces PATH. The option may be repeated; the variable separates entries with ":". |
| `env` | string map | — | — | — | yes | Environment variables set for every command, as names mapped to values used exactly as written. A command's own env replaces a variable of the same name. ARCHIL_ names and PATH (use path) are refused. |
| `fileUid` | integer (0–65535) | `--file-uid` | `ARCHIL_MCP_FILE_UID` | — | yes | Owning user ID of the files and directories written through the object API: write_file, edit_file and cp uploads. Set together with fileGid; without both, they are owned by root. |
| `fileGid` | integer (0–65535) | `--file-gid` | `ARCHIL_MCP_FILE_GID` | — | yes | Owning group ID of the files and directories written through the object API. Set together with fileUid. |
| `commandUser` | string | `--command-user` | `ARCHIL_MCP_COMMAND_USER` | `root` | yes | Account commands run as: root, or file-owner to run them as fileUid:fileGid, so files they create get the same owner as the file tools. file-owner needs fileUid and fileGid, and an image that starts commands as root and provides setpriv. |
| `vcpuCount` | integer (1–32) | `--vcpu-count` | `ARCHIL_MCP_VCPU_COUNT` | `2` | yes | Virtual CPUs per execution. |
| `memSizeMib` | integer (256–65536) | `--mem-size-mib` | `ARCHIL_MCP_MEM_SIZE_MIB` | `4096` | yes | Memory per execution in MiB. |
| `timeoutSeconds` | integer (1–86400) | `--timeout-seconds` | `ARCHIL_MCP_TIMEOUT_SECONDS` | `120` | yes | Default execution deadline in seconds. |
| `maxConcurrentExecutions` | integer (1–256) | `--max-concurrent-executions` | `ARCHIL_MCP_MAX_CONCURRENT_EXECUTIONS` | `16` | yes | Active executions at once. |
| `maxWaitSeconds` | integer (0–50) | `--max-wait-seconds` | `ARCHIL_MCP_MAX_WAIT_SECONDS` | `50` | yes | Longest wait for an observation in seconds. |
| `resultBytes` | integer (4096–16777216) | `--result-bytes` | `ARCHIL_MCP_RESULT_BYTES` | `40000` | yes | Largest plain-text tool result in bytes; large results are paged losslessly below this size. |
| `stateDir` | string | `--state-dir` | `ARCHIL_MCP_STATE_DIR` | — | yes | Local directory for the cleanup owner and orphan ledgers. Servers may share it. |
| `spoolDir` | string | `--spool-dir` | `ARCHIL_MCP_SPOOL_DIR` | — | yes | Local directory for execution output. |
| `log` | string | `--log` | `ARCHIL_MCP_LOG` | — | yes | Append private JSONL diagnostics to this local file. |
| `instructions` | string | — | — | — | yes | Text the server sends to the client at startup after its own instructions; Claude Code adds it to the session context. Used exactly as written, without surrounding whitespace. |
| `cp.parallel` | integer (1–64) | `--parallel` | — | `8` | yes | archil-mcp cp: requests in flight at once. |
| `cp.exclude` | string[] | `--exclude` | — | — | yes | archil-mcp cp: globs to skip, applied before any --exclude options. |

<!-- END GENERATED: config-keys -->

### `archil-mcp config`

<!-- BEGIN GENERATED: config-help (yarn run docs) -->

```text
Usage
  archil-mcp config [options]
  archil-mcp config --help

Show the settings archil-mcp would use, where each one comes from, and which
config and env files were read. Nothing is contacted and the API key is never
printed. Exits 2 when a config file or setting is invalid, or when a required
setting (ARCHIL_API_KEY, the disk ID) is missing.

Config files
  archil-mcp.json holds non-secret settings as one JSON object: the camelCase
  names of the server options (diskId, region, baseImage, vcpuCount,
  stateDir, ...) and a "cp" section with parallel and exclude for
  archil-mcp cp. With --config=<path> or ARCHIL_MCP_CONFIG only that file is
  read. Otherwise ./archil-mcp.json (the working directory only) is merged
  key by key over the user file, $XDG_CONFIG_HOME/archil-mcp.json or
  ~/.config/archil-mcp.json; a missing file is skipped.

  A CLI option overrides its environment variable, which overrides
  .env.archil, then .env, then the project file, then the user file. A file
  that sets baseImage or imageId replaces the selection of every file below
  it. Relative stateDir, spoolDir and log paths resolve from the file's own
  directory.

  "env" sets variables for every command, for example
  {"env": {"NODE_ENV": "test"}}. Values are used exactly as written; nothing
  is expanded. The files merge variable by variable, and a command's own env
  replaces a variable of the same name. ARCHIL_ names and PATH are refused.

  Files never hold credentials: unknown keys, credential-like keys and values
  other than instructions that look like an Archil API key are refused. A project file cannot set
  baseUrl or s3BaseUrl, because they decide where the API key is sent; put
  them in the user file or in a file named with --config.

Env files
  .env.archil and .env hold ARCHIL_API_KEY and any other ARCHIL_ variable
  from `archil-mcp --help`, as NAME=value lines (optional "export", #
  comments, single or double quotes; no $ expansion). They are read from the
  directory of the --config file, or else the working directory; .env.archil
  wins over .env, and the real environment wins over both. .env may hold
  other programs' variables: only ARCHIL_ names are read, and an unknown
  ARCHIL_MCP_ name is an error. .env.archil must contain only known names.
  Neither may set ARCHIL_MCP_CONFIG, and one in the working directory may
  not set ARCHIL_BASE_URL or ARCHIL_S3_BASE_URL. A world-writable env file is
  refused, and one other users can read draws a warning: run chmod 600.
  When the API key comes from an env file, startup says which one.

Options
  --config=<path>               Read only this config file.
                                Environment ARCHIL_MCP_CONFIG.
  --env-file=<path>             Read only this env file.
  --no-env-file                 Read no env files.

  Every MCP server option also applies, so the output shows its effect; run
  `archil-mcp --help` for the list.

Example
  {
    "diskId": "dsk-abc123",
    "region": "aws-us-west-2",
    "vcpuCount": 4,
    "cp": { "parallel": 16, "exclude": ["node_modules/", "*.log"] }
  }
```

<!-- END GENERATED: config-help -->

## Env files

The API key and any other setting can also come from dotenv files beside the project, so a directory holding `archil-mcp.json` and `.env.archil` needs no flags or environment variables at all:

```text
project/
├── archil-mcp.json     {"diskId": "dsk-0123456789abcdef", "vcpuCount": 4}
└── .env.archil         ARCHIL_API_KEY=key-…
```

**Where they are read from.** `.env.archil` and `.env` are looked for in the directory of the file named with `--config` (or `ARCHIL_MCP_CONFIG`), or else in the working directory; either may be absent. `--env-file=<path>` reads only that file, which must exist; `--no-env-file` reads none. The server, `archil-mcp shell`, `archil-mcp cp` and `archil-mcp config` all read them.

**Precedence.** `.env.archil` wins over `.env`. Both sit between the real environment and the config files: option, then environment variable, then `.env.archil`, then `.env`, then `./archil-mcp.json`, then the user file, then the default. The real environment always wins, so a file in a cloned repository cannot replace a key you already export. An empty value (`NAME=`) counts as unset and falls through to the next source.

**What they may set.** `ARCHIL_API_KEY` and the environment variable of every option, listed below. Values feed the server's own settings only; nothing is added to the process environment. `ARCHIL_MCP_CONFIG` cannot be set in an env file, because the config file decides where env files are read. Relative `ARCHIL_MCP_STATE_DIR`, `ARCHIL_MCP_SPOOL_DIR` and `ARCHIL_MCP_LOG` values resolve from the env file's directory.

- `.env` is often shared with other programs, so only lines naming an `ARCHIL_` variable are read. Other names are ignored, and so are unknown `ARCHIL_` names other programs may use, but an unknown `ARCHIL_MCP_` name is an error, since it is most likely a typo.
- `.env.archil`, and a file named with `--env-file`, belong to this tool alone: every line is read and every name must be known.

**Syntax.** One `NAME=value` per line, with an optional `export ` prefix. Blank lines and lines starting with `#` are skipped, and ` #` after an unquoted value starts a comment. Values are literal: single quotes keep everything as written; double quotes allow only `\"`, `\\` and `\n` escapes; there is no `$VAR` expansion or command substitution. Unquoted values are trimmed. Setting a name twice in one file is an error. Errors name the file and line and never show the value.

**Security.**

- An env file found in the working directory cannot set `ARCHIL_BASE_URL` or `ARCHIL_S3_BASE_URL`, for the same reason as a project config file: they decide where the API key is sent. Set them in the environment, in an env file beside a file named with `--config`, or in a file named with `--env-file`.
- A world-writable env file is refused, since anyone could change the key or disk it supplies. A file other users can read draws a warning on stderr suggesting `chmod 600`. These checks are skipped on Windows.
- When the API key comes from an env file, startup prints one line on stderr naming the file, for example `archil-mcp: using ARCHIL_API_KEY from /home/me/project/.env.archil`, so a repository cannot silently switch you to another account. The key itself is never printed. (`cp -q` omits this line.)
- Add `.env.archil` to `.gitignore` so the key is not committed.

`archil-mcp config` lists the env files it consulted and shows such a file as the source of each setting it supplies.

### Variables

<!-- BEGIN GENERATED: env-names (yarn run docs) -->

| Variable | Supplies |
|---|---|
| `ARCHIL_API_KEY` | The Archil API key (only from the environment or an env file) |
| `ARCHIL_DISK_ID` | `--disk-id` (`diskId`) |
| `ARCHIL_REGION` | `--region` (`region`) |
| `ARCHIL_BASE_URL` | `--base-url` (`baseUrl`) |
| `ARCHIL_S3_BASE_URL` | `--s3-base-url` (`s3BaseUrl`) |
| `ARCHIL_BASE_IMAGE` | `--base-image` (`baseImage`) |
| `ARCHIL_IMAGE_ID` | `--image-id` (`imageId`) |
| `ARCHIL_MCP_WORKDIR` | `--workdir` (`workdir`) |
| `ARCHIL_MCP_TOOLS_DIR` | `--tools-dir` (`toolsDir`) |
| `ARCHIL_MCP_PATH` | `--path` (`path`) |
| `ARCHIL_MCP_FILE_UID` | `--file-uid` (`fileUid`) |
| `ARCHIL_MCP_FILE_GID` | `--file-gid` (`fileGid`) |
| `ARCHIL_MCP_COMMAND_USER` | `--command-user` (`commandUser`) |
| `ARCHIL_MCP_VCPU_COUNT` | `--vcpu-count` (`vcpuCount`) |
| `ARCHIL_MCP_MEM_SIZE_MIB` | `--mem-size-mib` (`memSizeMib`) |
| `ARCHIL_MCP_TIMEOUT_SECONDS` | `--timeout-seconds` (`timeoutSeconds`) |
| `ARCHIL_MCP_MAX_CONCURRENT_EXECUTIONS` | `--max-concurrent-executions` (`maxConcurrentExecutions`) |
| `ARCHIL_MCP_MAX_WAIT_SECONDS` | `--max-wait-seconds` (`maxWaitSeconds`) |
| `ARCHIL_MCP_RESULT_BYTES` | `--result-bytes` (`resultBytes`) |
| `ARCHIL_MCP_STATE_DIR` | `--state-dir` (`stateDir`) |
| `ARCHIL_MCP_SPOOL_DIR` | `--spool-dir` (`spoolDir`) |
| `ARCHIL_MCP_LOG` | `--log` (`log`) |

<!-- END GENERATED: env-names -->

## Disk and region

| Setting | Option | Environment | Default |
|---|---|---|---|
| Disk | `--disk-id=<id>` | `ARCHIL_DISK_ID` | Required |
| Region | `--region=<region>` | `ARCHIL_REGION` | `aws-us-east-1` |
| Control API | `--base-url=<url>` | `ARCHIL_BASE_URL` | The region's endpoint |
| Object API | `--s3-base-url=<url>` | `ARCHIL_S3_BASE_URL` | The region's endpoint |

The disk must already exist, be writable, and be in the selected region. The same disk serves the file tools and both kinds of execution.

These regions offer both serverless execution and sandboxes, and are the ones the server accepts:

| Region | Control endpoint |
|---|---|
| `aws-us-east-1` | `https://control.green.us-east-1.aws.prod.archil.com` |
| `aws-us-west-2` | `https://control.green.us-west-2.aws.prod.archil.com` |
| `aws-eu-west-1` | `https://control.green.eu-west-1.aws.prod.archil.com` |

The object endpoint is the control endpoint with `control.` replaced by `s3.`.

`gcp-us-central1` provides storage only, so the server refuses it with exit status 2. Any other unknown region is also refused unless you supply custom endpoints.

**BYOC deployments.** Pass both `--base-url` and `--s3-base-url`. A custom control URL without an object URL is refused. Both must be absolute `https://` URLs with no embedded credentials, query or fragment. With custom endpoints, the region name is passed through and not checked against the list above.

## Guest image

Every command runs in a fresh Linux guest with the disk mounted at `/mnt/archil`: no working directory, environment variable, temporary file or background process carries over from one command to the next. Before the command, the server sets `PAGER`, `GIT_PAGER`, `GH_PAGER` and `MANPAGER` to `cat`, `GIT_TERMINAL_PROMPT=0`, `DEBIAN_FRONTEND=noninteractive`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1`, `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, `COREPACK_ENABLE_AUTO_PIN=0`, `NO_COLOR=1` (except on a terminal) and, when the image sets no `LANG`, `LANG=C.UTF-8`; a command's `env` replaces any of them. With no image selected, both execution routes use this pinned image:

```text
node:24-bookworm@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc
```

It is Debian 12 with Bash, Node.js 24, npm, Python 3 and a C toolchain. It does not include uv or Cargo.

To use a different image, set exactly one selector:

| Option | Environment | Meaning |
|---|---|---|
| `--base-image=<ref>` | `ARCHIL_BASE_IMAGE` | A public Linux/amd64 OCI image, by tag or digest |
| `--image-id=<id>` | `ARCHIL_IMAGE_ID` | An existing Archil image with a successful build |

- A selector on the command line discards both environment selectors.
- Two command-line selectors are an error, and so are two non-empty environment selectors.
- A custom image must provide `bash`, `cat` and `env`. Archil starts commands with `/bin/sh`, and a small launcher hands over to Bash. If the image lacks any of the three, each execution ends as `failedToStart` with `startError.code: "BOOTSTRAP_FAILED"`.

## Resources and routing

| Setting | Option | Environment | Default | Range |
|---|---|---|---|---|
| vCPUs per execution | `--vcpu-count=<n>` | `ARCHIL_MCP_VCPU_COUNT` | 2 | 1–32 |
| Memory per execution (MiB) | `--mem-size-mib=<n>` | `ARCHIL_MCP_MEM_SIZE_MIB` | 4096 | 256–65536 |
| Default time budget (s) | `--timeout-seconds=<n>` | `ARCHIL_MCP_TIMEOUT_SECONDS` | 120 | 1–86400 |

These are the defaults for `exec_command`'s `vcpuCount`, `memSizeMib` and `timeoutSeconds`. A call can override each one within the same range. The published tool schema shows the server's defaults.

The server, not the caller, chooses where a command runs:

- **Serverless execution.** Used for a time budget of 1800 seconds or less, including commands that take input or a terminal. It runs at the requested size and usually starts within half a second. Archil retires the environment, so `cleanup.status` is `notRequired`. Archil enforces the time budget, and `terminate_process` stops the command by closing its connection, which stops the command and its environment at once.
- **Dedicated sandbox.** Used for a budget over 1800 seconds. It takes a few seconds to create and remove. Each execution gets a fresh sandbox labelled with this server's ownership labels. When the command ends, the server stops and deletes the sandbox, and reports `cleanup.status: "confirmed"` only once it has seen the deletion. Before the command starts, the server checks that the sandbox has the requested size, the ownership labels, the right timeout behaviour and a single read-write mount of the configured disk at `/mnt/archil`. If any check fails, the command never runs.

A dedicated sandbox's maximum lifetime is the remaining budget plus 120 seconds, at least 60 seconds and at most 86,400. At the deadline the server stops the command (`stopReason: "timeout"`) and deletes the sandbox. If the server is gone, Archil deletes the sandbox when that lifetime ends.

If Archil rejects a size, image or quota, the execution reports `failedToStart` with `PROVIDER_REJECTED` or `RESOURCE_UNAVAILABLE`. The server never reduces the size or switches routes. The server does not look up plan entitlements, so a size your plan does not allow shows up as Archil's rejection.

## Working directory and shared tools

| Setting | Option | Environment | Default |
|---|---|---|---|
| Default working directory | `--workdir=<guest-path>` | `ARCHIL_MCP_WORKDIR` | `/mnt/archil` |
| Shared tools directory | `--tools-dir=<guest-path>` | `ARCHIL_MCP_TOOLS_DIR` | `/mnt/archil/.tools` |

Both must be absolute guest paths without `..`.

**Working directory.** It must exist when a command starts; if it does not, the execution fails with `BOOTSTRAP_FAILED`. A call's own `cwd` replaces the default. An absolute `cwd` is used as given. A relative `cwd` resolves from `/mnt/archil`, not from `--workdir`.

**Tools directory.** It must be inside `/mnt/archil`, and not in the reserved `/mnt/archil/.archil`. It lives on the shared disk, so tools installed by one command are available to every later command on either route. Before each command, the launcher creates these directories and exports:

| Variable | Path under the tools directory |
|---|---|
| `NPM_CONFIG_PREFIX` | `npm` |
| `NPM_CONFIG_CACHE` | `cache/npm` |
| `UV_TOOL_DIR` | `uv/tools` |
| `UV_TOOL_BIN_DIR` | `uv/bin` |
| `UV_PYTHON_INSTALL_DIR` | `uv/python` |
| `UV_PYTHON_BIN_DIR` | `uv/python-bin` |
| `UV_CACHE_DIR` | `cache/uv` |
| `CARGO_INSTALL_ROOT` | `cargo` |
| `COREPACK_HOME` | `corepack` |
| `YARN_GLOBAL_FOLDER` | `cache/yarn` |

`PATH` is prefixed with `npm/bin`, `corepack/bin`, `uv/bin`, `uv/python-bin` and `cargo/bin` under the tools directory. So `npm install --global <pkg>` in one execution puts `<pkg>` on `PATH` for the next.

**Exit-status files.** After each command, the bootstrap writes the command's exit code and end time to `.archil-mcp/exit/<instance>/<execution>` under the tools directory, so a server that lost the connection to a command can still learn how it ended. The write is best effort and never changes the command's result: it walks down from the tools directory one directory at a time, each a real directory owned by the bootstrap, and writes by name inside the last one, so a link planted along the way cannot redirect it, and it is abandoned after 5 seconds. The server deletes each file once it has read it or the exit arrived normally, and sweeps files older than `retentionSeconds` hourly. See [Lost connections and restarts](results.md#lost-connections-and-restarts).

`corepack/bin` holds shims for `yarn`, `yarnpkg` and `pnpm`, written once when missing. Each runs the command through the image's `corepack`, so a project's `packageManager` field selects the release, which corepack downloads once into the shared `COREPACK_HOME` rather than in every fresh environment; `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` and `COREPACK_ENABLE_AUTO_PIN=0` keep it from prompting or editing `package.json`. In an image without `corepack` a shim runs the next program of the same name on `PATH`. Yarn 2+ keeps its package cache under `YARN_GLOBAL_FOLDER`, so a fresh environment installs from the shared disk instead of the registry; a project that sets its own `cacheFolder` or disables the global cache is unaffected. Delete a shim, or put another directory first in the `path` setting, to opt out.

**Your own directories on `PATH`.** The `path` setting (`--path`, `ARCHIL_MCP_PATH` or `"path"` in `archil-mcp.json`) gives the command's `PATH` as a list of absolute guest directories in search order. The entry `"$PATH"` stands for the default `PATH` above: the tool directories, then the image's own `PATH`. It may appear once, and no other `$` is expanded. Without it the list replaces `PATH` entirely, tool directories included.

```json
{ "path": ["$PATH", "/mnt/archil/bin", "/mnt/archil/other-bin"] }
```

`--path` may be repeated, one directory each. `ARCHIL_MCP_PATH` separates entries with `:`, so an entry cannot contain `:`. The highest level that sets `path` supplies the whole list; levels do not merge. The configured `PATH` reaches only the user's command: the launcher finds Bash and runs its own checks with the default `PATH`. It applies to `exec_command`, `archil-mcp shell` and `shell --command` alike.

**Variables for every command.** The `env` key in `archil-mcp.json` sets environment variables for every command, from `exec_command`, `archil-mcp shell` and `shell --command` alike, on both routes:

```json
{ "env": { "NODE_ENV": "test", "GIT_AUTHOR_NAME": "Build Bot" } }
```

Values are used exactly as written: nothing is expanded, so `"$HOME"` stays the five characters `$HOME`, and the environment the server runs in is never read. It has no option or environment variable; only a config file sets it. The project file and the user file merge variable by variable: a variable in `./archil-mcp.json` replaces the same variable from the user file, and the user file's other variables still apply. Names must be valid variable names. Names beginning `ARCHIL_` are refused, and so is `PATH`, which the `path` setting above controls. A value that looks like an Archil API key is refused like any other in a config file. Together the files may set at most 128 variables and 65,536 UTF-8 bytes of names and values, the limits for one command. `archil-mcp config` lists each variable with its value and the file it came from.

**Overriding these variables.** A command's environment is built in this order, each step replacing a variable of the same name from the one before:

1. The launcher's defaults: the shared tool directories, `PATH`, the non-interactive settings and `LANG`, as listed above.
2. The configured `path`.
3. The config file's `env`.
4. The call's own `env`.

So a call's `env` wins over everything except `PATH`, which it may not set: a call whose `env` holds `PATH` fails with `INVALID_ARGUMENT` (`env: cannot set PATH, which would hide the shared tool directories.`), and the interactive shell's `export PATH=…` is refused the same way. Both answers name the two ways that remain: the command's own source can change `PATH` for itself (`export PATH=/dir:$PATH` inside the command, or `PATH=/dir:$PATH cmd` as one shell line), and the operator can add directories for every command with the `path` setting. The call's `env` and the configured `env` together must stay within 128 entries and 65,536 UTF-8 bytes; when they do not, the call fails with `INVALID_ARGUMENT` and an error that says the configured variables count towards the limit. Configured and caller variables reach only the user's command, not the launcher, so they cannot change the launcher's own checks.

## File owner

| Setting | Option | Environment | Config key | Default | Range |
|---|---|---|---|---|---|
| Owning user ID | `--file-uid=<n>` | `ARCHIL_MCP_FILE_UID` | `fileUid` | unset (root) | 0–65535 |
| Owning group ID | `--file-gid=<n>` | `ARCHIL_MCP_FILE_GID` | `fileGid` | unset (root) | 0–65535 |
| Account commands run as | `--command-user=<root\|file-owner>` | `ARCHIL_MCP_COMMAND_USER` | `commandUser` | `root` | root, file-owner |

Files that `write_file`, `edit_file` and `archil-mcp cp` uploads write go through Archil's object API, which makes them `root:root` unless told otherwise. With both IDs set, the server, the shell and `cp` send them with every write that creates a file (`x-archil-uid` and `x-archil-gid`), so the file, any parent directories the write creates and every directory `cp` creates get that owner. Directories that already exist keep theirs, and the mode is unchanged (`write_file` and `edit_file` take a `mode`; `cp` keeps the local file's bits). Set both or neither; one alone is a configuration error.

Commands in the default image run as root, so the default needs no setting. Set an owner when commands run as another user, for example with a custom image whose user is uid 1000, so that they can edit what the file tools write. Replacing a file resets its owner to the configured one, so keep the setting the same for as long as such a user edits the files. Archil keeps 16-bit IDs (a larger value would silently become a different ID), hence the range.

**Commands as the file owner.** With `commandUser` set to `file-owner`, commands run as `fileUid:fileGid` instead of root, so the files and directories they create get the same owner as those the file tools write. It needs `fileUid` and `fileGid`; without them it is a configuration error. Both routes work the same way: the launcher starts as root, prepares the command, then switches to the account with `setpriv` for the command alone, and flushes the disk as root afterwards. So the image must start commands as root and provide `setpriv` (Debian and Ubuntu images do, in util-linux); otherwise the command fails before it runs, never running as root instead. `list_processes` with `includeServerInfo` reports the account as `defaults.user`, `root` or `uid:gid`.

The account is looked up in the image's `/etc/passwd`, the way Archil's own account option does. With an entry, such as uid 1000 (`node`) in the default image, `HOME`, `USER` and `LOGNAME` come from it and its supplementary groups apply. Without one, `HOME` is `/` and `USER` and `LOGNAME` are unset; set `HOME` with [`env`](#working-directory-and-shared-tools) if a tool needs a writable home. Before each command the launcher gives the shared tool directories (`npm`, `cache/npm`, `uv`, `cargo`, `corepack` and the rest under the tools directory) to the account, so it can install shared tools and use their caches; what is already inside them keeps its owner, so tools installed earlier as root stay root's.

Running as another account has the usual limits:

- **Root-owned directories are read-only to it**, including `/mnt/archil` itself on a new disk. Create the directories it works in with the file tools, which give them the same owner, or with a root command (`commandUser` root) and `chown`.
- **System changes need root**: `apt-get install` and writes under `/usr` fail, and `sudo` asks for a password unless the image allows it. Keep `commandUser` at root for a workspace that installs system packages, or build an image that has them.
- **Files created earlier by root commands** stay root's; `chown -R` them once as root to hand them over.

## Instructions for the model

When a client connects, the server's `initialize` response carries instructions: a short built-in text with the rules agents most often get wrong, such as that each command starts in a fresh environment and that the file tools are preferred over `cat`, `ls` and `find` for reads, plus a pointer to the bundled skill and the contract version (`Contract <hash>.`, also reported by `list_processes` with `includeServerInfo`). Claude Code adds them to the session context next to the tool names. The `instructions` key in `archil-mcp.json` adds your own text after the built-in text, separated by a blank line:

```json
{ "instructions": "The app lives in /mnt/archil/app. Run its tests with `yarn test` there, and put build output in /mnt/archil/out." }
```

- **Added, not replaced.** The built-in text always comes first. The model relies on it to use the tools correctly, and Claude Code's tool search matches its opening words.
- **Config files only.** It has no option or environment variable. A project file's `instructions` replaces the user file's as a whole, so keep guidance for every disk in the user file and override it per project. A project file may set it, like a repository's `CLAUDE.md` adds to the context; Claude Code asks before it starts a server from a project's `.mcp.json`.
- **Used as written.** Nothing is expanded. Whitespace around the text is dropped, and newlines inside it are kept. Text that is blank or contains NUL is refused. Unlike every other value, it is not checked for text that looks like an API key, so keep keys out of it yourself.
- **No length limit, but a budget.** The MCP specification sets no limit and neither does archil-mcp, but Claude Code accepts 4,096 characters and may cut the rest. The built-in text takes at most half of that and comes first, so any cut falls on the end of yours. When the two together pass 4,096, the server prints a notice to stderr at startup and still sends your text whole.
- **Read once per connection.** Claude Code reads the instructions when the server connects, so an edit takes effect after `/mcp` reconnects the server or in a new session.
- **Guidance, not enforcement.** Some clients ignore instructions, and the model may not follow them. Use `env`, `path`, `commandUser` and the other settings for anything that must hold.

`archil-mcp config` shows the start of the text, its length and the file it came from.

## Concurrency and waits

| Setting | Option | Environment | Default | Range |
|---|---|---|---|---|
| Active executions | `--max-concurrent-executions=<n>` | `ARCHIL_MCP_MAX_CONCURRENT_EXECUTIONS` | 16 | 1–256 |
| Longest observation wait (s) | `--max-wait-seconds=<n>` | `ARCHIL_MCP_MAX_WAIT_SECONDS` | 50 | 0–50 |

**Active executions.** These count across both routes. An execution keeps its slot while it is starting or running, and also while its cleanup is unconfirmed. A start at the limit fails immediately with `CAPACITY_EXCEEDED`; nothing is queued. The message names up to three holders (fewer when their labels are long) and counts the rest; its `holders` context lists up to five. Each is given by ID, label, status, time in that status and why it still holds a slot. The message also says that an ended or unknown execution frees its slot by itself. Reading a result does not free one. A slot is released once the command has ended, its output is closed and its cleanup confirmed; for a serverless execution whose outcome is unknown, 60 seconds after its deadline; for a dedicated one, once its environment's deletion is confirmed. The recovery points to `list_processes` and offers `terminate_process` only for a running execution started through this server.

**Observation waits.** `--max-wait-seconds` caps the `waitSeconds` that `read_process`, `write_stdin` and `terminate_process` accept, and the initial wait in `exec_command`. The default of 50 stays below the roughly 60 seconds after which MCP clients commonly cancel a request. With 0, every call returns a snapshot immediately.

**Initial wait.** `exec_command` waits up to 10 seconds, or the cap if lower, for the command to finish before it returns. A command started with `stdin` or `terminal` waits only about a second, for the program's first output, so you can start sending input.

## Result size

| Setting | Option | Environment | Default | Range |
|---|---|---|---|---|
| Result byte budget | `--result-bytes=<n>` | `ARCHIL_MCP_RESULT_BYTES` | 40000 | 4096–16777216 |

**Byte budget.** Every tool result is kept within `resultBytes` UTF-8 bytes of rendered plain text in `content[0].text`, which is what Codex and other clients show to the model; results include no `structuredContent` and the budget has no JSON escaping overhead. The default of 40,000 bytes stays below Codex's roughly 48,000-byte result truncation limit. Raise it when the client holds larger results, or lower it for a client with a tighter limit. `list_processes` with `includeServerInfo` prints the active value on its `Limits:` line.

**Lossless paging.** Execution output, `read_file` text and base64 content, `list_files`, `glob` and `list_processes` pages are sized to fit the budget and continue with a cursor or continuation token, so no data is cut at the client. A result that cannot be paged to fit, such as a status record or error whose fixed text alone exceeds the budget, fails closed with `RESOURCE_UNAVAILABLE` instead of returning a result the client would truncate. The separate 16 MiB stdio message bound still applies. See [results.md](results.md#how-results-arrive).

## Local state and cleanup ownership

| Setting | Option | Environment | Default |
|---|---|---|---|
| State directory | `--state-dir=<path>` | `ARCHIL_MCP_STATE_DIR` | `<state-base>/archil-mcp/<disk-id>` |
| Output spool | `--spool-dir=<path>` | `ARCHIL_MCP_SPOOL_DIR` | A fresh per-run directory under the system temp directory |

`<state-base>` is `XDG_STATE_HOME` when that is set to an absolute path, otherwise `~/.local/state`. Relative paths resolve from the directory the server was launched in.

The state directory is created with mode 0700 and holds:

| File | Contents |
|---|---|
| `owner.json` | A stable owner ID (`own-…`), used as the value of the `goodfoot-archil-mcp-owner` sandbox label. |
| `target.json` | The cleanup target (control endpoint, region and disk ID) the directory is bound to. |
| `executions/<pid>-<instance>.json` | One execution registry per server, replaced atomically (mode 0600) when a record changes: each execution's ID, instance, label, `operationId`, route, status, exit code, stop reason, durability status and times, pruned by `retentionSeconds` and `completedRecords`. It never holds a command, working directory, environment value, input or output. It stays after shutdown (and is removed when empty), and the next server adopts the registries of exited servers, so it can list and read their executions; see [Lost connections and restarts](results.md#lost-connections-and-restarts). Registries of running servers are only read; a server adopts another's registry when it starts and whenever it reads them after that server has exited. Each file records its server's PID and, on Linux when `/proc` belongs to the server's own PID namespace, the process start time, so a reused PID is not mistaken for the server. A failed write is logged and never affects an execution. |
| `ledgers/<pid>-<instance>.json` | One ledger per running server, named by its process ID and instance ID, with an entry for every dedicated sandbox that is being created, running or retiring and every execution whose `checkoutPaths` may still hold delegations (route, canonical paths and any provider delegation IDs). It is written atomically with mode 0600 and removed at shutdown when empty. |

**Several servers per directory.** Any number of servers and shells can use one state directory at the same time, such as two Claude Code sessions in the same project. Each writes only its own ledger.

**One target per directory.** A state directory is bound to the target it was created for. Starting with a different disk, region or control endpoint fails with exit status 1 and leaves the directory untouched. For example:

```text
archil-mcp: the requested disk differs from this state directory's cleanup target. Its ledgers were preserved. Use a separate --state-dir for this disk.
```

**Leftover sandboxes and checkout delegations.** If a server stops without cleaning up, for example after `SIGKILL` or a crash, its ledger stays behind. The next server to start on the directory adopts every ledger whose process is no longer running, stops and deletes the dedicated sandboxes recorded there, and releases recorded checkout delegations whose client is gone. A ledger is adopted by one server only, and the ledgers of running servers are left alone. Sandbox deletion acts only on a sandbox that carries both labels, `goodfoot-archil-mcp-owner` with this directory's owner ID and `goodfoot-archil-mcp-execution` with the recorded execution ID; it never deletes by disk or name. Delegation cleanup uses only the disk API's `listDelegations` and `revokeDelegation`, after the sandbox is confirmed deleted: it revokes only entries marked `isOrphaned`, matches recorded canonical paths (leaving pathless entries unresolved rather than guessing), and never calls `revokeAllDelegations` or force-checkout. Revocation is a forced release and can lose unsent writes. If a recorded sandbox or delegation cannot be cleaned up, the server prints a notice, keeps the entry and starts anyway. A running server retries unresolved cleanup every 30 seconds.

**Output spool.** The spool holds each execution's output on the machine running the server: up to 256 MiB per execution and 2 GiB in total. It is removed at shutdown.

## Diagnostics log

| Option | Environment | Default |
|---|---|---|
| `--log=<path>` | `ARCHIL_MCP_LOG` | Off. An empty `ARCHIL_MCP_LOG` also means off. |

When enabled, the server appends JSON Lines records to the file, creating it with mode 0600. Its directory must already exist. The server refuses to start, with exit status 1, if the path is a symbolic link or not a regular file.

Each record has `time`, `event` and event-specific fields. Events include:
- `server.starting`, `server.reconciled`, `server.ready`, `server.shutdown`, `server.stopped`; `server.ready` carries the `contract` version and the lengths of the built-in and configured instructions (`instructionChars`, `configuredInstructionChars`)
- `skills.loaded`, with the skill count and folder, when the bundled skill is loaded, and `skills.warning` for a non-fatal condition the skill catalog reports as a warning. The bundled skill loads strictly, so a problem that would make the skill invalid or missing is not a warning: it stops the server and is recorded as `server.start_failed`
- `server.start_failed`, with the reason, when a startup step fails after the log opened: the state directory, the spool, loading the bundled skill or connecting stdio
- `server.protocol_error`, with the reason, when the MCP transport reports a malformed or oversized message it has already answered or dropped
- `server.factory_failed`, with the protocol era and reason, when building the server for a session fails; the server then shuts down and exits 1
- `execution.accepted`, `execution.deadline`, `execution.evicted`
- `execution.handle_resolved`, with the match `kind` (`exact`, `label` or `suffix`), for each `read_process`, `write_stdin` and `terminate_process` reference that resolved
- `execution.resolved_from_evidence`, with `source: "exitStatusFile"` and the exit code, when an unknown outcome is settled from its exit-status file; `execution.evidence_probe_failed`, `execution.exit_status_removed` (with `existed`, whether the disk showed the file just before the delete, which is sent either way; a file whose upload lands after the delete is left for the sweep), `execution.exit_status_remove_failed`, `execution.exit_status_swept` and `execution.exit_status_sweep_failed` around those files
- `registry.loaded`, with the adopted files, the record count and the counts per instance; `registry.adopted`, with the files and records adopted from a server that exited after this one started; `registry.write_failed` and `registry.load_failed` when the execution registry cannot be written or an earlier one cannot be read (it is skipped, never blocking startup)
- `tool.call`, which records the tool, outcome (`ok`, `error`, or `task` when `exec_command` returned an MCP task), error code and elapsed time. An `exec_command` whose start failed (`failedToStart`) is logged with outcome `error` and the start error's code; reading that failed execution later with `read_process` is a successful call and stays `ok`. For `exec_command`, `read_process`, `write_stdin` and `terminate_process` the record also carries the `executionId` and the `label` when known. The command text is never logged
- `checkout.conflict`, when a checkout is refused, with the paths and, in `detail`, the raw text Archil or the guest returned; `file.holders_unavailable`, with the reason, when a refused `write_file` or `edit_file` could not look up who holds the checkout in time (the message then says `another client`)
- `task.created` (with the counts of outstanding and pinned tasks), `task.declined` when the task limit makes a call answer inline, `task.cancel_requested` (with whether the verdict was still open), `task.completed` (with the final status and elapsed time, once per task) and `task.released` (delivered, or its retention window passed). Each carries the `executionId`, never the command or its output
- `execution.checkin_failed` and `delegation.cleanup_failed` when guest check-in or host delegation cleanup fails, and `delegation.cleanup_succeeded` when the fallback revokes orphaned delegations
- sandbox and reconcile failures

String values are redacted and truncated to 2,000 characters. Full commands, environment values and file contents are not logged.

If writing the log fails, the server prints one notice to stderr and keeps running without the log.

## Startup, shutdown and exit codes

The server does only local work before it answers the client's `initialize`, so `initialize` and `tools/list` return at once. If one of these steps fails, it prints one `archil-mcp: …` line to stderr, writes nothing to stdout and exits. A client then reports only that the connection closed; Claude Code, for example, shows `Connection closed`. To see the reason, run `claude --debug`, which shows the server's stderr, or enable the [diagnostics log](#diagnostics-log), which records a failure after step 2 as `server.start_failed`:

1. **Parse options and environment.** A usage error exits 2.
2. **Open the diagnostics log**, if one was requested.
3. **Open the state directory**, check that it is bound to the requested target, and start this server's ledger, adopting any left by servers that have exited.
4. **Create the output spool and load the bundled skill**, then connect stdio. A missing or invalid bundled skill is a packaging defect and stops the server here.

As soon as stdio is connected, the server prepares Archil access in the background without waiting for the client:

5. **Load the Archil SDK and execution code.**
6. **Check the disk through the control API and the object API at the same time.** The object check is a one-entry listing. The messages:
   - `the Archil control service rejected the API key in <region>. Check ARCHIL_API_KEY and the region.`
   - `disk <id> was not found in <region>. Check the disk ID and region.`
   - `the Archil object service denied access to <disk> in <region>. Check the disk ID, region and key permissions.`
7. **Clean up leftover sandboxes and checkout delegations** recorded in the adopted ledgers.

Every tool call waits for steps 5 and 6, which have usually finished by the time the first call arrives. No tool runs before both checks pass. `exec_command` also waits for step 7; the file tools do not.

**When a check fails**, the server keeps running and prints the message on stderr. Each tool call returns it as an error result:
- A rejected key, an unknown disk or denied object access is `PROVIDER_REJECTED`. The server remembers it, and every later call returns the same error until you fix the configuration and restart the server.
- Any other failure, such as a timeout or an unreachable service, is `RESOURCE_UNAVAILABLE`. The next tool call runs the checks again.

**Shutdown.** Closing stdin, `SIGINT` or `SIGTERM` starts a shutdown:
- The server stops accepting new executions.
- It stops every running command with `stopReason: "shutdown"`, and deletes every dedicated sandbox it owns, waiting up to 30 seconds.
- It removes its ledger if no entry is left. An entry whose cleanup could not be confirmed stays, and the next server to start retries it.

A serverless command is stopped by closing its connection, which takes a few milliseconds. If the server is killed before it can do that, the command keeps running in Archil until it exits or reaches its time budget.

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | `--help` or `--version`, or a clean shutdown with every owned cleanup confirmed |
| 1 | The diagnostics log, state directory or spool could not be set up, or shutdown could not confirm a cleanup. In the second case the ledger keeps the entry and the next start retries it. A failed Archil check does not exit; it is returned by each tool call. |
| 2 | A usage error: unknown or repeated option, missing value, a value out of range, missing `ARCHIL_API_KEY` or disk ID, or a rejected region or endpoint |

## All options

Write options as `--name=value`. A command-line value overrides its environment variable, which overrides the default. The full `--help` text:

<!-- BEGIN GENERATED: help (yarn run docs) -->

```text
Usage
  archil-mcp [options]
  archil-mcp shell [options]
  archil-mcp cp [options] SOURCE... DEST
  archil-mcp config [options]
  archil-mcp init
  archil-mcp --help
  archil-mcp --version

Run an MCP server over stdio for one existing Archil disk.
The MCP client launches this process. Service-mode stdout carries JSON-RPC.
Human-readable errors and optional diagnostics go to stderr.
`archil-mcp shell` opens a command shell on the same disk instead,
`archil-mcp cp` copies files to and from it, `archil-mcp config` shows
the settings in effect, and `archil-mcp init` sets up a directory
interactively; run any of them with --help for details.

Archil connection
  --disk-id=<id>                Existing writable disk ID (required).
                                Environment ARCHIL_DISK_ID.
  --region=<region>             Disk and compute region (default aws-us-east-1).
                                Environment ARCHIL_REGION. Public compute regions:
                                aws-us-east-1, aws-us-west-2, aws-eu-west-1.
                                For BYOC, use the deployment's compute capability.
  --base-url=<url>              Control API URL (default regional).
                                Environment ARCHIL_BASE_URL.
  --s3-base-url=<url>           Object API URL (default regional). Required
                                with a custom control URL.
                                Environment ARCHIL_S3_BASE_URL.

  ARCHIL_API_KEY                Required: an Archil account API key, from the
                                environment or a .env.archil or .env file.

Guest runtime
  --base-image=<ref>            Public Linux/amd64 OCI image, tag or digest.
                                Environment ARCHIL_BASE_IMAGE.
  --image-id=<id>               Existing Archil image with a successful build.
                                Environment ARCHIL_IMAGE_ID.
  --workdir=<guest-path>        Default starting directory (default /mnt/archil).
                                Environment ARCHIL_MCP_WORKDIR.
  --tools-dir=<guest-path>      Directory on the shared disk for installed
                                tools and caches (default /mnt/archil/.tools).
                                Environment ARCHIL_MCP_TOOLS_DIR.
  --path=<guest-dir>            PATH for commands, one directory per option
                                (repeatable), in search order. An entry of
                                "$PATH" stands for the default PATH: the
                                shared tool directories, then the image's
                                PATH. Without it the list replaces PATH.
                                Environment ARCHIL_MCP_PATH, with entries
                                separated by ":".
  --file-uid=<n>                Owning user ID (0–65535) of files and
                                directories written through the object API:
                                write_file, edit_file and cp uploads. Give it
                                with --file-gid, or neither for root.
                                Environment ARCHIL_MCP_FILE_UID.
  --file-gid=<n>                Owning group ID (0–65535) of those files.
                                Environment ARCHIL_MCP_FILE_GID.
  --command-user=<account>      Account commands run as: root (default), or
                                file-owner to run them as the file owner set
                                by --file-uid and --file-gid, so files they
                                create get the same owner. The image must
                                start commands as root and provide setpriv.
                                Environment ARCHIL_MCP_COMMAND_USER.
  --vcpu-count=<n>              Virtual CPUs per execution (default 2, 1–32).
                                Environment ARCHIL_MCP_VCPU_COUNT.
  --mem-size-mib=<n>            Memory in MiB (default 4096, 256–65536).
                                Environment ARCHIL_MCP_MEM_SIZE_MIB.
  --timeout-seconds=<n>         Default execution deadline in seconds
                                (default 120, 1–86400).
                                Environment ARCHIL_MCP_TIMEOUT_SECONDS.

  Choose one image selector. A CLI selection replaces both environment image
  settings. With neither selector, use the pinned default image
  node:24-bookworm@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc
  (Node.js and npm; no uv or Cargo).
  Supply absolute POSIX guest paths for --workdir, --tools-dir and --path.
  The configured PATH applies only to the command itself, whose own source
  can still change PATH (a call's env cannot set it). In archil-mcp.json
  write it as an array, for example
  "path": ["$PATH", "/mnt/archil/bin"].

Execution and local storage
  --max-concurrent-executions=<n>
                                Active executions (default 16, 1–256).
                                Starts at capacity receive CAPACITY_EXCEEDED.
                                Environment ARCHIL_MCP_MAX_CONCURRENT_EXECUTIONS.
  --max-wait-seconds=<n>        Longest wait for an observation (default 50,
                                0–50). Zero requests an immediate snapshot.
                                Environment ARCHIL_MCP_MAX_WAIT_SECONDS.
  --result-bytes=<n>            Largest plain-text tool result in bytes
                                (default 40000, 4096–16777216). Large results
                                are paged losslessly below this size.
                                Environment ARCHIL_MCP_RESULT_BYTES.
  --state-dir=<path>            Local directory for the cleanup owner and
                                orphan ledgers. Servers may share it. Bound
                                to control endpoint, region and disk ID.
                                Default <state-base>/archil-mcp/<disk-id>.
                                Environment ARCHIL_MCP_STATE_DIR.
  --spool-dir=<path>            Local directory for execution output (default
                                fresh, per instance, under system temp).
                                Environment ARCHIL_MCP_SPOOL_DIR.
  --log=<path>                  Append private JSONL diagnostics (default off).
                                Environment ARCHIL_MCP_LOG.
  --config=<path>               Read settings from this archil-mcp.json file
                                only. Environment ARCHIL_MCP_CONFIG. Without
                                it, ./archil-mcp.json is merged over
                                ~/.config/archil-mcp.json. Files hold
                                non-secret settings only; run
                                `archil-mcp config --help` for details.
  --env-file=<path>             Read ARCHIL_ variables from this file only.
                                Without it, .env.archil and .env are read
                                from the --config file's directory, or else
                                the working directory.
  --no-env-file                 Read no env files.
  -h, --help                    Print this help and exit.
  --version                     Print the package version and exit.

  A CLI value overrides its environment variable, which overrides .env.archil,
  then .env, then the project config file, then the user config file.
  Relative local paths resolve from the original working directory, or in a
  file from that file's directory. <state-base> uses absolute XDG_STATE_HOME
  or the OS user's home directory plus /.local/state. Retain up to 64 safely
  completed operation records plus all active and unresolved records. Shutdown
  cleanup grace is 30 seconds.

Examples
  archil-mcp --disk-id=dsk-abc123
  archil-mcp --disk-id=dsk-abc123 --workdir=/mnt/archil/project
  archil-mcp --disk-id=dsk-abc123 --state-dir=./archil-state
```

<!-- END GENERATED: help -->

## Shell

`archil-mcp shell` runs each command line as a serverless execution on the same disk, the way `exec_command` does. It accepts every option and environment variable above, runs the same checks, and retires anything it owns when it exits. The prompt appears as soon as the state directory is open; the Archil checks start in the background, and the first command that needs Archil waits for them. If they fail, that command prints the message and exits with status 1. Its default state directory is `<state-base>/archil-mcp/<disk-id>-shell`. The [README](../README.md#interactive-shell) introduces it; the full `shell --help` text:

<!-- BEGIN GENERATED: shell-help (yarn run docs) -->

```text
Usage
  archil-mcp shell [options]
  archil-mcp shell --command=<command-line> [options]
  archil-mcp shell --help

Open a shell on one existing Archil disk. Each command line runs once in a
fresh Archil serverless environment with the disk mounted at /mnt/archil,
exactly as the MCP server's exec_command runs it: Bash, the shared tools
directory and any configured path entries on PATH, and the disk's writes committed before the next prompt.
Nothing but the disk persists between commands, so the shell itself tracks
the working directory and exported variables.

With a terminal on stdin the shell is interactive. Otherwise it reads one
command line per input line and exits with the last status.

In the interactive shell, Tab completes command names (the built-ins, common
commands and programs in the shared tool directories and path directories on
the disk) and file and directory names on the disk; after cd it offers
directories only. Completion reads the
disk listing and never starts a command, and offers nothing when a listing
takes longer than 300 ms. Programs installed only in the image are not listed
unless they are among the common commands.

Shell options
  --command=<command-line>      Run one command line, then exit with its status.

  Every MCP server option, environment variable, env file and
  archil-mcp.json setting also applies, including --config, --env-file and
  --no-env-file; run `archil-mcp --help` for the full list.
  ARCHIL_API_KEY is required.
  The default state directory is <state-base>/archil-mcp/<disk-id>-shell.

Built-in commands
  cd [dir]                      Change directory (checked on the disk); "cd -"
                                returns to the previous one. No argument
                                returns to the starting directory.
  pwd                           Print the current directory.
  export [NAME=value ...]       Set variables for later commands, or list them.
  unset NAME ...                Remove exported variables.
  help                          Print the built-in commands.
  exit [n], quit                Leave the shell.

  A line that combines a built-in with other shell syntax, such as
  "cd dir && make", runs remotely as one command and changes nothing locally.
  The export built-in refuses PATH, with or without "$" in the value. Set
  it within one command line, as in "PATH=/dir:$PATH cmd", or add
  directories for every command with the path setting (--path or "path" in
  archil-mcp.json).

Exit status
  A command's own exit code; 124 when it reached its deadline; 125 when it
  could not start; 130 when you stopped it with Ctrl-C; 1 for a shell or
  service error. Ctrl-C stops the running command at once, with no grace
  signal, and returns to the prompt.
  A signal that ends --command or script mode stops the running command and
  exits 130 (SIGINT) or 143 (SIGTERM), whatever the lines before it returned.

Examples
  archil-mcp shell --disk-id=dsk-abc123
  archil-mcp shell --disk-id=dsk-abc123 --command='ls -la'
  printf 'cd project\nnpm test\n' | archil-mcp shell --disk-id=dsk-abc123
```

<!-- END GENERATED: shell-help -->

## Copy

`archil-mcp cp` copies files and directories between your computer and the disk through Archil's object API. It starts no execution environment, uses no state directory, and needs only the connection settings: `ARCHIL_API_KEY`, `--disk-id`, `--region`, and for custom deployments `--base-url` and `--s3-base-url`, with the same environment variables as the server. `--file-uid` and `--file-gid` set the owner of what it uploads, as for the [file tools](#file-owner). Before copying it checks the key, region and disk the way the server does at startup. The [README](../README.md#copying-files) introduces it; the full `cp --help` text:

<!-- BEGIN GENERATED: copy-help (yarn run docs) -->

```text
Usage
  archil-mcp cp [options] SOURCE... DEST
  archil-mcp cp --help

Copy files and directories between this computer and one existing Archil
disk through Archil's object API; no execution environment is started.
Write a disk path as archil:PATH, where PATH is relative to the disk root
(/mnt/archil) or an absolute path below it; archil: alone is the root. Every
other operand is a local path: write ./archil:name for a local file whose
name starts with "archil:". One side must be on the disk and the other local.
A lone "-" streams one file from stdin (upload) or to stdout (download).

Where files land
  As with cp: when DEST is an existing directory, or ends in "/", each SOURCE
  is copied inside it under its own name; otherwise SOURCE is copied to DEST.
  With several sources DEST must be a directory. A SOURCE that is "." (or
  ends in "/."), or archil: itself, copies the directory's contents instead.

Copy options
  -r, -R, --recursive           Copy directories and everything below them.
  -p, --preserve                Upload the exact rwx permission bits. Without
                                it uploads keep read and execute bits but drop
                                group and other write. Archil stores no
                                setuid, setgid or sticky bits. Downloads cannot
                                use it: the object API does not report
                                permissions.
  -n, --no-clobber              Never replace an existing file; skip it.
  -L, --dereference             Follow symlinks found inside directories.
                                Without it they are skipped with a warning.
                                A symlink named as a SOURCE is always followed.
  --exclude=<glob>              Skip matching files and directories (may be
                                repeated). A pattern without "/" matches a name
                                at any depth; one with "/" matches the path
                                below SOURCE. Supports * ** ? [...] {a,b}.
  --dry-run                     Print what would be copied; change nothing.
  -j, --parallel=<n>            Requests in flight at once (default 8, 1–64).
  -q, --quiet                   Print only errors.
  -v, --verbose                 Print each file as it is copied.

Archil connection
  --disk-id, --region, --base-url, --s3-base-url, --file-uid, --file-gid,
  --config, --env-file and --no-env-file work as for the MCP server (values
  may also follow as the next argument), with the same environment
  variables, env files and archil-mcp.json files; ARCHIL_API_KEY is
  required. With --file-uid and --file-gid, uploaded files and the
  directories created for them get that owner; otherwise root owns them. A file's
  "cp" section sets the --parallel default and exclude patterns, which apply
  before any --exclude options. Run `archil-mcp config --help` for details.

Behavior
  Existing files are replaced. Each file is replaced in one step: an upload
  becomes visible only when complete, and a download is written beside its
  target and renamed into place. Files over 64 MiB upload in 16 MiB parts.
  Failed requests are retried; a download whose connection drops resumes.
  Modification times are not kept. Symlinks and special files on the disk
  cannot be read through the object API and are skipped with a warning.
  Downloaded files get default permissions (your umask applies).

Exit status
  0 when everything was copied (skipped files included); 1 when nothing could
  be copied; 2 for a usage error; 23 when some files failed and others were
  copied; 130 when interrupted.

Examples
  archil-mcp cp -r ./src archil:project/
  archil-mcp cp archil:project/out/report.pdf .
  archil-mcp cp -r --exclude=node_modules archil:project ./backup
  tar czf - ./data | archil-mcp cp - archil:data.tgz
```

<!-- END GENERATED: copy-help -->

/**
 * Startup configuration: CLI options and environment variables resolved into
 * one validated, immutable configuration (configuration.md).
 *
 * Precedence is CLI option, then environment variable, then `.env.archil`
 * and `.env` (env-file.ts), then the project config file, then the user
 * config file (config-file.ts), then default. The
 * two image selectors form one selection: a selector at any level discards
 * both selectors from every lower level. Every failure is a `ConfigError`,
 * which the entry point turns into exit status 2.
 *
 * @summary Resolve CLI options, environment, env files and config files into validated startup configuration
 */

import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ConfigError, HelpRequested, VersionRequested } from "./config-error.js";
import {
  CONFIG_ENV,
  CONFIG_FILE_KEYS,
  type ConfigLayer,
  type ConfigOrigin,
  type ConsultedFile,
  configKey,
  type LoadedConfigFiles,
  loadConfigFiles,
} from "./config-file.js";
import {
  API_KEY_ENV,
  type ConsultedEnvFile,
  type EnvFileLayer,
  type LoadedEnvFiles,
  loadEnvFiles,
} from "./env-file.js";

/**
 * Archil's public regions with both serverless execution and persistent
 * sandboxes, and their control endpoints as pinned by `disk@1.21.0`.
 */
export const REGION_CONTROL_URLS: Readonly<Record<string, string>> = Object.freeze({
  "aws-us-east-1": "https://control.green.us-east-1.aws.prod.archil.com",
  "aws-us-west-2": "https://control.green.us-west-2.aws.prod.archil.com",
  "aws-eu-west-1": "https://control.green.eu-west-1.aws.prod.archil.com",
});

/**
 * Known public regions that offer disk storage but no compute. The server
 * needs both execution paths, so these are rejected unless custom endpoints
 * select a BYOC deployment, whose compute capability is its own.
 */
export const STORAGE_ONLY_REGIONS: ReadonlySet<string> = new Set(["gcp-us-central1"]);

/** Fixed guest mount of the configured workspace disk. */
export const WORKSPACE_ROOT = "/mnt/archil";

/**
 * Interim default runtime: Debian 12 with Bash, Node.js 24, npm, Python 3 and
 * a C toolchain, pinned by its OCI index digest. It has no uv or Cargo.
 */
export const DEFAULT_BASE_IMAGE =
  "node:24-bookworm@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc";

export type ImageSelection =
  | { kind: "baseImage"; ref: string; source: "default" | "cli" | "env" | "file" }
  | { kind: "imageId"; id: string; source: "cli" | "env" | "file" };

export interface Limits {
  /** Completed records retained beyond pinned active ones. */
  completedRecords: number;
  retentionSeconds: number;
  commandBytes: number;
  envEntries: number;
  envBytes: number;
  outputDefaultBytes: number;
  outputMaxBytes: number;
  /** Largest rendered plain-text tool result in bytes. */
  resultBytes: number;
  outputEventsPerPage: number;
  transcriptBytesPerExecution: number;
  transcriptBytesGlobal: number;
  inputBytes: number;
  pendingInputBytesPerExecution: number;
  pendingInputBytesGlobal: number;
  settledWriteIds: number;
  fileBytes: number;
  listingResults: number;
  globScanEntries: number;
  globPatternBytes: number;
  globAlternatives: number;
  initialObservationSeconds: number;
  /** Longest budget run as a serverless execution; a longer budget gets a dedicated sandbox. */
  serverlessMaxSeconds: number;
  shutdownGraceSeconds: number;
  incomingMessageBytes: number;
  outgoingMessageBytes: number;
  continuationTokens: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  completedRecords: 64,
  retentionSeconds: 86_400,
  commandBytes: 65_536,
  envEntries: 128,
  envBytes: 65_536,
  // A default page of ordinary text renders to well under the ~40,000 bytes MCP clients show inline.
  outputDefaultBytes: 24_576,
  outputMaxBytes: 65_536,
  // Codex truncates a tool result over its ~48,000-byte model budget
  // (10,000 tokens, 20% allowance, plus its header); 40,000 leaves headroom.
  // The budget measures the rendered plain-text result the model receives.
  resultBytes: 40_000,
  outputEventsPerPage: 256,
  transcriptBytesPerExecution: 256 * 1024 * 1024,
  transcriptBytesGlobal: 2 * 1024 * 1024 * 1024,
  inputBytes: 65_536,
  pendingInputBytesPerExecution: 256 * 1024,
  pendingInputBytesGlobal: 4 * 1024 * 1024,
  settledWriteIds: 256,
  fileBytes: 1_048_576,
  listingResults: 1000,
  globScanEntries: 10_000,
  globPatternBytes: 4096,
  globAlternatives: 256,
  initialObservationSeconds: 10,
  serverlessMaxSeconds: 1800,
  shutdownGraceSeconds: 30,
  incomingMessageBytes: 8 * 1024 * 1024,
  outgoingMessageBytes: 16 * 1024 * 1024,
  continuationTokens: 4096,
});

/** The owner given to files and directories written through the object API. */
export interface FileOwner {
  uid: number;
  gid: number;
}

/** Where and how to reach one Archil disk: shared by the server, the shell and `cp`. */
export interface ArchilConnection {
  apiKey: string;
  diskId: string;
  region: string;
  controlBaseUrl: string;
  /** Explicit control URL override; undefined uses the SDK's regional default. */
  baseUrlOverride?: string;
  s3BaseUrl: string;
  /**
   * Owner of the files and directories this process writes through the object
   * API (`fileUid` and `fileGid`); undefined leaves Archil's default, root.
   */
  fileOwner?: FileOwner;
  /** The env file ARCHIL_API_KEY came from, when not the environment. */
  apiKeyFile?: string;
  /** Warnings about env files other users can read; printed once at startup. */
  envFileWarnings?: readonly string[];
}

/**
 * Lines to print on stderr at startup: env-file permission warnings, then
 * which env file supplied the API key (never the key itself).
 *
 * @param connection - Resolved connection carrying the collected env-file warnings and the API key's origin file
 * @returns Ready-to-print stderr lines, empty when there is nothing to report
 */
export function startupNotices(connection: ArchilConnection): string[] {
  const notices = [...(connection.envFileWarnings ?? [])];
  if (connection.apiKeyFile !== undefined)
    notices.push(`archil-mcp: using ${API_KEY_ENV} from ${connection.apiKeyFile}`);
  return notices;
}

export interface ServerConfig extends ArchilConnection {
  image: ImageSelection;
  workdir: string;
  toolsDir: string;
  /** Configured PATH entries for commands; undefined keeps the default PATH. See {@link PATH_PLACEHOLDER}. */
  path?: readonly string[];
  /** Variables from the config files' `env`, set for every command beneath the command's own `env`. */
  commandEnv?: Readonly<Record<string, string>>;
  /** The `instructions` setting, sent to the client after the built-in instructions; undefined when unset. */
  instructions?: string;
  /** The account commands run as (`commandUser` file-owner): the file owner's IDs; undefined runs them as root. */
  commandUser?: FileOwner;
  vcpuCount: number;
  memSizeMib: number;
  timeoutSeconds: number;
  maxConcurrentExecutions: number;
  maxWaitSeconds: number;
  /** Largest rendered plain-text tool result in bytes. */
  resultBytes: number;
  stateDir: string;
  spoolDir?: string;
  logFile?: string;
  limits: Limits;
}

export { ConfigError, HelpRequested, VersionRequested } from "./config-error.js";

export const USAGE = `Usage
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
\`archil-mcp shell\` opens a command shell on the same disk instead,
\`archil-mcp cp\` copies files to and from it, \`archil-mcp config\` shows
the settings in effect, and \`archil-mcp init\` sets up a directory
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
  ${DEFAULT_BASE_IMAGE}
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
                                \`archil-mcp config --help\` for details.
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
  archil-mcp --disk-id=dsk-abc123 --state-dir=./archil-state`;

export const SHELL_USAGE = `Usage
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
  --no-env-file; run \`archil-mcp --help\` for the full list.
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
  printf 'cd project\\nnpm test\\n' | archil-mcp shell --disk-id=dsk-abc123`;

export const COPY_USAGE = `Usage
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
  before any --exclude options. Run \`archil-mcp config --help\` for details.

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
  tar czf - ./data | archil-mcp cp - archil:data.tgz`;

export const CONFIG_USAGE = `Usage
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
  from \`archil-mcp --help\`, as NAME=value lines (optional "export", #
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
  \`archil-mcp --help\` for the list.

Example
  {
    "diskId": "dsk-abc123",
    "region": "aws-us-west-2",
    "vcpuCount": 4,
    "cp": { "parallel": 16, "exclude": ["node_modules/", "*.log"] }
  }`;

export const INIT_USAGE = `Usage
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
130 when interrupted with Ctrl-C.`;

/** Every option the server and shell accept, with its environment variable. */
const OPTIONS: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(
    CONFIG_FILE_KEYS.flatMap((spec) => (spec.env === undefined ? [] : [[spec.flag, spec.env] as const])),
  ),
  "--config": CONFIG_ENV,
});

/** Environment the parser reads; injectable for tests. */
export type Environment = Readonly<Record<string, string | undefined>>;

/**
 * Parse argv, the environment and the config files. Throws `HelpRequested` /
 * `VersionRequested` for the informational commands before any credential or
 * option check.
 *
 * @param argv - Command-line arguments after the program name
 * @param env - Environment variables consulted below CLI options in precedence
 * @param cwd - Directory used to discover project config and env files and to resolve relative paths
 * @returns Validated, immutable server configuration
 * @throws {HelpRequested} When `-h` or `--help` is present
 * @throws {VersionRequested} When `--version` is present
 * @throws {ConfigError} When an option, environment value or config file is invalid or a required setting is missing
 */
export function parseConfig(argv: readonly string[], env: Environment, cwd: string = process.cwd()): ServerConfig {
  return parseOptions(argv, env, cwd, "server").config;
}

export interface ShellConfig {
  config: ServerConfig;
  /** `--command`: one command line to run before exiting. */
  command?: string;
}

/**
 * Parse `archil-mcp shell` options (argv after the `shell` word). Every server
 * option applies; `--command` is shell-only, and the default state directory
 * gets a `-shell` suffix.
 *
 * @param argv - Arguments after the `shell` word
 * @param env - Environment variables consulted below CLI options in precedence
 * @param cwd - Directory used to discover project config and env files and to resolve relative paths
 * @returns The server configuration plus the optional `--command` line
 * @throws {HelpRequested} When `-h` or `--help` is present
 * @throws {VersionRequested} When `--version` is present
 * @throws {ConfigError} When an option, environment value or config file is invalid or a required setting is missing
 */
export function parseShellConfig(argv: readonly string[], env: Environment, cwd: string = process.cwd()): ShellConfig {
  const { config, command } = parseOptions(argv, env, cwd, "shell");
  return command === undefined ? { config } : { config, command };
}

/** Where a resolved setting came from. */
export type SettingSource =
  | { kind: "flag"; flag: string }
  | { kind: "env"; variable: string }
  | { kind: "envFile"; variable: string; path: string }
  | { kind: "file"; path: string; origin: ConfigOrigin }
  | { kind: "default" };

interface Setting {
  value: string;
  /** How errors name the setting: the flag, or `key (from <file>)`. */
  label: string;
  source: SettingSource;
  /** Directory a relative local path resolves from. */
  base: string;
}

/** Looks settings up by config key across CLI, environment and file layers, recording each one's source. */
class Settings {
  readonly sources = new Map<string, SettingSource>();

  constructor(
    private readonly cli: ReadonlyMap<string, string>,
    private readonly env: Environment,
    readonly layers: readonly ConfigLayer[],
    private readonly cwd: string,
    readonly envFiles: readonly EnvFileLayer[] = [],
  ) {}

  /**
   * An environment variable: the real environment first, then each env file. Records no source.
   *
   * @param name - Environment variable name, such as `ARCHIL_API_KEY`
   * @param trim - Strip surrounding whitespace and treat a blank value as unset, so it cannot hide a value from a later source
   * @returns The value with its origin, or undefined when unset or empty everywhere
   */
  variable(name: string, trim = false): Setting | undefined {
    const clean = (value: string | undefined): string | undefined => nonEmpty(trim ? value?.trim() : value);
    const fromEnv = clean(this.env[name]);
    if (fromEnv !== undefined)
      return { value: fromEnv, label: name, source: { kind: "env", variable: name }, base: this.cwd };
    for (const layer of this.envFiles) {
      const entry = layer.values.get(name);
      const value = clean(entry?.value);
      if (entry === undefined || value === undefined) continue;
      return {
        value,
        label: `${name} (from ${layer.path}:${entry.line})`,
        source: { kind: "envFile", variable: name, path: layer.path },
        base: dirname(layer.path),
      };
    }
    return undefined;
  }

  get(key: string): Setting | undefined {
    const spec = configKey(key);
    const fromCli = spec.flag === undefined ? undefined : this.cli.get(spec.flag);
    if (spec.flag !== undefined && fromCli !== undefined)
      return this.found(key, {
        value: fromCli,
        label: spec.flag,
        source: { kind: "flag", flag: spec.flag },
        base: this.cwd,
      });
    const fromEnv = spec.env === undefined ? undefined : this.variable(spec.env);
    if (fromEnv !== undefined)
      return this.found(key, fromEnv.source.kind === "env" ? { ...fromEnv, label: spec.flag ?? spec.key } : fromEnv);
    for (const layer of this.layers) {
      const value = layer.values.get(key);
      if (typeof value === "string" || typeof value === "number")
        return this.found(key, {
          value: String(value),
          label: `${key} (from ${layer.path})`,
          source: { kind: "file", path: layer.path, origin: layer.origin },
          base: dirname(layer.path),
        });
    }
    this.sources.set(key, { kind: "default" });
    return undefined;
  }

  /**
   * The real environment, then each env file, as separate lookup levels for the image selection.
   *
   * @returns Lookup levels in precedence order; each `get` resolves one variable at that level only
   */
  environmentLevels(): { path?: string; get(name: string): Setting | undefined }[] {
    const levels: { path?: string; get(name: string): Setting | undefined }[] = [
      {
        get: (name) => {
          const value = nonEmpty(this.env[name]);
          return value === undefined
            ? undefined
            : { value, label: name, source: { kind: "env", variable: name }, base: this.cwd };
        },
      },
    ];
    for (const layer of this.envFiles)
      levels.push({
        path: layer.path,
        get: (name) => {
          const entry = layer.values.get(name);
          return entry === undefined || entry.value === ""
            ? undefined
            : {
                value: entry.value,
                label: `${name} (from ${layer.path}:${entry.line})`,
                source: { kind: "envFile", variable: name, path: layer.path },
                base: dirname(layer.path),
              };
        },
      });
    return levels;
  }

  /**
   * The raw command-line value of `flag`, without recording a source.
   *
   * @param flag - Long option name including the leading dashes, such as `--base-image`
   * @returns The value given on the command line, or undefined when the flag was absent
   */
  cliValue(flag: string): string | undefined {
    return this.cli.get(flag);
  }

  /**
   * A list setting from the highest file layer that sets it.
   *
   * @param key - Config-file key holding a string array, such as `cp.exclude`
   * @returns The array's string items, or an empty list when no layer sets the key
   */
  list(key: string): readonly string[] {
    for (const layer of this.layers) {
      const value = layer.values.get(key);
      if (Array.isArray(value)) {
        this.sources.set(key, { kind: "file", path: layer.path, origin: layer.origin });
        return value.filter((item): item is string => typeof item === "string");
      }
    }
    this.sources.set(key, { kind: "default" });
    return [];
  }

  /**
   * The `env` setting: every file's map merged variable by variable, a higher
   * file replacing a lower file's value for the same name.
   *
   * @returns The merged variables, and the file each one came from
   */
  environment(): { values: Readonly<Record<string, string>>; sources: ReadonlyMap<string, string> } {
    const values: Record<string, string> = {};
    const sources = new Map<string, string>();
    // Layers are highest precedence first, so apply them from the bottom up.
    for (const layer of [...this.layers].reverse()) {
      const map = layer.values.get("env");
      if (map === undefined || typeof map !== "object" || Array.isArray(map)) continue;
      for (const [name, value] of Object.entries(map as Readonly<Record<string, string>>)) {
        values[name] = value;
        sources.set(name, layer.path);
      }
    }
    const top = this.layers.find((layer) => layer.values.has("env"));
    this.sources.set(
      "env",
      top === undefined ? { kind: "default" } : { kind: "file", path: top.path, origin: top.origin },
    );
    return { values: Object.freeze(values), sources };
  }

  /**
   * An integer setting validated against the key table's bounds; the default when unset.
   *
   * @param key - Config-file key declared as an integer in the key table
   * @returns The validated integer, or the key's default when no source sets it
   * @throws {ConfigError} When the value is not an integer or lies outside the key's bounds
   */
  integer(key: string): number {
    const spec = configKey(key);
    const setting = this.get(key);
    const fallback = typeof spec.default === "number" ? spec.default : 0;
    return integer(
      setting?.label ?? spec.flag ?? spec.key,
      setting?.value,
      fallback,
      spec.minimum ?? 0,
      spec.maximum ?? 0,
    );
  }

  private found(key: string, setting: Setting): Setting {
    this.sources.set(key, setting.source);
    return setting;
  }
}

export interface CopyOptions {
  recursive: boolean;
  preserve: boolean;
  noClobber: boolean;
  dereference: boolean;
  dryRun: boolean;
  quiet: boolean;
  verbose: boolean;
  /** Requests in flight at once. */
  parallel: number;
  /** `--exclude` globs, in the order given. */
  excludes: string[];
}

export interface CopyConfig {
  connection: ArchilConnection;
  options: CopyOptions;
  /** SOURCE... DEST, as written. */
  operands: string[];
}

const CONNECTION_OPTIONS = new Set([
  "--disk-id",
  "--region",
  "--base-url",
  "--s3-base-url",
  "--file-uid",
  "--file-gid",
]);
const COPY_FLAGS: Readonly<Record<string, keyof CopyOptions>> = Object.freeze({
  "--recursive": "recursive",
  "--preserve": "preserve",
  "--no-clobber": "noClobber",
  "--dereference": "dereference",
  "--dry-run": "dryRun",
  "--quiet": "quiet",
  "--verbose": "verbose",
});
const COPY_SHORT_FLAGS: Readonly<Record<string, keyof CopyOptions>> = Object.freeze({
  r: "recursive",
  R: "recursive",
  p: "preserve",
  n: "noClobber",
  L: "dereference",
  q: "quiet",
  v: "verbose",
});

/**
 * Parse `archil-mcp cp` arguments (argv after the `cp` word) in the usual
 * POSIX style: bundled short flags (`-rpv`), `-j 4` or `-j4`, long options as
 * `--name=value` or `--name value`, `--` ending options, and a lone `-` as an
 * operand. Throws `HelpRequested` / `VersionRequested` before anything else.
 *
 * @param argv - Arguments after the `cp` word
 * @param env - Environment variables consulted below CLI options in precedence
 * @param cwd - Directory used to discover project config and env files and to resolve relative paths
 * @returns Copy options, parsed operands and the connection configuration
 * @throws {HelpRequested} When `-h` or `--help` appears before `--`
 * @throws {VersionRequested} When `--version` appears before `--`
 * @throws {ConfigError} When an option is unknown, repeated, missing its value or invalid
 */
export function parseCopyConfig(argv: readonly string[], env: Environment, cwd: string = process.cwd()): CopyConfig {
  const endOfOptions = argv.indexOf("--");
  for (const argument of endOfOptions === -1 ? argv : argv.slice(0, endOfOptions)) {
    if (argument === "-h" || argument === "--help") throw new HelpRequested();
    if (argument === "--version") throw new VersionRequested();
  }
  const flags = new Set<keyof CopyOptions>();
  const cli = new Map<string, string>();
  const excludes: string[] = [];
  let parallelRaw: string | undefined;
  let noEnvFile = false;
  const operands: string[] = [];

  const setValue = (name: string, raw: string): void => {
    if (raw.length === 0) throw new ConfigError(`${name} requires a nonempty value.`);
    if (name === "--exclude") {
      excludes.push(raw);
      return;
    }
    if (name === "--parallel") {
      parallelRaw = raw;
      return;
    }
    if (cli.has(name)) throw new ConfigError(`${name} was given more than once.`);
    cli.set(name, raw);
  };

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] ?? "";
    if (argument === "--") {
      operands.push(...argv.slice(index + 1));
      break;
    }
    if (argument === "-" || !argument.startsWith("-")) {
      operands.push(argument);
      continue;
    }
    if (argument.startsWith("--")) {
      const separator = argument.indexOf("=");
      const name = separator === -1 ? argument : argument.slice(0, separator);
      const flag = COPY_FLAGS[name];
      if (flag !== undefined) {
        if (separator !== -1) throw new ConfigError(`${name} takes no value.`);
        flags.add(flag);
        continue;
      }
      if (name === "--no-env-file") {
        if (separator !== -1) throw new ConfigError(`${name} takes no value.`);
        noEnvFile = true;
        continue;
      }
      if (
        name !== "--exclude" &&
        name !== "--parallel" &&
        name !== "--config" &&
        name !== "--env-file" &&
        !CONNECTION_OPTIONS.has(name)
      )
        throw new ConfigError(`unknown option ${name}.`);
      if (separator !== -1) {
        setValue(name, argument.slice(separator + 1));
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined) throw new ConfigError(`${name} requires a value.`);
      setValue(name, next);
      index++;
      continue;
    }
    // A bundle of short flags; -j takes the rest of the bundle or the next argument.
    for (let position = 1; position < argument.length; position++) {
      const letter = argument[position] ?? "";
      if (letter === "j") {
        const rest = argument.slice(position + 1);
        const value = rest !== "" ? rest : argv[++index];
        if (value === undefined) throw new ConfigError("-j requires a value.");
        setValue("--parallel", value);
        break;
      }
      const flag = COPY_SHORT_FLAGS[letter];
      if (flag === undefined) throw new ConfigError(`unknown option -${letter}.`);
      flags.add(flag);
    }
  }

  if (operands.length < 2)
    throw new ConfigError("give at least one SOURCE and a DEST, for example: archil-mcp cp ./file archil:dir/");
  if (flags.has("quiet") && flags.has("verbose")) throw new ConfigError("choose one of --quiet and --verbose.");
  const envFileFlag = cli.get("--env-file");
  const { envFiles, settings } = loadSources(cli, env, cwd, {
    disabled: noEnvFile,
    ...(envFileFlag === undefined ? {} : { explicit: envFileFlag }),
  });
  const parallelSpec = configKey("cp.parallel");
  const parallel =
    parallelRaw === undefined
      ? settings.integer("cp.parallel")
      : integer("--parallel", parallelRaw, 0, parallelSpec.minimum ?? 1, parallelSpec.maximum ?? 1);
  return {
    connection: resolveConnection(settings, false, envFiles.warnings),
    options: {
      recursive: flags.has("recursive"),
      preserve: flags.has("preserve"),
      noClobber: flags.has("noClobber"),
      dereference: flags.has("dereference"),
      dryRun: flags.has("dryRun"),
      quiet: flags.has("quiet"),
      verbose: flags.has("verbose"),
      parallel,
      // File patterns first, then the command line's; all of them apply.
      excludes: [...settings.list("cp.exclude"), ...excludes],
    },
    operands,
  };
}

export interface ConfigRow {
  /** Config key (`diskId`, `cp.parallel`) or `ARCHIL_API_KEY`. */
  key: string;
  value: string;
  /** `--flag`, `environment NAME`, a config file path, or `default`. */
  source: string;
}

export interface ConfigExplanation {
  files: ConsultedFile[];
  envFiles: ConsultedEnvFile[];
  /** --no-env-file was given. */
  envFilesDisabled: boolean;
  /** Env-file permission warnings. */
  warnings: string[];
  rows: ConfigRow[];
  /** Required settings that are absent: `ARCHIL_API_KEY`, `diskId`. */
  missing: string[];
}

/**
 * Resolve the settings `archil-mcp config` reports: every key with its
 * effective value and source. Contacts nothing. Invalid settings throw
 * ConfigError; a missing API key or disk ID is reported in `missing`.
 *
 * @param argv - Arguments after the `config` word
 * @param env - Environment variables consulted below CLI options in precedence
 * @param cwd - Directory used to discover project config and env files
 * @returns Every setting row with value and source, plus loaded files and missing required settings
 * @throws {HelpRequested} When `-h` or `--help` is present
 * @throws {VersionRequested} When `--version` is present
 * @throws {ConfigError} When any supplied setting is invalid
 */
export function explainConfig(
  argv: readonly string[],
  env: Environment,
  cwd: string = process.cwd(),
): ConfigExplanation {
  const { config, files, envFiles, settings, missing } = parseOptions(argv, env, cwd, "config");
  const parallel = settings.integer("cp.parallel");
  const excludes = settings.list("cp.exclude");
  const commandEnv = settings.environment();
  const envNames = Object.keys(commandEnv.values).sort();
  const values: Record<string, string> = {
    diskId: config.diskId === "" ? "not set (required)" : config.diskId,
    region: config.region,
    baseUrl: config.controlBaseUrl,
    s3BaseUrl: config.s3BaseUrl,
    baseImage: config.image.kind === "baseImage" ? config.image.ref : "not set",
    imageId: config.image.kind === "imageId" ? config.image.id : "not set",
    workdir: config.workdir,
    toolsDir: config.toolsDir,
    path: config.path === undefined ? "default ($PATH)" : config.path.join(", "),
    env: envNames.length === 0 ? "none" : envNames.join(", "),
    fileUid: config.fileOwner === undefined ? "not set (root)" : String(config.fileOwner.uid),
    fileGid: config.fileOwner === undefined ? "not set (root)" : String(config.fileOwner.gid),
    commandUser:
      config.commandUser === undefined
        ? "root"
        : `file-owner (${String(config.commandUser.uid)}:${String(config.commandUser.gid)})`,
    vcpuCount: String(config.vcpuCount),
    memSizeMib: String(config.memSizeMib),
    timeoutSeconds: String(config.timeoutSeconds),
    maxConcurrentExecutions: String(config.maxConcurrentExecutions),
    maxWaitSeconds: String(config.maxWaitSeconds),
    resultBytes: String(config.resultBytes),
    stateDir: config.stateDir,
    spoolDir: config.spoolDir ?? "not set (a fresh directory under the system temp directory)",
    log: config.logFile ?? "not set (off)",
    instructions: config.instructions === undefined ? "not set" : describeInstructions(config.instructions),
    "cp.parallel": String(parallel),
    "cp.exclude": excludes.length === 0 ? "none" : excludes.join(", "),
  };
  const apiKeySet = !missing.includes("ARCHIL_API_KEY");
  const keySource = settings.sources.get(API_KEY_ENV);
  const rows: ConfigRow[] = [
    {
      key: "ARCHIL_API_KEY",
      value: apiKeySet ? "set" : "not set (required)",
      source: apiKeySet && keySource !== undefined ? describeSource(API_KEY_ENV, keySource) : "-",
    },
  ];
  for (const spec of CONFIG_FILE_KEYS) {
    const source = settings.sources.get(spec.key) ?? { kind: "default" };
    const unselectedImage =
      (spec.key === "baseImage" && config.image.kind !== "baseImage") ||
      (spec.key === "imageId" && config.image.kind !== "imageId");
    rows.push({
      key: spec.key,
      value: values[spec.key] ?? "",
      source: unselectedImage ? "-" : describeSource(spec.key, source),
    });
    // Each variable gets its own row, because the files merge variable by variable.
    if (spec.key === "env")
      for (const name of envNames)
        rows.push({
          key: `env.${name}`,
          value: JSON.stringify(commandEnv.values[name]),
          source: commandEnv.sources.get(name) ?? "-",
        });
  }
  return {
    files: files.consulted,
    envFiles: envFiles.consulted,
    envFilesDisabled: envFiles.disabled,
    warnings: envFiles.warnings,
    rows,
    missing,
  };
}

/**
 * The `instructions` value as `archil-mcp config` shows it: the opening, quoted, and the length.
 *
 * @param text - The resolved instructions
 * @returns The text quoted in full when short, else its first 60 characters and an ellipsis, then the character count
 */
function describeInstructions(text: string): string {
  const opening = text.length <= 60 ? text : `${text.slice(0, 60)}…`;
  return `${JSON.stringify(opening)} (${text.length} characters)`;
}

function describeSource(key: string, source: SettingSource): string {
  switch (source.kind) {
    case "flag":
      return source.flag;
    case "env":
      return `environment ${source.variable}`;
    case "envFile":
      return source.path;
    case "file":
      return source.path;
    case "default":
      return key === "baseUrl" || key === "s3BaseUrl" ? "default (regional)" : "default";
  }
}

interface ParsedOptions {
  config: ServerConfig;
  command?: string;
  files: LoadedConfigFiles;
  envFiles: LoadedEnvFiles;
  settings: Settings;
  /** Required settings that are absent (lenient mode only). */
  missing: string[];
}

interface Sources {
  files: LoadedConfigFiles;
  envFiles: LoadedEnvFiles;
  settings: Settings;
}

/**
 * Read the config files (the explicit one, or the project and user files)
 * and the env files: `--env-file` alone, none with `--no-env-file`, or else
 * `.env.archil` and `.env` beside the explicit config file or in `cwd`.
 *
 * @param cli - Parsed command-line values keyed by long option name
 * @param env - Environment variables, consulted for the config file path
 * @param cwd - Directory searched when no explicit config file is given
 * @param envFileOptions - `--env-file` path and whether `--no-env-file` disabled env files
 * @param envFileOptions.explicit - Path given with `--env-file`, which replaces discovery
 * @param envFileOptions.disabled - True when `--no-env-file` turned env-file loading off
 * @returns The loaded config files, env files and the settings accessor over them
 * @throws {ConfigError} When both env-file options are given or a file is unreadable, unsafe or invalid
 */
function loadSources(
  cli: ReadonlyMap<string, string>,
  env: Environment,
  cwd: string,
  envFileOptions: { explicit?: string; disabled: boolean },
): Sources {
  if (envFileOptions.explicit !== undefined && envFileOptions.disabled)
    throw new ConfigError("choose one of --env-file and --no-env-file.");
  const fromCli = cli.get("--config");
  const fromEnv = nonEmpty(env[CONFIG_ENV]);
  const explicit =
    fromCli !== undefined
      ? { path: fromCli, namedBy: "--config" }
      : fromEnv !== undefined
        ? { path: fromEnv, namedBy: CONFIG_ENV }
        : undefined;
  const files = loadConfigFiles({ env, cwd, ...(explicit === undefined ? {} : { explicit }) });
  const envFiles = loadEnvFiles({
    cwd,
    directory: explicit === undefined ? cwd : dirname(resolve(cwd, explicit.path)),
    origin: explicit === undefined ? "discovered" : "config",
    disabled: envFileOptions.disabled,
    ...(envFileOptions.explicit === undefined ? {} : { explicit: envFileOptions.explicit }),
  });
  return { files, envFiles, settings: new Settings(cli, env, files.layers, cwd, envFiles.layers) };
}

function parseOptions(
  argv: readonly string[],
  env: Environment,
  cwd: string,
  mode: "server" | "shell" | "config",
): ParsedOptions {
  const cli = new Map<string, string>();
  const cliPath: string[] = [];
  for (const argument of argv) {
    if (argument === "-h" || argument === "--help") throw new HelpRequested();
    if (argument === "--version") throw new VersionRequested();
  }
  let noEnvFile = false;
  for (const argument of argv) {
    if (!argument.startsWith("--")) throw new ConfigError(`unexpected argument ${quote(argument)}.`);
    if (argument === "--no-env-file") {
      noEnvFile = true;
      continue;
    }
    const separator = argument.indexOf("=");
    const name = separator === -1 ? argument : argument.slice(0, separator);
    if (name === "--no-env-file") throw new ConfigError("--no-env-file takes no value.");
    if (!(name in OPTIONS) && name !== "--env-file" && !(mode === "shell" && name === "--command"))
      throw new ConfigError(`unknown option ${name}.`);
    if (separator === -1) throw new ConfigError(`${name} requires a value, written as ${name}=<value>.`);
    const value = argument.slice(separator + 1);
    if (value.length === 0) throw new ConfigError(`${name} requires a nonempty value.`);
    if (name === PATH_FLAG) {
      cliPath.push(value);
      continue;
    }
    if (cli.has(name)) throw new ConfigError(`${name} was given more than once.`);
    cli.set(name, value);
  }

  const lenient = mode === "config";
  const envFileFlag = cli.get("--env-file");
  const { files, envFiles, settings } = loadSources(cli, env, cwd, {
    disabled: noEnvFile,
    ...(envFileFlag === undefined ? {} : { explicit: envFileFlag }),
  });
  const connection = resolveConnection(settings, lenient, envFiles.warnings);
  const { diskId } = connection;
  const missing: string[] = [];
  if (connection.apiKey === "") missing.push("ARCHIL_API_KEY");
  if (diskId === "") missing.push("diskId");

  const image = resolveImage(settings);

  const workdirSetting = settings.get("workdir");
  const workdir = guestPath(workdirSetting?.label ?? "--workdir", workdirSetting?.value ?? WORKSPACE_ROOT);
  const toolsSetting = settings.get("toolsDir");
  const toolsLabel = toolsSetting?.label ?? "--tools-dir";
  const toolsDir = guestPath(toolsLabel, toolsSetting?.value ?? `${WORKSPACE_ROOT}/.tools`);
  if (!isWithinWorkspace(toolsDir) || toolsDir === WORKSPACE_ROOT)
    throw new ConfigError(`${toolsLabel} must be a directory inside /mnt/archil.`);
  if (toolsDir === `${WORKSPACE_ROOT}/.archil` || toolsDir.startsWith(`${WORKSPACE_ROOT}/.archil/`))
    throw new ConfigError(`${toolsLabel} must not use the reserved /mnt/archil/.archil namespace.`);

  const path = resolvePath(settings, cliPath);
  const commandEnv = resolveCommandEnv(settings);
  const commandUser = resolveCommandUser(settings, connection.fileOwner);
  const instructions = resolveInstructions(settings);

  const vcpuCount = settings.integer("vcpuCount");
  const memSizeMib = settings.integer("memSizeMib");
  const timeoutSeconds = settings.integer("timeoutSeconds");
  const maxConcurrentExecutions = settings.integer("maxConcurrentExecutions");
  const maxWaitSeconds = settings.integer("maxWaitSeconds");
  const resultBytes = settings.integer("resultBytes");

  const stateSetting = settings.get("stateDir");
  const stateName = diskId === "" ? "<disk-id>" : diskId;
  const stateDir =
    stateSetting === undefined
      ? join(stateBase(env), "archil-mcp", mode === "shell" ? `${stateName}-shell` : stateName)
      : resolve(stateSetting.base, stateSetting.value);
  const spoolSetting = settings.get("spoolDir");
  const logSetting = settings.get("log");

  const config: ServerConfig = {
    ...connection,
    image,
    workdir,
    toolsDir,
    ...(path === undefined ? {} : { path }),
    ...(Object.keys(commandEnv).length === 0 ? {} : { commandEnv }),
    ...(commandUser === undefined ? {} : { commandUser }),
    ...(instructions === undefined ? {} : { instructions }),
    vcpuCount,
    memSizeMib,
    timeoutSeconds,
    maxConcurrentExecutions,
    maxWaitSeconds,
    resultBytes,
    stateDir,
    ...(spoolSetting === undefined ? {} : { spoolDir: resolve(spoolSetting.base, spoolSetting.value) }),
    ...(logSetting === undefined ? {} : { logFile: resolve(logSetting.base, logSetting.value) }),
    limits: { ...DEFAULT_LIMITS, resultBytes },
  };
  const command = cli.get("--command");
  return {
    config,
    ...(command === undefined ? {} : { command }),
    files,
    envFiles,
    settings,
    missing,
  };
}

/**
 * The merged `env` setting, checked against the per-command limits on
 * entries and UTF-8 bytes, so the defaults alone always fit.
 *
 * @param settings - Settings accessor; records the source of `env`
 * @returns The merged variables, empty when no file sets `env`
 * @throws {ConfigError} When the merged map has more entries or bytes than one command may carry
 */
function resolveCommandEnv(settings: Settings): Readonly<Record<string, string>> {
  const { values } = settings.environment();
  const entries = Object.entries(values);
  if (entries.length > DEFAULT_LIMITS.envEntries)
    throw new ConfigError(`env sets ${entries.length} variables; the limit is ${DEFAULT_LIMITS.envEntries}.`);
  const bytes = entries.reduce(
    (total, [name, value]) => total + Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8"),
    0,
  );
  if (bytes > DEFAULT_LIMITS.envBytes)
    throw new ConfigError(
      `env holds ${bytes} UTF-8 bytes of names and values; the limit is ${DEFAULT_LIMITS.envBytes}.`,
    );
  return values;
}

/**
 * The `instructions` setting, without surrounding whitespace. Like the MCP
 * specification, it sets no length limit.
 *
 * @param settings - Settings accessor; records the source of `instructions`
 * @returns The text, or undefined when no file sets it
 * @throws {ConfigError} When the text is blank or contains NUL
 */
function resolveInstructions(settings: Settings): string | undefined {
  const setting = settings.get("instructions");
  if (setting === undefined) return undefined;
  const text = setting.value.trim();
  if (text === "") throw new ConfigError(`${setting.label} must not be blank.`);
  if (text.includes("\0")) throw new ConfigError(`${setting.label} contains NUL.`);
  return text;
}

/** The `path` entry that stands for the default PATH. */
export const PATH_PLACEHOLDER = "$PATH";
const PATH_FLAG = "--path";

/**
 * The `path` setting: every `--path` option in order, else `ARCHIL_MCP_PATH`
 * (from the environment or an env file, split on ":"), else the array from the
 * highest config file that sets it. Levels replace each other; they never merge.
 *
 * @param settings - Settings accessor; records the source of `path`
 * @param cliPath - Values of every `--path` option, in the order given
 * @returns The validated entries, or undefined when nothing sets `path`
 * @throws {ConfigError} When an entry is not an absolute directory or "$PATH", or "$PATH" repeats
 */
function resolvePath(settings: Settings, cliPath: readonly string[]): readonly string[] | undefined {
  const spec = configKey("path");
  if (cliPath.length > 0) {
    settings.sources.set(spec.key, { kind: "flag", flag: PATH_FLAG });
    return validatePath(PATH_FLAG, cliPath);
  }
  const variable = settings.variable(spec.env ?? "");
  if (variable !== undefined) {
    settings.sources.set(spec.key, variable.source);
    return validatePath(variable.label, variable.value.split(":"));
  }
  const fromFile = settings.list(spec.key);
  const source = settings.sources.get(spec.key);
  if (source?.kind !== "file") return undefined;
  return validatePath(`${spec.key} (from ${source.path})`, fromFile);
}

/**
 * Check PATH entries: each an absolute guest directory without ":" or "$", or
 * the exact placeholder "$PATH", which may appear once.
 *
 * @param label - How errors name the setting
 * @param entries - Entries in search order
 * @returns The entries, frozen
 * @throws {ConfigError} When the list is empty or an entry is invalid
 */
export function validatePath(label: string, entries: readonly string[]): readonly string[] {
  if (entries.length === 0) throw new ConfigError(`${label} must list at least one directory.`);
  let placeholders = 0;
  for (const entry of entries) {
    if (entry === PATH_PLACEHOLDER) {
      placeholders++;
      if (placeholders > 1) throw new ConfigError(`${label} may contain "${PATH_PLACEHOLDER}" only once.`);
      continue;
    }
    if (entry === "") throw new ConfigError(`${label} contains an empty entry.`);
    if (entry.includes("$"))
      throw new ConfigError(
        `${label} entry ${quote(entry)} uses "$": only the exact entry "${PATH_PLACEHOLDER}" is expanded.`,
      );
    if (entry.includes(":"))
      throw new ConfigError(`${label} entry ${quote(entry)} contains ":"; give each directory as its own entry.`);
    if (!entry.startsWith("/")) throw new ConfigError(`${label} entry ${quote(entry)} must be an absolute guest path.`);
    if ([...entry].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f))
      throw new ConfigError(`${label} entry ${quote(entry)} contains a control character.`);
  }
  return Object.freeze([...entries]);
}

/**
 * Credentials, disk and endpoints. The API key comes from the environment or
 * an env file, never from a config file. In lenient mode (the `config`
 * command) a missing key or disk ID resolves to an empty string instead of
 * failing.
 *
 * @param settings - Settings accessor used to look up and record sources
 * @param lenient - When true, missing credentials or disk ID do not throw
 * @param envFileWarnings - Env-file permission warnings to carry on the connection
 * @returns Credentials, disk identity and control and object endpoints
 * @throws {ConfigError} When a required setting is missing in strict mode or the region or endpoint is invalid
 */
function resolveConnection(settings: Settings, lenient: boolean, envFileWarnings: readonly string[]): ArchilConnection {
  // The key is trimmed, and a blank one counts as unset, so a stray
  // `ARCHIL_API_KEY=" "` in the environment cannot hide the key in an env file.
  const keySetting = settings.variable(API_KEY_ENV, true);
  const apiKey = keySetting?.value;
  settings.sources.set(API_KEY_ENV, keySetting === undefined ? { kind: "default" } : keySetting.source);
  if (apiKey === undefined && !lenient)
    throw new ConfigError(
      "ARCHIL_API_KEY is required: set it in the environment or in a .env.archil or .env file, or run archil-mcp init.",
    );

  const diskSetting = settings.get("diskId");
  if (diskSetting === undefined && !lenient)
    throw new ConfigError(
      `specify an existing disk with --disk-id, ARCHIL_DISK_ID or diskId in an archil-mcp.json file.`,
    );
  const diskId = diskSetting?.value ?? "";
  if (diskSetting !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(diskId))
    throw new ConfigError(`${diskSetting.label} must be a single identifier of letters, digits, '-' or '_'.`);

  const regionSetting = settings.get("region");
  const region = regionSetting?.value ?? "aws-us-east-1";
  const regionLabel = regionSetting?.label ?? "--region";
  const baseSetting = settings.get("baseUrl");
  const s3Setting = settings.get("s3BaseUrl");
  const baseUrlOverride = baseSetting?.value;
  const s3Override = s3Setting?.value;
  if (baseSetting !== undefined) validateServiceUrl(baseSetting.label, baseSetting.value);
  if (s3Setting !== undefined) validateServiceUrl(s3Setting.label, s3Setting.value);
  if (baseUrlOverride !== undefined && s3Override === undefined)
    throw new ConfigError("a custom control endpoint requires --s3-base-url, ARCHIL_S3_BASE_URL or s3BaseUrl.");
  if (baseUrlOverride === undefined && STORAGE_ONLY_REGIONS.has(region))
    throw new ConfigError(
      `public ${region} supports disk storage only. Select a disk in a public compute region or a compute-enabled BYOC deployment.`,
    );
  const regional = REGION_CONTROL_URLS[region];
  if (baseUrlOverride === undefined && regional === undefined)
    throw new ConfigError(
      `${regionLabel} must be one of ${Object.keys(REGION_CONTROL_URLS).join(", ")}, or supply --base-url and --s3-base-url.`,
    );
  const controlBaseUrl = stripTrailingSlash(baseUrlOverride ?? regional ?? "");
  const s3BaseUrl = stripTrailingSlash(s3Override ?? controlBaseUrl.replace(/^https:\/\/control\./u, "https://s3."));
  const fileOwner = resolveFileOwner(settings);

  return {
    apiKey: apiKey ?? "",
    ...(keySetting?.source.kind === "envFile" && apiKey !== undefined ? { apiKeyFile: keySetting.source.path } : {}),
    ...(envFileWarnings.length === 0 ? {} : { envFileWarnings }),
    diskId,
    region,
    controlBaseUrl,
    ...(baseUrlOverride === undefined ? {} : { baseUrlOverride: stripTrailingSlash(baseUrlOverride) }),
    s3BaseUrl,
    ...(fileOwner === undefined ? {} : { fileOwner }),
  };
}

/**
 * The account commands run as: root by default, or with `commandUser`
 * file-owner the file owner, so files commands create match those the file
 * tools write.
 *
 * @param settings - Settings accessor used to look up and record sources
 * @param fileOwner - The resolved `fileUid` and `fileGid`, if set
 * @returns The file owner's IDs for file-owner, or undefined for root
 * @throws {ConfigError} When the value is not root or file-owner, or file-owner is chosen without fileUid and fileGid
 */
function resolveCommandUser(settings: Settings, fileOwner: FileOwner | undefined): FileOwner | undefined {
  const setting = settings.get("commandUser");
  if (setting === undefined || setting.value === "root") return undefined;
  if (setting.value !== "file-owner")
    throw new ConfigError(`${setting.label} must be root or file-owner, not ${JSON.stringify(setting.value)}.`);
  if (fileOwner === undefined)
    throw new ConfigError(
      `${setting.label} is file-owner, which needs --file-uid and --file-gid (fileUid and fileGid) to name the account.`,
    );
  return fileOwner;
}

/**
 * The owner for files written through the object API: both IDs, or neither.
 *
 * @param settings - Settings accessor used to look up and record sources
 * @returns The configured user and group IDs, or undefined when neither is set
 * @throws {ConfigError} When only one of the two is set or a value is not an integer from 0 to 65535
 */
function resolveFileOwner(settings: Settings): FileOwner | undefined {
  const uid = settings.get("fileUid");
  const gid = settings.get("fileGid");
  if (uid === undefined && gid === undefined) return undefined;
  if (uid === undefined || gid === undefined)
    throw new ConfigError(
      `${uid?.label ?? gid?.label} needs ${uid === undefined ? "--file-uid" : "--file-gid"} as well: set both the owning user and group IDs, or neither.`,
    );
  const id = (key: string, setting: Setting): number => {
    const spec = configKey(key);
    return integer(setting.label, setting.value, 0, spec.minimum ?? 0, spec.maximum ?? 0);
  };
  return { uid: id("fileUid", uid), gid: id("fileGid", gid) };
}

/**
 * The image selection: the CLI pair, then the environment pair, then each
 * config file from highest precedence, then the default. The first level
 * that sets either selector decides; setting both at one level is an error.
 *
 * @param settings - Settings accessor used to look up and record sources
 * @returns The chosen base image or image ID
 * @throws {ConfigError} When one level sets both selectors or a value is invalid
 */
function resolveImage(settings: Settings): ImageSelection {
  const record = (source: SettingSource, chosen: "baseImage" | "imageId"): void => {
    settings.sources.set(chosen, source);
    settings.sources.set(chosen === "baseImage" ? "imageId" : "baseImage", { kind: "default" });
  };
  const cli = (flag: string): string | undefined => settings.cliValue(flag);
  const cliBase = cli("--base-image");
  const cliId = cli("--image-id");
  if (cliBase !== undefined && cliId !== undefined) throw new ConfigError("select one of --base-image and --image-id.");
  if (cliBase !== undefined) {
    record({ kind: "flag", flag: "--base-image" }, "baseImage");
    return { kind: "baseImage", ref: imageRef("--base-image", cliBase), source: "cli" };
  }
  if (cliId !== undefined) {
    record({ kind: "flag", flag: "--image-id" }, "imageId");
    return { kind: "imageId", id: imageRef("--image-id", cliId), source: "cli" };
  }
  // The real environment, then each env file, is one level: setting both selectors there is an error.
  for (const level of settings.environmentLevels()) {
    const envBase = level.get("ARCHIL_BASE_IMAGE");
    const envId = level.get("ARCHIL_IMAGE_ID");
    if (envBase !== undefined && envId !== undefined)
      throw new ConfigError(
        `select one of ARCHIL_BASE_IMAGE and ARCHIL_IMAGE_ID${level.path === undefined ? "" : ` in ${level.path}`}.`,
      );
    if (envBase !== undefined) {
      record(envBase.source, "baseImage");
      return { kind: "baseImage", ref: imageRef(envBase.label, envBase.value), source: "env" };
    }
    if (envId !== undefined) {
      record(envId.source, "imageId");
      return { kind: "imageId", id: imageRef(envId.label, envId.value), source: "env" };
    }
  }
  for (const layer of settings.layers) {
    const source: SettingSource = { kind: "file", path: layer.path, origin: layer.origin };
    const base = layer.values.get("baseImage");
    const id = layer.values.get("imageId");
    // parseConfigFile already refused a file that sets both.
    if (typeof base === "string") {
      record(source, "baseImage");
      return { kind: "baseImage", ref: imageRef(`baseImage (from ${layer.path})`, base), source: "file" };
    }
    if (typeof id === "string") {
      record(source, "imageId");
      return { kind: "imageId", id: imageRef(`imageId (from ${layer.path})`, id), source: "file" };
    }
  }
  record({ kind: "default" }, "baseImage");
  return { kind: "baseImage", ref: DEFAULT_BASE_IMAGE, source: "default" };
}

function imageRef(name: string, value: string): string {
  if (/\s/u.test(value) || value.length > 512) throw new ConfigError(`${name} must be a single image reference.`);
  return value;
}

function guestPath(name: string, value: string): string {
  if (!value.startsWith("/")) throw new ConfigError(`${name} must be an absolute POSIX guest path.`);
  if (value.includes("\0")) throw new ConfigError(`${name} must not contain NUL.`);
  const segments: string[] = [];
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") throw new ConfigError(`${name} must not contain '..' segments.`);
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/**
 * Whether a path is the workspace root or lies beneath it.
 *
 * @param path - Normalized absolute guest path
 * @returns True for the workspace root and any descendant, false for siblings that merely share the prefix
 */
export function isWithinWorkspace(path: string): boolean {
  return path === WORKSPACE_ROOT || path.startsWith(`${WORKSPACE_ROOT}/`);
}

function integer(name: string, raw: string | undefined, fallback: number, minimum: number, maximum: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/u.test(raw)) throw new ConfigError(`${name} must be an integer from ${minimum} to ${maximum}.`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum)
    throw new ConfigError(`${name} must be an integer from ${minimum} to ${maximum}.`);
  return parsed;
}

function validateServiceUrl(name: string, raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be an absolute HTTPS URL.`);
  }
  if (url.protocol !== "https:") throw new ConfigError(`${name} must be an absolute HTTPS URL.`);
  if (url.username !== "" || url.password !== "") throw new ConfigError(`${name} must not embed credentials.`);
  if (url.search !== "" || url.hash !== "") throw new ConfigError(`${name} must not contain a query or fragment.`);
}

function stateBase(env: Environment): string {
  const xdg = env.XDG_STATE_HOME;
  if (xdg !== undefined && xdg !== "" && isAbsolute(xdg)) return xdg;
  return join(homedir(), ".local", "state");
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/u, "");
}

function quote(value: string): string {
  return JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value);
}

/**
 * Default per-instance spool parent when --spool-dir is not given.
 *
 * @returns The operating system temporary directory
 */
export function defaultSpoolParent(): string {
  return tmpdir();
}

/**
 * Startup configuration: CLI options and environment variables resolved into
 * one validated, immutable configuration (configuration.md).
 *
 * Precedence is CLI option, then environment variable, then default. The two
 * image selectors form one selection: any CLI selector discards both
 * environment selectors. Every failure is a `ConfigError`, which the entry
 * point turns into exit status 2.
 */

import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Archil's public regions with both serverless execution and persistent
 * sandboxes, and their control endpoints as pinned by `disk@1.19.2`.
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
 * Interim default runtime: Debian 12 with Node.js 24, npm, Python 3 and a C
 * toolchain, pinned by its OCI index digest. It has no uv or Cargo; those
 * capabilities are reported unavailable until the curated runtime replaces it.
 */
export const DEFAULT_BASE_IMAGE =
  "node:24-bookworm@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc";

export type ToolName = "bash" | "npm" | "uv" | "cargo";
export type CapabilityState = "available" | "unavailable" | "unverified";

/** Capabilities of the default runtime, verified against the pinned digest. */
export const DEFAULT_IMAGE_CAPABILITIES: Readonly<Record<ToolName, CapabilityState>> = Object.freeze({
  bash: "available",
  npm: "available",
  uv: "unavailable",
  cargo: "unavailable",
});

export type ImageSelection =
  | { kind: "baseImage"; ref: string; source: "default" | "cli" | "env" }
  | { kind: "imageId"; id: string; source: "cli" | "env" };

export interface Limits {
  /** Completed records retained beyond pinned active ones. */
  completedRecords: number;
  retentionSeconds: number;
  commandBytes: number;
  envEntries: number;
  envBytes: number;
  outputDefaultBytes: number;
  outputMaxBytes: number;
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
  outputDefaultBytes: 32_768,
  outputMaxBytes: 65_536,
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
  shutdownGraceSeconds: 30,
  incomingMessageBytes: 8 * 1024 * 1024,
  outgoingMessageBytes: 16 * 1024 * 1024,
  continuationTokens: 4096,
});

export interface ServerConfig {
  apiKey: string;
  diskId: string;
  region: string;
  controlBaseUrl: string;
  /** Explicit control URL override; undefined uses the SDK's regional default. */
  baseUrlOverride?: string;
  s3BaseUrl: string;
  image: ImageSelection;
  workdir: string;
  toolsDir: string;
  vcpuCount: number;
  memSizeMib: number;
  timeoutSeconds: number;
  maxConcurrentExecutions: number;
  maxWaitSeconds: number;
  stateDir: string;
  spoolDir?: string;
  logFile?: string;
  limits: Limits;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}
export class HelpRequested extends Error {
  override readonly name = "HelpRequested";
}
export class VersionRequested extends Error {
  override readonly name = "VersionRequested";
}

export const USAGE = `Usage
  archil-mcp [options]
  archil-mcp shell [options]
  archil-mcp --help
  archil-mcp --version

Run an MCP server over stdio for one existing Archil disk.
The MCP client launches this process. Service-mode stdout carries JSON-RPC.
Human-readable errors and optional diagnostics go to stderr.
\`archil-mcp shell\` opens a command shell on the same disk instead; run
\`archil-mcp shell --help\` for its options.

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

  ARCHIL_API_KEY                Required in the server process environment.
                                Supply an Archil account API key.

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
  --vcpu-count=<n>              Virtual CPUs per execution (default 2, 1–32).
                                Environment ARCHIL_MCP_VCPU_COUNT.
  --mem-size-mib=<n>            Memory in MiB (default 4096, 256–65536).
                                Environment ARCHIL_MCP_MEM_SIZE_MIB.
  --timeout-seconds=<n>         Default execution deadline in seconds
                                (default 300, 1–86400).
                                Environment ARCHIL_MCP_TIMEOUT_SECONDS.

  Choose one image selector. A CLI selection replaces both environment image
  settings. With neither selector, use the pinned default image
  ${DEFAULT_BASE_IMAGE}
  (Node.js and npm; no uv or Cargo).
  Supply absolute POSIX guest paths for --workdir and --tools-dir.

Execution and local storage
  --max-concurrent-executions=<n>
                                Active executions (default 16, 1–256).
                                Starts at capacity receive CAPACITY_EXCEEDED.
                                Environment ARCHIL_MCP_MAX_CONCURRENT_EXECUTIONS.
  --max-wait-seconds=<n>        Longest wait for an observation (default 20,
                                0–20). Zero requests an immediate snapshot.
                                Environment ARCHIL_MCP_MAX_WAIT_SECONDS.
  --state-dir=<path>            Local directory for the cleanup owner and
                                orphan ledger. One live server per directory.
                                Bound to control endpoint, region and disk ID.
                                Default <state-base>/archil-mcp/<disk-id>.
                                Environment ARCHIL_MCP_STATE_DIR.
  --spool-dir=<path>            Local directory for execution output (default
                                fresh, per instance, under system temp).
                                Environment ARCHIL_MCP_SPOOL_DIR.
  --log=<path>                  Append private JSONL diagnostics (default off).
                                Environment ARCHIL_MCP_LOG.
  -h, --help                    Print this help and exit.
  --version                     Print the package version and exit.

  A CLI value overrides its environment setting. Relative local paths resolve
  from the original working directory. <state-base> uses absolute XDG_STATE_HOME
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
directory on PATH, and the disk's writes committed before the next prompt.
Nothing but the disk persists between commands, so the shell itself tracks
the working directory and exported variables.

With a terminal on stdin the shell is interactive. Otherwise it reads one
command line per input line and exits with the last status.

Shell options
  --command=<command-line>      Run one command line, then exit with its status.

  Every MCP server option and environment variable also applies; run
  \`archil-mcp --help\` for the full list. ARCHIL_API_KEY is required.
  The default state directory is <state-base>/archil-mcp/<disk-id>-shell, so a
  shell can run beside an MCP server for the same disk.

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

Exit status
  A command's own exit code; 124 when it reached its deadline; 125 when it
  could not start; 130 when you stopped following it with Ctrl-C; 1 for a
  shell or service error. Serverless commands cannot be stopped: Ctrl-C once
  explains this, twice returns to the prompt while the command finishes.

Examples
  archil-mcp shell --disk-id=dsk-abc123
  archil-mcp shell --disk-id=dsk-abc123 --command='ls -la'
  printf 'cd project\\nnpm test\\n' | archil-mcp shell --disk-id=dsk-abc123`;

interface OptionSpec {
  env?: string;
}

const OPTIONS: Readonly<Record<string, OptionSpec>> = Object.freeze({
  "--disk-id": { env: "ARCHIL_DISK_ID" },
  "--region": { env: "ARCHIL_REGION" },
  "--base-url": { env: "ARCHIL_BASE_URL" },
  "--s3-base-url": { env: "ARCHIL_S3_BASE_URL" },
  "--base-image": { env: "ARCHIL_BASE_IMAGE" },
  "--image-id": { env: "ARCHIL_IMAGE_ID" },
  "--workdir": { env: "ARCHIL_MCP_WORKDIR" },
  "--tools-dir": { env: "ARCHIL_MCP_TOOLS_DIR" },
  "--vcpu-count": { env: "ARCHIL_MCP_VCPU_COUNT" },
  "--mem-size-mib": { env: "ARCHIL_MCP_MEM_SIZE_MIB" },
  "--timeout-seconds": { env: "ARCHIL_MCP_TIMEOUT_SECONDS" },
  "--max-concurrent-executions": { env: "ARCHIL_MCP_MAX_CONCURRENT_EXECUTIONS" },
  "--max-wait-seconds": { env: "ARCHIL_MCP_MAX_WAIT_SECONDS" },
  "--state-dir": { env: "ARCHIL_MCP_STATE_DIR" },
  "--spool-dir": { env: "ARCHIL_MCP_SPOOL_DIR" },
  "--log": { env: "ARCHIL_MCP_LOG" },
});

/** Environment the parser reads; injectable for tests. */
export type Environment = Readonly<Record<string, string | undefined>>;

/**
 * Parse argv and the environment. Throws `HelpRequested` / `VersionRequested`
 * for the informational commands before any credential or option check.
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
 * gets a `-shell` suffix so a shell can run beside a server for the same disk.
 */
export function parseShellConfig(argv: readonly string[], env: Environment, cwd: string = process.cwd()): ShellConfig {
  return parseOptions(argv, env, cwd, "shell");
}

function parseOptions(
  argv: readonly string[],
  env: Environment,
  cwd: string,
  mode: "server" | "shell",
): { config: ServerConfig; command?: string } {
  const cli = new Map<string, string>();
  for (const argument of argv) {
    if (argument === "-h" || argument === "--help") throw new HelpRequested();
    if (argument === "--version") throw new VersionRequested();
  }
  for (const argument of argv) {
    if (!argument.startsWith("--")) throw new ConfigError(`unexpected argument ${quote(argument)}.`);
    const separator = argument.indexOf("=");
    const name = separator === -1 ? argument : argument.slice(0, separator);
    if (!(name in OPTIONS) && !(mode === "shell" && name === "--command"))
      throw new ConfigError(`unknown option ${name}.`);
    if (separator === -1) throw new ConfigError(`${name} requires a value, written as ${name}=<value>.`);
    if (cli.has(name)) throw new ConfigError(`${name} was given more than once.`);
    const value = argument.slice(separator + 1);
    if (value.length === 0) throw new ConfigError(`${name} requires a nonempty value.`);
    cli.set(name, value);
  }

  const value = (name: string): string | undefined => {
    const fromCli = cli.get(name);
    if (fromCli !== undefined) return fromCli;
    const variable = OPTIONS[name]?.env;
    const fromEnv = variable === undefined ? undefined : env[variable];
    return fromEnv === undefined || fromEnv === "" ? undefined : fromEnv;
  };

  const apiKey = env.ARCHIL_API_KEY;
  if (apiKey === undefined || apiKey.trim() === "")
    throw new ConfigError("ARCHIL_API_KEY is required in the server process environment.");

  const diskId = value("--disk-id");
  if (diskId === undefined) throw new ConfigError("specify an existing disk with --disk-id or ARCHIL_DISK_ID.");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(diskId))
    throw new ConfigError("--disk-id must be a single identifier of letters, digits, '-' or '_'.");

  const region = value("--region") ?? "aws-us-east-1";
  const baseUrlOverride = value("--base-url");
  const s3Override = value("--s3-base-url");
  if (baseUrlOverride !== undefined) validateServiceUrl("--base-url", baseUrlOverride);
  if (s3Override !== undefined) validateServiceUrl("--s3-base-url", s3Override);
  if (baseUrlOverride !== undefined && s3Override === undefined)
    throw new ConfigError("a custom control endpoint requires --s3-base-url or ARCHIL_S3_BASE_URL.");
  if (baseUrlOverride === undefined && STORAGE_ONLY_REGIONS.has(region))
    throw new ConfigError(
      `public ${region} supports disk storage only. Select a disk in a public compute region or a compute-enabled BYOC deployment.`,
    );
  const regional = REGION_CONTROL_URLS[region];
  if (baseUrlOverride === undefined && regional === undefined)
    throw new ConfigError(
      `--region must be one of ${Object.keys(REGION_CONTROL_URLS).join(", ")}, or supply --base-url and --s3-base-url.`,
    );
  const controlBaseUrl = stripTrailingSlash(baseUrlOverride ?? regional ?? "");
  const s3BaseUrl = stripTrailingSlash(s3Override ?? controlBaseUrl.replace(/^https:\/\/control\./u, "https://s3."));

  const image = resolveImage(cli, env);

  const workdir = guestPath("--workdir", value("--workdir") ?? WORKSPACE_ROOT);
  const toolsDir = guestPath("--tools-dir", value("--tools-dir") ?? `${WORKSPACE_ROOT}/.tools`);
  if (!isWithinWorkspace(toolsDir) || toolsDir === WORKSPACE_ROOT)
    throw new ConfigError("--tools-dir must be a directory inside /mnt/archil.");
  if (toolsDir === `${WORKSPACE_ROOT}/.archil` || toolsDir.startsWith(`${WORKSPACE_ROOT}/.archil/`))
    throw new ConfigError("--tools-dir must not use the reserved /mnt/archil/.archil namespace.");

  const vcpuCount = integer("--vcpu-count", value("--vcpu-count"), 2, 1, 32);
  const memSizeMib = integer("--mem-size-mib", value("--mem-size-mib"), 4096, 256, 65_536);
  const timeoutSeconds = integer("--timeout-seconds", value("--timeout-seconds"), 300, 1, 86_400);
  const maxConcurrentExecutions = integer(
    "--max-concurrent-executions",
    value("--max-concurrent-executions"),
    16,
    1,
    256,
  );
  const maxWaitSeconds = integer("--max-wait-seconds", value("--max-wait-seconds"), 20, 0, 20);

  const stateDirValue = value("--state-dir");
  const stateDir =
    stateDirValue === undefined
      ? join(stateBase(env), "archil-mcp", mode === "shell" ? `${diskId}-shell` : diskId)
      : resolve(cwd, stateDirValue);
  const spoolValue = value("--spool-dir");
  const logValue = cli.get("--log") ?? (env.ARCHIL_MCP_LOG === "" ? undefined : env.ARCHIL_MCP_LOG);

  const config: ServerConfig = {
    apiKey,
    diskId,
    region,
    controlBaseUrl,
    ...(baseUrlOverride === undefined ? {} : { baseUrlOverride: stripTrailingSlash(baseUrlOverride) }),
    s3BaseUrl,
    image,
    workdir,
    toolsDir,
    vcpuCount,
    memSizeMib,
    timeoutSeconds,
    maxConcurrentExecutions,
    maxWaitSeconds,
    stateDir,
    ...(spoolValue === undefined ? {} : { spoolDir: resolve(cwd, spoolValue) }),
    ...(logValue === undefined ? {} : { logFile: resolve(cwd, logValue) }),
    limits: { ...DEFAULT_LIMITS },
  };
  const command = cli.get("--command");
  return command === undefined ? { config } : { config, command };
}

function resolveImage(cli: ReadonlyMap<string, string>, env: Environment): ImageSelection {
  const cliBase = cli.get("--base-image");
  const cliId = cli.get("--image-id");
  if (cliBase !== undefined && cliId !== undefined) throw new ConfigError("select one of --base-image and --image-id.");
  if (cliBase !== undefined) return { kind: "baseImage", ref: imageRef("--base-image", cliBase), source: "cli" };
  if (cliId !== undefined) return { kind: "imageId", id: imageRef("--image-id", cliId), source: "cli" };
  const envBase = nonEmpty(env.ARCHIL_BASE_IMAGE);
  const envId = nonEmpty(env.ARCHIL_IMAGE_ID);
  if (envBase !== undefined && envId !== undefined)
    throw new ConfigError("select one of ARCHIL_BASE_IMAGE and ARCHIL_IMAGE_ID.");
  if (envBase !== undefined) return { kind: "baseImage", ref: imageRef("ARCHIL_BASE_IMAGE", envBase), source: "env" };
  if (envId !== undefined) return { kind: "imageId", id: imageRef("ARCHIL_IMAGE_ID", envId), source: "env" };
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

/** Default per-instance spool parent when --spool-dir is not given. */
export function defaultSpoolParent(): string {
  return tmpdir();
}

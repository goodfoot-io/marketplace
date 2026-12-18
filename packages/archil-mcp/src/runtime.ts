/**
 * Guest bootstrap.
 *
 * Archil runs a command string with `/bin/sh`. The launcher built here is a
 * fixed stub: it checks for Bash, cat and env, then execs
 * `bash -c 'eval "$ARCHIL_MCP_INTERNAL_BOOTSTRAP"'`. The Bash body travels in
 * the launch environment as {@link BOOTSTRAP_ENV_NAME} and the caller's source
 * as {@link SOURCE_ENV_NAME}; the body unsets both before anything else runs.
 * So no process's argument list holds the source, the working directory, the
 * tools paths or the shim names, and a `pkill -f` on any of them cannot match
 * the shells that run the command. The body:
 *
 * 1. verifies the tools directory resolves physically under /mnt/archil and
 *    creates the npm/uv/Cargo prefixes;
 * 2. exports the shared-tool defaults and the non-interactive defaults
 *    ({@link NONINTERACTIVE_ENVIRONMENT}: pagers that print, no prompts or
 *    progress bars, a UTF-8 locale when none is set, and, without a terminal,
 *    no colour);
 * 3. enters the working directory;
 * 4. runs the caller's Bash source once, in a fresh non-login Bash started
 *    with `-o pipefail` and without `-e`, with standard input closed unless
 *    input was requested. That shell reads the source from a here-string on
 *    file descriptor 3 through the image's `cat` (an inherited descriptor, so
 *    it still works after the drop to another account) and `eval`s it with
 *    fd 3 closed, which keeps `$0` (`bash`), `$LINENO` and the
 *    `bash: line N:` error prefix of `bash -c`. Only that shell receives the
 *    configured PATH (the `path` setting, with "$PATH" expanded to the
 *    default PATH of step 2) and then the caller's environment overrides,
 *    which never include PATH. The bootstrap's own report of a job a signal
 *    ended (which would quote the wrapper) is discarded; the command's own
 *    stderr is not;
 * 5. when the caller requested checkout paths on a dedicated execution, runs
 *    `archil checkout` for each path as root before the user's shell, installing
 *    the Archil CLI once when it is missing or lacks `checkout`, with one shared
 *    `checkoutWaitSeconds` budget (5 seconds by default) for conflicts; after
 *    the command it runs `archil checkin` for every acquired path, including
 *    on non-zero exits;
 * 6. when the server passed its instance ID, records the command's status
 *    and end time in the execution's exit-status file ({@link exitStatusPath})
 *    as root with the image's PATH, silently and without changing the status,
 *    before check-in;
 * 7. exits with the command's status after check-in (including non-zero
 *    exits). A check-in failure is reported behind a second sentinel and
 *    stripped from the visible output by the execution manager, which then
 *    runs the host-side delegation cleanup fallback. A serverless command's
 *    writes are committed by Archil before it reports the command finished;
 *    a dedicated sandbox's are flushed by its clean stop.
 *
 * Bootstrap failures go to stderr behind a per-execution sentinel and exit
 * before the caller's source runs, so they are never mistaken for, or
 * duplicated by, the user command.
 *
 * Caller environment overrides never reach the launcher or the bootstrap
 * body. They travel as inert `ARCHIL_MCP_INTERNAL_ENV_<NAME>` variables (the
 * `env` map returned here is the whole launch environment). Bash and `env`
 * are resolved with the image's own PATH first. The overrides are then
 * applied only to the user's shell, through `env NAME=value ...`. So a caller's
 * ENV, BASH_ENV or SHELLOPTS cannot run code in, or change, any bootstrap
 * check. PATH is refused: the `path` setting is the one way to change it.
 *
 * @summary Build the POSIX-sh launcher and Bash body that run a command inside an Archil guest
 */

import { randomBytes } from "node:crypto";
import { CHECKOUT_QUEUE_MS } from "./checkout.js";
import { WORKSPACE_ROOT } from "./config.js";
import { DomainError } from "./errors.js";
import { exitStatusPath } from "./exit-status.js";

/** Names beginning with this are reserved for the server. */
export const RESERVED_ENV_PREFIX = "ARCHIL_MCP_INTERNAL_";
/** Transport namespace for caller overrides; see the module comment. */
export const OVERRIDE_ENV_PREFIX = `${RESERVED_ENV_PREFIX}ENV_`;
/**
 * Launch-environment name that carries the caller's source to the bootstrap
 * body. It sits outside {@link OVERRIDE_ENV_PREFIX}, so it is never forwarded
 * to the user's shell, and the body unsets it before running anything.
 */
export const SOURCE_ENV_NAME = `${RESERVED_ENV_PREFIX}SOURCE`;
/**
 * Launch-environment name that carries the Bash body to the launcher's fixed
 * stub, so the body's paths stay out of every argument list. Outside
 * {@link OVERRIDE_ENV_PREFIX} and unset by the body's first line.
 */
export const BOOTSTRAP_ENV_NAME = `${RESERVED_ENV_PREFIX}BOOTSTRAP`;
/**
 * Largest Bash body the launch environment carries: below Linux's 128 KiB
 * limit on one environment string (MAX_ARG_STRLEN), with room for the name.
 */
export const BOOTSTRAP_ENV_BYTES = 100 * 1024;
/**
 * Longest the bootstrap waits for the write of a command's exit-status file.
 * A write still running then is abandoned, so a hung mount cannot hold back
 * the command's own exit.
 */
export const STATUS_WRITE_LIMIT_SECONDS = 5;
/** Why a caller override of PATH is refused; the `path` setting owns PATH. */
export const PATH_REFUSAL_REASON = "cannot set PATH, which would hide the shared tool directories.";
/** Refusal for a caller override of PATH, as an `env` argument error. */
export const PATH_OVERRIDE_REFUSAL = `env: ${PATH_REFUSAL_REASON}`;
/** What a caller can do instead of overriding PATH: change it inside the command, or have the operator configure it. */
export const PATH_OVERRIDE_RECOVERY =
  "Extend PATH inside the command (export PATH=/dir:$PATH), or ask the operator to add directories with the path setting.";

export interface BootstrapInput {
  executionId: string;
  command: string;
  cwd: string;
  envOverrides: Readonly<Record<string, string>>;
  /** Keep the command's standard input open (input requested or terminal). */
  stdinOpen: boolean;
  /** The command runs on a pseudo-terminal; colour is then left to the program. */
  terminal: boolean;
  toolsDir: string;
  /**
   * The configured `path` entries, in search order. `"$PATH"` stands for the
   * default PATH: the shared tool directories, then the image's PATH. Undefined
   * keeps the default.
   */
  path?: readonly string[];
  /**
   * Run the user's shell as this account instead of root (`commandUser`
   * file-owner). The bootstrap stays root: it makes the shared tool
   * directories, hands them to the account, then drops to it with `setpriv`
   * for the command alone.
   */
  runAs?: { uid: number; gid: number };
  /** Guest mount of the shared disk; overridable only to exercise the wrapper outside a guest. */
  mountRoot?: string;
  /** Absolute guest checkout paths to acquire as root before the command and release after it. */
  checkoutPaths?: readonly string[];
  /** Shared checkout wait budget in milliseconds; defaults to {@link CHECKOUT_QUEUE_MS}. */
  checkoutQueueMs?: number;
  /**
   * Server instance that starts the execution. When set, the bootstrap writes
   * the command's exit-status file at {@link exitStatusPath} after the
   * command; when undefined, no file is written.
   */
  serverInstanceId?: string;
}

export interface Bootstrap {
  script: string;
  /** Prefix of a bootstrap failure line on stderr. */
  sentinel: string;
  /** Prefix of a single-line guest check-in failure report on stderr. */
  cleanupSentinel: string;
  /** The complete provider environment for the launch: caller overrides under their inert transport names, the source under {@link SOURCE_ENV_NAME} and the Bash body under {@link BOOTSTRAP_ENV_NAME}. */
  env: Record<string, string>;
}

/** Manager defaults, relative to the tools directory T. */
export const TOOL_ENVIRONMENT: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["NPM_CONFIG_PREFIX", "npm"],
  ["NPM_CONFIG_CACHE", "cache/npm"],
  ["UV_TOOL_DIR", "uv/tools"],
  ["UV_TOOL_BIN_DIR", "uv/bin"],
  ["UV_PYTHON_INSTALL_DIR", "uv/python"],
  ["UV_PYTHON_BIN_DIR", "uv/python-bin"],
  ["UV_CACHE_DIR", "cache/uv"],
  ["CARGO_INSTALL_ROOT", "cargo"],
  ["COREPACK_HOME", "corepack"],
  ["YARN_GLOBAL_FOLDER", "cache/yarn"],
] as const);

const PATH_ENTRIES = ["npm/bin", "corepack/bin", "uv/bin", "uv/python-bin", "cargo/bin"] as const;

/**
 * Package managers reached through corepack shims in `corepack/bin`, so a
 * project's `packageManager` pin applies to a plain `yarn` or `pnpm` and the
 * pinned release is downloaded once into the shared COREPACK_HOME instead of
 * once per fresh environment.
 */
export const COREPACK_SHIMS = Object.freeze(["yarn", "yarnpkg", "pnpm"] as const);

/**
 * The shim for one package manager: run it through corepack when the image
 * has corepack, otherwise fall through to the next same-named program on
 * PATH, so an image without corepack behaves as if the shim were absent.
 *
 * @param name - Package manager command the shim stands in for
 * @returns POSIX sh source of the shim
 */
export function corepackShim(name: (typeof COREPACK_SHIMS)[number]): string {
  return [
    "#!/bin/sh",
    `# archil-mcp corepack shim v1: runs ${name} through corepack so packageManager pins apply.`,
    `if command -v corepack >/dev/null 2>&1; then exec corepack ${name} "$@"; fi`,
    `__amcp_self=$(dirname -- "$0")`,
    "IFS=:",
    `for __amcp_dir in $PATH; do`,
    `  [ "$__amcp_dir" = "$__amcp_self" ] && continue`,
    `  [ -x "$__amcp_dir/${name}" ] && exec "$__amcp_dir/${name}" "$@"`,
    "done",
    `echo "${name}: command not found" >&2`,
    "exit 127",
    "",
  ].join("\n");
}

/**
 * Defaults that keep commands from waiting on a person or filling output
 * with decoration: pagers print instead of paging, Git does not prompt for
 * credentials, apt and debconf do not ask questions, pip and tqdm draw no
 * progress bars, and colour is off. Exported before the command, so the
 * caller's `env` replaces any of them.
 *
 * A terminal execution keeps everything except `NO_COLOR`: its output is
 * cleaned of escape sequences before a model reads it, and an interactive
 * program may use colour to mark what is selected.
 */
export const NONINTERACTIVE_ENVIRONMENT: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["PAGER", "cat"],
  ["GIT_PAGER", "cat"],
  ["GH_PAGER", "cat"],
  ["MANPAGER", "cat"],
  ["GIT_TERMINAL_PROMPT", "0"],
  ["DEBIAN_FRONTEND", "noninteractive"],
  ["PIP_PROGRESS_BAR", "off"],
  ["TQDM_DISABLE", "1"],
  ["NO_COLOR", "1"],
  ["COREPACK_ENABLE_DOWNLOAD_PROMPT", "0"],
  ["COREPACK_ENABLE_AUTO_PIN", "0"],
] as const);

/** Locale exported only when the image sets no LANG, so text tools handle UTF-8. */
export const DEFAULT_LANG = "C.UTF-8";

/**
 * The shared tool directories the bootstrap puts on PATH, as guest paths.
 *
 * @param toolsDir - Guest path of the tools directory
 * @returns One guest directory per PATH entry, in PATH order
 */
export function toolPathDirectories(toolsDir: string): string[] {
  return PATH_ENTRIES.map((entry) => `${toolsDir}/${entry}`);
}

/**
 * Build the launcher script and launch environment for one execution. The
 * launcher is a fixed `sh` stub that execs Bash; the Bash body and the
 * command travel in the launch environment and are never re-parsed by sh.
 *
 * @param input - Execution identity, command, working directory, environment overrides and tools directory
 * @param nonce - Unguessable token in the sentinels; random by default, fixed in tests
 * @returns The script, failure sentinel and the full provider environment
 * @throws {DomainError} INVALID_ARGUMENT when an override name is not a valid variable name, uses the reserved prefix or is PATH
 */
export function buildBootstrap(input: BootstrapInput, nonce: string = randomBytes(16).toString("hex")): Bootstrap {
  const sentinel = `__ARCHIL_MCP_BOOTSTRAP_${nonce}__`;
  const cleanupSentinel = `__ARCHIL_MCP_CLEANUP_${nonce}__`;
  const tools = input.toolsDir;
  const mount = input.mountRoot ?? WORKSPACE_ROOT;
  const checkoutPaths = input.checkoutPaths ?? [];
  const checkoutQueueMs = Math.max(1, Math.floor(input.checkoutQueueMs ?? CHECKOUT_QUEUE_MS));

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.envOverrides)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
      throw new DomainError(
        "INVALID_ARGUMENT",
        `The environment name ${JSON.stringify(name)} is not a valid variable name.`,
      );
    if (name.startsWith(RESERVED_ENV_PREFIX))
      throw new DomainError("INVALID_ARGUMENT", `Environment names beginning ${RESERVED_ENV_PREFIX} are reserved.`);
    if (name === "PATH")
      throw new DomainError("INVALID_ARGUMENT", PATH_OVERRIDE_REFUSAL, { recovery: PATH_OVERRIDE_RECOVERY });
    env[`${OVERRIDE_ENV_PREFIX}${name}`] = value;
  }
  env[SOURCE_ENV_NAME] = input.command;

  // Defaults apply in the trusted bootstrap shell; caller overrides replace them in the user's shell only.
  const exports = TOOL_ENVIRONMENT.map(([name, relative]) => `export ${name}=${shellQuote(`${tools}/${relative}`)}`);
  const pathEntries = PATH_ENTRIES.map((entry) => `${tools}/${entry}`).join(":");
  exports.push(`export PATH=${shellQuote(pathEntries)}"\${PATH:+:$PATH}"`);
  for (const [name, value] of NONINTERACTIVE_ENVIRONMENT)
    if (!(input.terminal && name === "NO_COLOR")) exports.push(`export ${name}=${shellQuote(value)}`);
  exports.push(`[ -n "\${LANG:-}" ] || export LANG=${shellQuote(DEFAULT_LANG)}`);
  const directories = [...TOOL_ENVIRONMENT.map(([, relative]) => relative), ...PATH_ENTRIES]
    .map((relative) => shellQuote(`${tools}/${relative}`))
    .join(" ");
  const redirect = input.stdinOpen ? "" : " </dev/null";
  // The bootstrap shell keeps the image's PATH for its own utilities; only the user's shell gets the configured one.
  const userPath =
    input.path === undefined
      ? []
      : [`__amcp_path=${input.path.map((entry) => (entry === "$PATH" ? '"$PATH"' : shellQuote(entry))).join(":")}`];
  const pathArgument = input.path === undefined ? "" : ' PATH="$__amcp_path"';
  const runAs = input.runAs === undefined ? null : accountSwitch(input.runAs, tools);

  const body = [
    // eval has already expanded the body, so it can leave the environment before anything inherits it.
    `unset ${BOOTSTRAP_ENV_NAME}`,
    `__amcp_fail() { printf '%s %s\\n' ${shellQuote(sentinel)} "$1" >&2; exit 125; }`,
    // Take the source out of the environment before any tool, shim or the user's shell could inherit it.
    `[ -n "\${${SOURCE_ENV_NAME}:-}" ] || __amcp_fail "the command source is missing or empty in the launch environment"`,
    `__amcp_source=$${SOURCE_ENV_NAME}`,
    `unset ${SOURCE_ENV_NAME}`,
    // Resolve the utilities that launch the user shell and read the command from the image's own PATH.
    `__amcp_system_path=$PATH`,
    `__amcp_bash=$(command -v bash) && __amcp_envbin=$(command -v env) && __amcp_cat=$(command -v cat) || __amcp_fail "cannot resolve bash, env and cat"`,
    `__amcp_tools=${shellQuote(tools)}`,
    `mkdir -p -- "$__amcp_tools" 2>/dev/null || __amcp_fail "cannot create the tools directory $__amcp_tools"`,
    `__amcp_real=$(cd -P -- "$__amcp_tools" 2>/dev/null && pwd -P) || __amcp_fail "cannot resolve the tools directory $__amcp_tools"`,
    `case "$__amcp_real/" in ${caseLiteral(mount)}/?*) ;; *) __amcp_fail ${shellQuote(`the tools directory ${tools} resolves outside ${mount}`)};; esac`,
    `mkdir -p -- ${directories} 2>/dev/null || __amcp_fail "cannot create the shared tool directories under $__amcp_tools"`,
    ...shimInstall(tools),
    ...(runAs?.prepare ?? []),
    `cd -- ${shellQuote(input.cwd)} 2>/dev/null || __amcp_fail ${shellQuote(`the working directory ${input.cwd} does not exist or is not accessible`)}`,
    // Root checkout runs with the image's PATH, before the shared tool directories enter PATH for the user shell.
    ...(checkoutPaths.length === 0 ? [] : checkoutPhase(checkoutPaths, sentinel, cleanupSentinel, checkoutQueueMs)),
    ...exports,
    ...userPath,
    // The user's shell reads the source from an inherited fd 3 through the image's cat: reopening
    // /dev/fd/3 would fail once setpriv has dropped root, and the source stays out of every argv.
    `__amcp_reader="eval \\"\\$($(printf %q "$__amcp_cat") <&3)\\" 3<&-"`,
    // fd 4 keeps the real stderr for the user's shell; the bootstrap's own job reports go to /dev/null.
    `exec 4>&2`,
    // The user's shell alone receives the caller's overrides; the bootstrap shell never holds them.
    `{ (`,
    `  __amcp_args=()`,
    `  for __amcp_name in $(compgen -e); do`,
    `    case "$__amcp_name" in ${OVERRIDE_ENV_PREFIX}?*)`,
    `      __amcp_args+=("\${__amcp_name#${OVERRIDE_ENV_PREFIX}}=\${!__amcp_name}")`,
    `      unset "$__amcp_name";;`,
    `    esac`,
    `  done`,
    `  exec ${runAs?.launch ?? ""}"$__amcp_envbin"${runAs?.environment ?? ""}${pathArgument} "\${__amcp_args[@]}" "$__amcp_bash" --noprofile --norc -o pipefail -c "$__amcp_reader" bash 3<<<"$__amcp_source"`,
    `)${redirect} 2>&4 4>&-; } 2>/dev/null`,
    ...(checkoutPaths.length === 0 && input.serverInstanceId === undefined
      ? [`exit $?`]
      : [
          `__amcp_status=$?`,
          `exec 4>&-`,
          // The root steps after the user command use the image PATH, never the writable shared tool directories.
          `PATH=$__amcp_system_path`,
          ...(input.serverInstanceId === undefined
            ? []
            : statusWrite(tools, input.serverInstanceId, input.executionId)),
          ...(checkoutPaths.length === 0
            ? []
            : [
                `__amcp_checkin_acquired`,
                `if [ -n "$__amcp_cleanup_message" ]; then printf '%s %s\\n' ${shellQuote(cleanupSentinel)} "$__amcp_cleanup_message" >&2; fi`,
              ]),
          `exit "$__amcp_status"`,
        ]),
  ].join("\n");

  env[BOOTSTRAP_ENV_NAME] = body;
  // A fixed stub: the only per-execution text in any argument list is the failure sentinel.
  const script = [
    `if ! command -v bash >/dev/null 2>&1 || ! command -v cat >/dev/null 2>&1 || ! command -v env >/dev/null 2>&1; then printf '%s %s\\n' ${shellQuote(sentinel)} 'the selected image must provide bash, cat and env' >&2; exit 127; fi`,
    `if [ -z "\${${BOOTSTRAP_ENV_NAME}:-}" ]; then printf '%s %s\\n' ${shellQuote(sentinel)} 'the bootstrap is missing from the launch environment' >&2; exit 125; fi`,
    `exec bash --noprofile --norc -c 'eval "$${BOOTSTRAP_ENV_NAME}"' archil-mcp`,
  ].join("\n");

  return { script, sentinel, cleanupSentinel, env };
}

/**
 * The lines that record the command's exit status in its exit-status file,
 * as `"<code> <endEpochSeconds>\n"`, or `"<code>\n"` when the guest has
 * neither Bash's EPOCHSECONDS nor `date`. The file is written to a temporary
 * name and renamed into place, so a reader sees a whole record or nothing.
 *
 * The write is best-effort and silent: every output goes to /dev/null, a
 * failure leaves no file, and `__amcp_status` is only read. Because the
 * bootstrap is root and the user's command may not be, the write walks down
 * from the tools directory one directory at a time: each step must be a real
 * directory owned by the bootstrap's account (created with mode 755 when
 * missing), and the walk changes into it and checks that the physical working
 * directory is where that directory should be. The temporary file and the
 * rename then use names relative to the directory the walk is in, so a link
 * planted or swapped in after a check cannot redirect them; the temporary
 * file is created exclusively, and the final name must be neither a link nor
 * a directory.
 *
 * The write runs as a background job whose only output is a pipe into a
 * `read` that waits at most {@link STATUS_WRITE_LIMIT_SECONDS} for the pipe
 * to close: on a hung mount the writer is abandoned, and the command's exit
 * code and output are reported as they are. The job is started by the
 * pipeline's first element, which exits at once, so the pipeline never waits
 * for the writer itself; and unlike a process substitution, a pipe needs no
 * `/dev/fd`, which an image without `/proc` lacks.
 *
 * @param tools - Guest path of the tools directory
 * @param instanceId - Server instance whose directory holds the file
 * @param executionId - Execution the file is named after
 * @returns Bash lines for the bootstrap body, run after `__amcp_status` is captured
 */
function statusWrite(tools: string, instanceId: string, executionId: string): string[] {
  const file = exitStatusPath(tools, instanceId, executionId);
  const relative = file.slice(tools.replace(/\/+$/u, "").length + 1).split("/");
  const name = relative.pop() ?? executionId;
  const target = shellQuote(name);
  const scratch = shellQuote(`.${name}.tmp`);
  // Run by a fresh Bash, with the status and end time as $1 and $2.
  const writer = [
    `cd -P -- ${shellQuote(tools)} >/dev/null || exit`,
    `for dir in ${relative.map(shellQuote).join(" ")}; do`,
    `  [ ! -L "$dir" ] || exit`,
    `  [ -d "$dir" ] || mkdir -m 755 -- "$dir" >/dev/null || exit`,
    `  parent=\${PWD%/}`,
    `  cd -P -- "$dir" >/dev/null && [ "$PWD" = "$parent/$dir" ] && [ -O . ] || exit`,
    `done`,
    `rm -f -- ${scratch} >/dev/null`,
    `if (set -C; printf '%s\\n' "$1\${2:+ $2}" > ${scratch}) && [ ! -L ${target} ] && [ ! -d ${target} ] && mv -f -- ${scratch} ${target} >/dev/null; then :; else rm -f -- ${scratch} >/dev/null; fi`,
  ].join("\n");
  return [
    `{`,
    `  __amcp_end=\${EPOCHSECONDS:-}`,
    `  [ -n "$__amcp_end" ] || __amcp_end=$(date +%s)`,
    `  case "$__amcp_end" in ''|*[!0-9]*) __amcp_end="";; esac`,
    // The writer's only tie to this shell is the pipe into read: its stdin and stderr are /dev/null, and the exec
    // closes the saved output descriptors, so an abandoned writer holds neither the command's output nor its exit.
    // The writer's text travels in its environment, so the file's path stays out of every argument list.
    `  { __amcp_writer=${shellQuote(writer)} "$__amcp_bash" --noprofile --norc -c 'eval "$__amcp_writer"' archil-mcp "$__amcp_status" "$__amcp_end" </dev/null 2>/dev/null & } | read -r -t ${STATUS_WRITE_LIMIT_SECONDS} __amcp_written`,
    `} </dev/null >/dev/null 2>&1`,
  ];
}

/**
 * Lines that write any missing corepack shim. Each shim is written to a
 * private temporary name and renamed into place, so concurrent environments
 * never expose a partial file; a failure leaves the shim absent and is not
 * fatal, because the image's own programs then remain on PATH.
 *
 * @param tools - Guest path of the tools directory
 * @returns Bash lines for the bootstrap body
 */
function shimInstall(tools: string): string[] {
  return COREPACK_SHIMS.map((name) => {
    const target = shellQuote(`${tools}/corepack/bin/${name}`);
    return `[ -x ${target} ] || { printf %s ${shellQuote(corepackShim(name))} > ${target}.$$ && chmod 755 ${target}.$$ && mv -f ${target}.$$ ${target}; } 2>/dev/null || rm -f ${target}.$$ 2>/dev/null`;
  });
}

/**
 * The root checkout phase: acquire every path before the user's shell and
 * check the acquired paths in when acquisition fails. A check-in failure is
 * buffered until the failure line or the end of the command prints it.
 *
 * @param paths - Canonical absolute guest paths to check out
 * @param sentinel - Bootstrap failure line prefix
 * @param cleanupSentinel - Check-in failure marker prefix
 * @param queueMs - Shared conflict wait budget across all paths
 * @returns Bash lines that define the checkout helpers, acquire every path and fail closed on error
 */
function checkoutPhase(paths: readonly string[], sentinel: string, cleanupSentinel: string, queueMs: number): string[] {
  const quotedPaths = paths.map(shellQuote).join(" ");
  return [
    `__amcp_checkout_paths=(${quotedPaths})`,
    `__amcp_archil=""`,
    `__amcp_install_tried=0`,
    `__amcp_install_output=""`,
    `__amcp_deadline_ms=0`,
    `__amcp_backoff=200`,
    `__amcp_last_out=""`,
    `__amcp_last_status=0`,
    `__amcp_kind=other`,
    `__amcp_remaining=0`,
    `__amcp_sleep_ms=0`,
    `__amcp_cleanup_message=""`,
    `__amcp_acquired=()`,
    `__amcp_short() { local text=$1; text=\${text//$'\r'/ }; text=\${text//$'\n'/ }; printf '%s' "\${text:0:400}"; }`,
    `__amcp_in_system_path() { local name=$1 rest=$__amcp_system_path dir; while [ -n "$rest" ]; do dir=\${rest%%:*}; if [ "$rest" = "$dir" ]; then rest=""; else rest=\${rest#*:}; fi; if [ -n "$dir" ] && [ "\${dir#/}" != "$dir" ] && [ -x "$dir/$name" ] && [ ! -d "$dir/$name" ]; then printf '%s' "$dir/$name"; return 0; fi; done; return 1; }`,
    `__amcp_sleep=$(__amcp_in_system_path sleep) || __amcp_sleep=""`,
    `__amcp_now_ms() { if [ -n "\${EPOCHREALTIME:-}" ]; then local t=\${EPOCHREALTIME//[!0-9]/}; printf '%s' $((t / 1000)); else printf '%s' $((SECONDS * 1000)); fi; }`,
    `__amcp_resolve_archil() { local found; found=$(__amcp_in_system_path archil) || found=""; if [ -z "$found" ] && [ -x /usr/bin/archil ]; then found=/usr/bin/archil; fi; if [ -z "$found" ] && [ -x /usr/local/bin/archil ]; then found=/usr/local/bin/archil; fi; if [ -z "$found" ] && [ -x /opt/archil/archil-client ]; then found=/opt/archil/archil-client; fi; __amcp_archil=$found; }`,
    `__amcp_install_cli() { local script out status curl sh; curl=$(__amcp_in_system_path curl) || curl=""; if [ -z "$curl" ]; then __amcp_install_output="curl is not installed"; return 1; fi; sh=$(__amcp_in_system_path sh) || sh=""; [ -n "$sh" ] || sh=/bin/sh; script=$("$curl" -s https://archil.com/install 2>&1); status=$?; if [ "$status" -ne 0 ] || [ -z "$script" ]; then __amcp_install_output=$script; [ -n "$script" ] || __amcp_install_output="curl exited $status"; return 1; fi; out=$(printf '%s' "$script" | "$sh" 2>&1); status=$?; __amcp_install_output=$out; [ "$status" -eq 0 ]; }`,
    `__amcp_install_and_refresh() { local previous=$__amcp_archil candidate; if ! __amcp_install_cli; then return 1; fi; hash -r 2>/dev/null || true; __amcp_resolve_archil; if [ -z "$__amcp_archil" ] || [ "$__amcp_archil" = "$previous" ]; then for candidate in /usr/bin/archil /usr/local/bin/archil /opt/archil/archil-client; do if [ -x "$candidate" ] && [ "$candidate" != "$previous" ]; then __amcp_archil=$candidate; break; fi; done; fi; return 0; }`,
    `__amcp_try_checkout() { __amcp_last_out=$("$__amcp_archil" --quiet checkout "$1" 2>&1); __amcp_last_status=$?; }`,
    `__amcp_classify_failure() { local low=\${1,,}; if [[ $low == *"does not exist"* || $low == *"no such file or directory"* ]]; then __amcp_kind=missing; elif [[ $low == *"permission denied"* || $low == *"not permitted"* || $low == *"operation not permitted"* || $low == *"authentication"* || $low == *"unauthorized"* || $low == *"access denied"* ]]; then __amcp_kind=permission; elif [[ $low == *"delegation"* ]]; then __amcp_kind=conflict; elif [[ $low == *"isn't installed"* || $low == *"not installed"* || $low == *"not supported"* || $low == *"unsupported"* || $low == *"unrecognized subcommand"* || $low == *"unknown subcommand"* || $low == *"unknown command"* || $low == *"unexpected argument"* || $low == *"invalid subcommand"* || $low == *"no such command"* || $low == *"command not found"* || $low == *": not found"* ]]; then __amcp_kind=unsupported; else __amcp_kind=other; fi; }`,
    `__amcp_checkin_acquired() { local path out status failure=""; for path in "\${__amcp_acquired[@]}"; do out=$("$__amcp_archil" --quiet checkin "$path" 2>&1); status=$?; if [ "$status" -ne 0 ]; then out=$(__amcp_short "$out"); [ -n "$out" ] || out="exit status $status"; if [ -z "$failure" ]; then failure="checkin $path failed: $out"; else failure="$failure; checkin $path failed: $out"; fi; fi; done; __amcp_acquired=(); __amcp_cleanup_message=$(__amcp_short "$failure"); }`,
    `__amcp_fail_checkout() { __amcp_checkin_acquired; printf '%s [%s] %s\\n' ${shellQuote(sentinel)} "$1" "$(__amcp_short "$2")" >&2; if [ -n "$__amcp_cleanup_message" ]; then printf '%s %s\\n' ${shellQuote(cleanupSentinel)} "$__amcp_cleanup_message" >&2; fi; exit 125; }`,
    `__amcp_resolve_archil`,
    `for __amcp_path in "\${__amcp_checkout_paths[@]}"; do`,
    `  while :; do`,
    `    if [ -z "$__amcp_archil" ]; then`,
    `      if [ "$__amcp_install_tried" = 0 ]; then`,
    `        __amcp_install_tried=1`,
    `        if ! __amcp_install_and_refresh; then __amcp_fail_checkout BOOTSTRAP_FAILED "installing the Archil CLI failed: $(__amcp_short "$__amcp_install_output")"; fi`,
    `        if [ -z "$__amcp_archil" ]; then __amcp_fail_checkout BOOTSTRAP_FAILED "the Archil CLI installer did not provide archil checkout"; fi`,
    `        continue`,
    `      fi`,
    `      __amcp_fail_checkout BOOTSTRAP_FAILED "archil checkout is not available"`,
    `    fi`,
    `    if [ "$__amcp_deadline_ms" -eq 0 ]; then __amcp_deadline_ms=$(( $(__amcp_now_ms) + ${String(queueMs)} )); fi`,
    `    __amcp_try_checkout "$__amcp_path"`,
    `    if [ "$__amcp_last_status" -eq 0 ]; then __amcp_acquired+=("$__amcp_path"); break; fi`,
    `    if [ "$__amcp_last_status" -eq 127 ]; then __amcp_kind=unsupported; else __amcp_classify_failure "$__amcp_last_out"; fi`,
    `    case "$__amcp_kind" in`,
    `      missing) __amcp_fail_checkout NOT_FOUND "checkout $__amcp_path failed: $(__amcp_short "$__amcp_last_out")" ;;`,
    `      permission) __amcp_fail_checkout BOOTSTRAP_FAILED "checkout $__amcp_path failed: $(__amcp_short "$__amcp_last_out")" ;;`,
    `      conflict)`,
    `        __amcp_remaining=$(( __amcp_deadline_ms - $(__amcp_now_ms) ))`,
    `        if [ "$__amcp_remaining" -le 0 ]; then __amcp_fail_checkout DELEGATION_CONFLICT "checkout $__amcp_path timed out waiting for the current holder: $(__amcp_short "$__amcp_last_out")"; fi`,
    `        __amcp_sleep_ms=$__amcp_backoff`,
    `        if [ "$__amcp_sleep_ms" -gt "$__amcp_remaining" ]; then __amcp_sleep_ms=$__amcp_remaining; fi`,
    `        if [ -z "$__amcp_sleep" ]; then __amcp_fail_checkout BOOTSTRAP_FAILED "cannot wait for checkout: sleep is not installed"; fi`,
    `        "$__amcp_sleep" "$(printf '%d.%03d' $((__amcp_sleep_ms / 1000)) $((__amcp_sleep_ms % 1000)))" 2>/dev/null || true`,
    `        __amcp_backoff=$(( __amcp_backoff * 2 ))`,
    `        if [ "$__amcp_backoff" -gt 1000 ]; then __amcp_backoff=1000; fi`,
    `        ;;`,
    `      unsupported)`,
    `        if [ "$__amcp_install_tried" = 0 ]; then`,
    `          __amcp_install_tried=1`,
    `          if ! __amcp_install_and_refresh; then __amcp_fail_checkout BOOTSTRAP_FAILED "installing the Archil CLI failed: $(__amcp_short "$__amcp_install_output")"; fi`,
    `          if [ -z "$__amcp_archil" ]; then __amcp_fail_checkout BOOTSTRAP_FAILED "the Archil CLI installer did not provide archil checkout"; fi`,
    `          continue`,
    `        fi`,
    `        __amcp_fail_checkout BOOTSTRAP_FAILED "archil checkout is not supported: $(__amcp_short "$__amcp_last_out")" ;;`,
    `      *) __amcp_fail_checkout BOOTSTRAP_FAILED "checkout $__amcp_path failed: $(__amcp_short "$__amcp_last_out")" ;;`,
    `    esac`,
    `  done`,
    `done`,
  ];
}

/**
 * The bootstrap lines and launch prefix that run the user's shell as another
 * account. The account is looked up in the image's /etc/passwd the way
 * Archil's own `user` option does: with an entry, HOME, USER and LOGNAME come
 * from it and its supplementary groups apply; without one, HOME is / and USER
 * and LOGNAME are unset. Any of them can still be replaced by `env`. The
 * shared tool directories (not their contents) are handed to the account so
 * it can install shared tools and use their caches. Every failure is a
 * bootstrap failure: the command never runs as root instead.
 *
 * @param account - User and group IDs to run as
 * @param account.uid - User ID
 * @param account.gid - Group ID
 * @param tools - The shared tools directory
 * @returns Bootstrap lines to run after the tool directories exist, the `setpriv` launch prefix and the account's environment arguments for `env`
 */
function accountSwitch(
  account: { uid: number; gid: number },
  tools: string,
): { prepare: string[]; launch: string; environment: string } {
  const ids = `${String(account.uid)}:${String(account.gid)}`;
  const owned = [...new Set([...TOOL_ENVIRONMENT.map(([, relative]) => relative), ...PATH_ENTRIES])]
    .flatMap((relative) => {
      const parts = relative.split("/");
      return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
    })
    .filter((relative, index, all) => all.indexOf(relative) === index)
    .map((relative) => shellQuote(`${tools}/${relative}`))
    .join(" ");
  return {
    prepare: [
      `[ "$(id -u)" = 0 ] || __amcp_fail ${shellQuote(`running commands as ${ids} needs an image that starts commands as root`)}`,
      `__amcp_setpriv=$(command -v setpriv) || __amcp_fail ${shellQuote(`running commands as ${ids} needs setpriv in the image`)}`,
      `chown -- ${ids} ${owned} 2>/dev/null || __amcp_fail ${shellQuote(`cannot give the shared tool directories to ${ids}`)}`,
      `__amcp_login= __amcp_home=/`,
      `if [ -r /etc/passwd ]; then`,
      `  while IFS=: read -r __amcp_n __amcp_p __amcp_u __amcp_g __amcp_c __amcp_h __amcp_s; do`,
      `    if [ "$__amcp_u" = ${String(account.uid)} ]; then __amcp_login=$__amcp_n __amcp_home=$__amcp_h; break; fi`,
      `  done < /etc/passwd`,
      `fi`,
      `if [ -n "$__amcp_login" ]; then`,
      `  __amcp_groups=--init-groups __amcp_account=(USER="$__amcp_login" LOGNAME="$__amcp_login" HOME="$__amcp_home")`,
      `else`,
      `  __amcp_groups=--clear-groups __amcp_account=(-u USER -u LOGNAME HOME=/)`,
      `fi`,
    ],
    launch: `"$__amcp_setpriv" --reuid=${String(account.uid)} --regid=${String(account.gid)} "$__amcp_groups" -- `,
    environment: ` "\${__amcp_account[@]}"`,
  };
}

/**
 * A path as a quoted `case` pattern prefix (glob characters matched literally).
 *
 * @param path - Guest path to embed in a `case` pattern
 * @returns The path as a single-quoted shell word
 */
function caseLiteral(path: string): string {
  return shellQuote(path);
}

/**
 * Quote a string as one POSIX shell word.
 *
 * @param value - Arbitrary text, including quotes and whitespace
 * @returns Single-quoted word that the shell expands back to `value` exactly
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

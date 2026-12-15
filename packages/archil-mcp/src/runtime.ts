/**
 * Guest bootstrap.
 *
 * Archil runs a command string with `/bin/sh`. The launcher built here checks
 * for Bash, then execs it with a body embedded through quoted here-documents
 * whose delimiters carry an unguessable nonce, so the caller's source needs no
 * escaping and is never re-parsed by sh. The body:
 *
 * 1. verifies the tools directory resolves physically under /mnt/archil and
 *    creates the npm/uv/Cargo prefixes;
 * 2. exports the shared-tool defaults and the non-interactive defaults
 *    ({@link NONINTERACTIVE_ENVIRONMENT}: pagers that print, no prompts or
 *    progress bars, a UTF-8 locale when none is set, and, without a terminal,
 *    no colour);
 * 3. enters the working directory;
 * 4. runs the caller's Bash source once, in a fresh non-login Bash, with
 *    standard input closed unless input was requested. Only that shell
 *    receives the configured PATH (the `path` setting, with "$PATH" expanded
 *    to the default PATH of step 2) and then the caller's environment
 *    overrides, so a caller's PATH still wins;
 * 5. exits with the command's status. Nothing runs after the command: a
 *    serverless command's writes are committed by Archil before it reports
 *    the command finished, and a dedicated sandbox's by its clean stop.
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
 * PATH, ENV, BASH_ENV or SHELLOPTS cannot run code in, or change, any
 * bootstrap check.
 *
 * @summary Build the POSIX-sh launcher and Bash body that run a command inside an Archil guest
 */

import { randomBytes } from "node:crypto";
import { WORKSPACE_ROOT } from "./config.js";
import { DomainError } from "./errors.js";

/** Names beginning with this are reserved for the server. */
export const RESERVED_ENV_PREFIX = "ARCHIL_MCP_INTERNAL_";
/** Transport namespace for caller overrides; see the module comment. */
export const OVERRIDE_ENV_PREFIX = `${RESERVED_ENV_PREFIX}ENV_`;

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
}

export interface Bootstrap {
  script: string;
  /** Prefix of a bootstrap failure line on stderr. */
  sentinel: string;
  /** The complete provider environment for the launch: caller overrides under their inert transport names. */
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
] as const);

const PATH_ENTRIES = ["npm/bin", "uv/bin", "uv/python-bin", "cargo/bin"] as const;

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
 * launcher is plain `sh` until it execs Bash; the caller's command is embedded
 * through nonce-delimited here-documents and never re-parsed by sh.
 *
 * @param input - Execution identity, command, working directory, environment overrides and tools directory
 * @param nonce - Unguessable token in the here-document delimiters and sentinel; random by default, fixed in tests
 * @returns The script, failure sentinel and the full provider environment
 * @throws {DomainError} INVALID_ARGUMENT when an override name is not a valid variable name or uses the reserved prefix
 */
export function buildBootstrap(input: BootstrapInput, nonce: string = randomBytes(16).toString("hex")): Bootstrap {
  const sentinel = `__ARCHIL_MCP_BOOTSTRAP_${nonce}__`;
  const outer = `__ARCHIL_MCP_OUTER_${nonce}`;
  const source = `__ARCHIL_MCP_SOURCE_${nonce}`;
  const tools = input.toolsDir;
  const mount = input.mountRoot ?? WORKSPACE_ROOT;

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.envOverrides)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
      throw new DomainError(
        "INVALID_ARGUMENT",
        `The environment name ${JSON.stringify(name)} is not a valid variable name.`,
      );
    if (name.startsWith(RESERVED_ENV_PREFIX))
      throw new DomainError("INVALID_ARGUMENT", `Environment names beginning ${RESERVED_ENV_PREFIX} are reserved.`);
    env[`${OVERRIDE_ENV_PREFIX}${name}`] = value;
  }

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
  // The bootstrap shell keeps the default PATH for its own utilities; only the user's shell gets the configured one.
  const userPath =
    input.path === undefined
      ? []
      : [`__amcp_path=${input.path.map((entry) => (entry === "$PATH" ? '"$PATH"' : shellQuote(entry))).join(":")}`];
  const pathArgument = input.path === undefined ? "" : ' PATH="$__amcp_path"';
  const runAs = input.runAs === undefined ? null : accountSwitch(input.runAs, tools);

  const body = [
    `__amcp_fail() { printf '%s %s\\n' ${shellQuote(sentinel)} "$1" >&2; exit 125; }`,
    // Resolve the utilities that launch the user shell from the image's own PATH.
    `__amcp_bash=$(command -v bash) && __amcp_envbin=$(command -v env) || __amcp_fail "cannot resolve bash and env"`,
    `__amcp_tools=${shellQuote(tools)}`,
    `mkdir -p -- "$__amcp_tools" 2>/dev/null || __amcp_fail "cannot create the tools directory $__amcp_tools"`,
    `__amcp_real=$(cd -P -- "$__amcp_tools" 2>/dev/null && pwd -P) || __amcp_fail "cannot resolve the tools directory $__amcp_tools"`,
    `case "$__amcp_real/" in ${caseLiteral(mount)}/?*) ;; *) __amcp_fail ${shellQuote(`the tools directory ${tools} resolves outside ${mount}`)};; esac`,
    `mkdir -p -- ${directories} 2>/dev/null || __amcp_fail "cannot create the shared tool directories under $__amcp_tools"`,
    ...(runAs?.prepare ?? []),
    ...exports,
    ...userPath,
    `cd -- ${shellQuote(input.cwd)} 2>/dev/null || __amcp_fail ${shellQuote(`the working directory ${input.cwd} does not exist or is not accessible`)}`,
    `__amcp_source=$(cat <<'${source}'`,
    input.command,
    source,
    `)`,
    // The user's shell alone receives the caller's overrides; the bootstrap shell never holds them.
    `(`,
    `  __amcp_args=()`,
    `  for __amcp_name in $(compgen -e); do`,
    `    case "$__amcp_name" in ${OVERRIDE_ENV_PREFIX}?*)`,
    `      __amcp_args+=("\${__amcp_name#${OVERRIDE_ENV_PREFIX}}=\${!__amcp_name}")`,
    `      unset "$__amcp_name";;`,
    `    esac`,
    `  done`,
    `  exec ${runAs?.launch ?? ""}"$__amcp_envbin"${runAs?.environment ?? ""}${pathArgument} "\${__amcp_args[@]}" "$__amcp_bash" --noprofile --norc -c "$__amcp_source" bash`,
    `)${redirect}`,
    `exit $?`,
  ].join("\n");

  const script = [
    `if ! command -v bash >/dev/null 2>&1 || ! command -v cat >/dev/null 2>&1 || ! command -v env >/dev/null 2>&1; then printf '%s %s\\n' ${shellQuote(sentinel)} 'the selected image must provide bash, cat and env' >&2; exit 127; fi`,
    `exec bash --noprofile --norc -c "$(cat <<'${outer}'`,
    body,
    outer,
    `)" archil-mcp`,
  ].join("\n");

  return { script, sentinel, env };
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

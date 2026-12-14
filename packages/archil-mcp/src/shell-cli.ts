/**
 * Process wiring for `archil-mcp shell`: option parsing, the shared startup
 * prerequisites, the interactive, script and `--command` modes, and an orderly
 * close that retires anything the shell started.
 *
 * @summary Process wiring for the `archil-mcp shell` command: modes, prompt, interrupts and orderly close
 */

import { createInterface, type Interface } from "node:readline";
import {
  ConfigError,
  HelpRequested,
  PATH_PLACEHOLDER,
  parseShellConfig,
  type ServerConfig,
  SHELL_USAGE,
  startupNotices,
  VersionRequested,
  WORKSPACE_ROOT,
} from "./config.js";
import { errorMessage, sanitize } from "./errors.js";
import { toolPathDirectories } from "./runtime.js";
import { DETACHED_STATUS, type LineOutcome, SHELL_BUILTINS, Shell } from "./shell.js";
import { type CompletionLister, ShellCompleter } from "./shell-completion.js";
import type { Runtime } from "./startup.js";
import { SERVER_VERSION } from "./version.js";

export interface ShellProcess {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
}

/**
 * Run `archil-mcp shell` with `argv` after the `shell` word; resolves with the exit status.
 *
 * @param argv - Arguments following the `shell` word
 * @param io - Streams, environment and working directory the command uses instead of the process globals
 * @returns Exit status: 0 for help, version or a clean session, 2 for a usage error, 1 for a startup failure or unconfirmed cleanup, otherwise the last command's status
 */
export async function runShellCommand(argv: readonly string[], io: ShellProcess): Promise<number> {
  let parsed: ReturnType<typeof parseShellConfig>;
  try {
    parsed = parseShellConfig(argv, io.env, io.cwd);
  } catch (error) {
    if (error instanceof HelpRequested) {
      io.stdout.write(`${SHELL_USAGE}\n`);
      return 0;
    }
    if (error instanceof VersionRequested) {
      io.stdout.write(`${SERVER_VERSION}\n`);
      return 0;
    }
    if (error instanceof ConfigError) {
      io.stderr.write(`archil-mcp: ${sanitize(error.message)}\n`);
      return 2;
    }
    throw error;
  }
  const { config, command } = parsed;
  for (const notice of startupNotices(config)) io.stderr.write(`${sanitize(notice)}\n`);

  let runtime: Runtime;
  try {
    // Loaded on demand so `shell --help` and usage errors skip the disk SDK.
    const { openRuntime } = await import("./startup.js");
    runtime = await openRuntime(config, "shell");
  } catch (error) {
    io.stderr.write(`archil-mcp: ${errorMessage(error)}\n`);
    return 1;
  }

  // Start the Archil checks before the prompt appears; the first command awaits them.
  runtime.prepare();
  const shell = new Shell({
    executor: {
      execCommand: async (input, signal) => (await runtime.backend()).manager.execCommand(input, signal),
      readProcess: async (input, signal, options) =>
        (await runtime.backend()).manager.readProcess(input, signal, options),
      terminateProcess: async (input, signal) => (await runtime.backend()).manager.terminateProcess(input, signal),
    },
    stdout: io.stdout,
    stderr: io.stderr,
    workdir: config.workdir,
    vcpuCount: config.vcpuCount,
    memSizeMib: config.memSizeMib,
    timeoutSeconds: config.timeoutSeconds,
    maxWaitSeconds: config.maxWaitSeconds,
  });

  let closing: Promise<number> | null = null;
  const close = (status: number): Promise<number> => {
    closing ??= (async () => {
      const unresolved = await runtime.close(config.limits.shutdownGraceSeconds * 1000);
      if (unresolved > 0)
        io.stderr.write(
          `archil-mcp: cleanup is unconfirmed after ${config.limits.shutdownGraceSeconds} seconds. The ownership ledger was preserved for reconciliation.\n`,
        );
      runtime.logger.close();
      return unresolved > 0 ? 1 : status;
    })();
    return closing;
  };
  // A signal ends the shell with the signal's own status, never the status of
  // an earlier line: a killed run must not read as success.
  const terminate = (signal: ShellSignal): void => {
    io.stderr.write(`archil-mcp: stopped by ${signal}. A command still running is stopped as well.\n`);
    void close(signalExitStatus(signal)).then((code) => process.exit(code));
  };
  const onSigterm = (): void => terminate("SIGTERM");
  const onSigint = (): void => terminate("SIGINT");
  process.once("SIGTERM", onSigterm);

  try {
    let status: number;
    if (command !== undefined) {
      process.once("SIGINT", onSigint);
      const outcome = await shell.runLine(command);
      status = outcome.kind === "exit" ? outcome.status : shell.status;
    } else if (io.stdin.isTTY === true) {
      const completer = new ShellCompleter({
        lister: preparedLister(async () => (await runtime.backend()).objects),
        mountRoot: WORKSPACE_ROOT,
        builtins: SHELL_BUILTINS,
        commandDirs: completionCommandDirs(config),
      });
      status = await interactive(shell, io, completer);
    } else {
      process.once("SIGINT", onSigint);
      status = await script(shell, io);
    }
    return await close(status);
  } catch (error) {
    io.stderr.write(`archil-mcp: ${sanitize(errorMessage(error))}\n`);
    return await close(1);
  } finally {
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("SIGINT", onSigint);
  }
}

/** Longest wait for preparation when a completion carries no time budget of its own. */
const UNBUDGETED_PREPARATION_MS = 300;

/**
 * A completion lister over a backend that may still be preparing. Waiting for
 * preparation is charged to the completion's time budget, so a Tab pressed
 * during a slow startup completes to nothing instead of holding the prompt.
 *
 * @param objects - Resolves with the object lister once the Archil checks have passed; rejects when they failed
 * @returns A lister whose `list` rejects when preparation outlasts the budget or failed
 */
export function preparedLister(objects: () => Promise<CompletionLister>): CompletionLister {
  return {
    list: async (options) => {
      let timer: NodeJS.Timeout | undefined;
      const ready = await Promise.race([
        objects(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), options.budget?.remainingMs() ?? UNBUDGETED_PREPARATION_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      if (ready === null) throw new Error("completion timed out while the disk was being checked");
      return ready.list(options);
    },
  };
}

export type ShellSignal = "SIGINT" | "SIGTERM";

/**
 * The exit status for a shell ended by a signal, by the usual 128 + signal number rule.
 *
 * @param signal - Signal that ended the shell
 * @returns 130 for SIGINT, 143 for SIGTERM
 */
export function signalExitStatus(signal: ShellSignal): number {
  return signal === "SIGINT" ? DETACHED_STATUS : 143;
}

/**
 * Read command lines from a non-terminal stdin, in order, until EOF or `exit`.
 *
 * @param shell - Shell that runs each line
 * @param io - Process streams; only stdin is read here
 * @returns Status of the `exit` command, or the shell's last status at end of input
 */
async function script(shell: Shell, io: ShellProcess): Promise<number> {
  const lines = createInterface({ input: io.stdin, crlfDelay: Number.POSITIVE_INFINITY, terminal: false });
  try {
    for await (const line of lines) {
      const outcome = await shell.runLine(line);
      if (outcome.kind === "exit") return outcome.status;
    }
    return shell.status;
  } finally {
    lines.close();
  }
}

/**
 * The interactive loop. Lines typed while a command runs are queued. Ctrl-C at
 * the prompt clears the line; while a command runs, Ctrl-C stops the command.
 * Tab completes command, file and directory names from the disk.
 *
 * @param shell - Shell that runs each queued line
 * @param io - Process streams for the terminal session
 * @param completer - Tab completion over the disk listing
 * @returns Promise resolving with the exit status once the session ends
 */
function interactive(shell: Shell, io: ShellProcess, completer: ShellCompleter): Promise<number> {
  const rl: Interface = createInterface({
    input: io.stdin,
    output: io.stdout,
    terminal: true,
    historySize: 1000,
    completer: completer.readlineCompleter(() => shell.cwd),
  });
  const queue: string[] = [];
  let running: { detach: AbortController } | null = null;
  let ended = false;

  return new Promise<number>((resolve) => {
    let finished = false;
    const finish = (status: number): void => {
      if (finished) return;
      finished = true;
      rl.close();
      resolve(status);
    };

    const next = async (): Promise<void> => {
      while (!finished) {
        const line = queue.shift();
        if (line === undefined) {
          if (ended) {
            finish(shell.status);
            return;
          }
          rl.setPrompt(shell.prompt());
          rl.prompt();
          return;
        }
        const detach = new AbortController();
        running = { detach };
        let outcome: LineOutcome;
        try {
          outcome = await shell.runLine(line, detach.signal);
        } finally {
          running = null;
        }
        if (detach.signal.aborted) {
          shell.status = DETACHED_STATUS;
          io.stdout.write("\n");
        }
        if (outcome.kind === "exit") {
          finish(outcome.status);
          return;
        }
      }
    };

    rl.on("line", (line) => {
      queue.push(line);
      if (running === null && queue.length === 1) void next();
    });
    rl.on("SIGINT", () => {
      if (running !== null) {
        running.detach.abort();
        return;
      }
      rl.write(null, { ctrl: true, name: "u" });
      io.stdout.write("^C\n");
      rl.setPrompt(shell.prompt());
      rl.prompt();
    });
    rl.on("close", () => {
      ended = true;
      if (running === null && queue.length === 0) {
        io.stdout.write("\n");
        finish(shell.status);
      }
    });
    rl.setPrompt(shell.prompt());
    rl.prompt();
  });
}

/**
 * Directories whose programs complete as a first word, in PATH order: the
 * `path` setting with its placeholder standing for the shared tool
 * directories, or the tool directories alone when `path` is unset. The image's
 * own PATH cannot be listed, so the placeholder contributes only those.
 *
 * @param config - Resolved configuration with the tools directory and optional `path` setting
 * @returns Guest directories to list; ones outside the disk complete to nothing
 */
export function completionCommandDirs(config: Pick<ServerConfig, "toolsDir" | "path">): string[] {
  const tools = toolPathDirectories(config.toolsDir);
  if (config.path === undefined) return tools;
  return config.path.flatMap((entry) => (entry === PATH_PLACEHOLDER ? tools : [entry]));
}

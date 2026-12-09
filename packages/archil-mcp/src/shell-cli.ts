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
import { ShellCompleter } from "./shell-completion.js";
import type { Runtime } from "./startup.js";
import { SERVER_VERSION } from "./version.js";

const DETACH_NOTICE =
  "archil-mcp: serverless commands cannot be stopped; it continues until it finishes or reaches its deadline. Press Ctrl-C again to return to the prompt.\n";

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
      readProcess: async (input, signal) => (await runtime.backend()).manager.readProcess(input, signal),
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
  const onTerminate = (): void => void close(shell.status).then((code) => process.exit(code));
  process.once("SIGTERM", onTerminate);

  try {
    let status: number;
    if (command !== undefined) {
      process.once("SIGINT", onTerminate);
      const outcome = await shell.runLine(command);
      status = outcome.kind === "exit" ? outcome.status : shell.status;
    } else if (io.stdin.isTTY === true) {
      const completer = new ShellCompleter({
        // Completion waits for preparation like any command; its own time budget bounds the wait.
        lister: { list: async (options) => (await runtime.backend()).objects.list(options) },
        mountRoot: WORKSPACE_ROOT,
        builtins: SHELL_BUILTINS,
        commandDirs: completionCommandDirs(config),
      });
      status = await interactive(shell, io, completer);
    } else {
      process.once("SIGINT", onTerminate);
      status = await script(shell, io);
    }
    return await close(status);
  } catch (error) {
    io.stderr.write(`archil-mcp: ${sanitize(errorMessage(error))}\n`);
    return await close(1);
  } finally {
    process.removeListener("SIGTERM", onTerminate);
    process.removeListener("SIGINT", onTerminate);
  }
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
 * the prompt clears the line; while a command runs, the first Ctrl-C explains
 * that serverless work cannot be stopped and the second stops following it.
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
  let running: { detach: AbortController; interrupts: number } | null = null;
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
        running = { detach, interrupts: 0 };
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
        running.interrupts++;
        if (running.interrupts === 1) io.stderr.write(`\n${DETACH_NOTICE}`);
        else running.detach.abort();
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

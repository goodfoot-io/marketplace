/**
 * `archil-mcp shell`: a line-oriented shell whose every command runs once in a
 * fresh serverless environment through the same execution manager the MCP
 * server uses. Only the disk persists between commands, so the shell keeps
 * the working directory and exported variables locally and passes them as
 * `cwd` and `env` with each command. A few built-ins (`cd`, `pwd`, `export`,
 * `unset`, `exit`, `help`) act on that local state.
 *
 * @summary Line parsing, built-in commands and output streaming for the archil-mcp interactive shell
 */

import { posix } from "node:path";
import type { ExecInput, ReadInput, TerminateInput } from "./contracts.js";
import { DomainError, errorMessage, sanitize } from "./errors.js";
import type { ReadOptions } from "./execution-manager.js";
import { shellQuote } from "./runtime.js";

/** The part of the execution manager the shell drives. */
export interface ShellExecutor {
  execCommand(input: ExecInput, signal?: AbortSignal): Promise<Record<string, unknown>>;
  readProcess(input: ReadInput, signal?: AbortSignal, options?: ReadOptions): Promise<Record<string, unknown>>;
  terminateProcess(input: TerminateInput, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

/** A sink for raw command output and shell messages. */
export interface ShellOutput {
  write(text: string): void;
}

export interface ShellOptions {
  executor: ShellExecutor;
  stdout: ShellOutput;
  stderr: ShellOutput;
  /** Starting directory, also the target of a bare `cd`. */
  workdir: string;
  vcpuCount: number;
  memSizeMib: number;
  timeoutSeconds: number;
  /** Longest single observation wait, in seconds. */
  maxWaitSeconds: number;
}

/** What a line asked the shell to do next. */
export type LineOutcome = { kind: "continue" } | { kind: "exit"; status: number };

/** Exit status when the user stops a command with Ctrl-C. */
export const DETACHED_STATUS = 130;
/** Longest wait for a stop to be confirmed after Ctrl-C. */
const STOP_WAIT_SECONDS = 5;
/** Exit status of a command that reached its deadline. */
export const TIMEOUT_STATUS = 124;
/** Exit status of a command that could not start. */
export const FAILED_TO_START_STATUS = 125;

const READ_PAGE_BYTES = 65_536;
/**
 * The shell reads full records: it follows `observationComplete` and
 * `completionConfirmed`, and reports durability and exit details, which the
 * compact form leaves out. Output is passed through as received.
 */
const RECORD_FORM = { raw: true, verbose: true } as const;
/**
 * Pause between reads when the configured wait is zero. A zero wait makes
 * every read return at once, so without a real timer the follow loop would
 * spin without ever yielding to I/O.
 */
export const ZERO_WAIT_POLL_MS = 100;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const RESERVED_ENV_PREFIX = "ARCHIL_MCP_INTERNAL_";
/** The answer to any `export PATH`: an exported PATH would hide the shared tools, so name the two ways PATH can change. */
export const EXPORT_PATH_REFUSAL =
  'export: PATH cannot be exported, which would hide the shared tool directories. Set it within one command line, as in PATH=/dir:$PATH cmd, or have the operator add directories with the path setting (--path or "path" in archil-mcp.json).';
/** Commands the shell runs itself instead of sending to the disk. */
export const SHELL_BUILTINS: readonly string[] = Object.freeze([
  "cd",
  "pwd",
  "export",
  "unset",
  "exit",
  "quit",
  "help",
]);
const BUILTINS = new Set(SHELL_BUILTINS);

export const SHELL_HELP = `Built-in commands
  cd [dir]                 Change directory; "cd -" returns to the previous one.
  pwd                      Print the current directory.
  export [NAME=value ...]  Set variables for later commands, or list them.
  unset NAME ...           Remove exported variables.
  exit [n], quit           Leave the shell.
  help                     Print this help.
Built-ins do not expand "$", and export refuses PATH: set it within one line,
as in PATH=/dir:$PATH cmd, or have the operator add directories with the path
setting (--path or "path" in archil-mcp.json).
Every other line runs as Bash in a fresh serverless environment with the disk
at /mnt/archil. Only files on the disk persist between commands.
Tab completes command names and file and directory names on the disk.
`;

/** The result of splitting one line into words. */
export type SplitLine =
  /** Plain words, with quotes and escapes removed. */
  | { kind: "words"; words: string[]; expands: boolean }
  /** The line uses shell syntax beyond words, such as `;`, `|` or `&&`. */
  | { kind: "syntax" };

/**
 * Split a line into words the way a POSIX shell does for simple commands:
 * single quotes, double quotes and backslash escapes. A line containing an
 * unquoted control or redirection operator is reported as `syntax`, because
 * only the remote shell can interpret it. `expands` records an unquoted or
 * double-quoted `$` or backtick, which this splitter does not expand.
 *
 * @param line - One trimmed input line as typed by the user
 * @returns The words with quoting removed, or `syntax` when the line needs a real shell to interpret
 */
export function splitWords(line: string): SplitLine {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let expands = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index] ?? "";
    if (char === "'") {
      const end = line.indexOf("'", index + 1);
      if (end === -1) return { kind: "syntax" };
      current += line.slice(index + 1, end);
      inWord = true;
      index = end;
    } else if (char === '"') {
      let index2 = index + 1;
      for (; index2 < line.length && line[index2] !== '"'; index2++) {
        const inner = line[index2] ?? "";
        if (inner === "\\" && index2 + 1 < line.length && '$`"\\\n'.includes(line[index2 + 1] ?? "")) {
          current += line[index2 + 1];
          index2++;
        } else {
          if (inner === "$" || inner === "`") expands = true;
          current += inner;
        }
      }
      if (index2 >= line.length) return { kind: "syntax" };
      inWord = true;
      index = index2;
    } else if (char === "\\") {
      if (index + 1 >= line.length) return { kind: "syntax" };
      current += line[index + 1];
      inWord = true;
      index++;
    } else if (char === " " || char === "\t") {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
    } else if (";&|<>()\n".includes(char)) {
      return { kind: "syntax" };
    } else if (char === "#" && !inWord) {
      break;
    } else {
      if (char === "$" || char === "`") expands = true;
      current += char;
      inWord = true;
    }
  }
  if (inWord) words.push(current);
  return { kind: "words", words, expands };
}

interface Followed {
  status: number;
  stdout: string;
  stderr: string;
}

export class Shell {
  cwd: string;
  private previousCwd: string | null = null;
  readonly exports = new Map<string, string>();
  /** Status of the most recent line. */
  status = 0;

  constructor(private readonly options: ShellOptions) {
    this.cwd = options.workdir;
  }

  /**
   * Build the interactive prompt, which shows the working directory and a nonzero last status.
   *
   * @returns Prompt text such as `archil:/mnt/archil$ ` or `archil:/mnt/archil [2]$ `
   */
  prompt(): string {
    return this.status === 0 ? `archil:${this.cwd}$ ` : `archil:${this.cwd} [${this.status}]$ `;
  }

  /**
   * Run one input line. `detach` stops a running command; the line then ends
   * with status 130.
   *
   * @param line - Raw input line; blank lines and `#` comments are ignored
   * @param detach - Signal that stops a running command
   * @returns `exit` with a status when the line asked to leave the shell, otherwise `continue`
   */
  async runLine(line: string, detach?: AbortSignal): Promise<LineOutcome> {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return { kind: "continue" };
    const split = splitWords(trimmed);
    const name = split.kind === "words" ? split.words[0] : undefined;
    if (split.kind === "words" && name !== undefined && BUILTINS.has(name)) {
      // Every PATH export gets the same refusal, whether or not its value would need expanding.
      if (name === "export" && split.words.slice(1).some((word) => word === "PATH" || word.startsWith("PATH="))) {
        this.fail(EXPORT_PATH_REFUSAL);
        return { kind: "continue" };
      }
      if (split.expands) {
        this.fail(`${name}: variables and command substitution are not expanded here; write the value literally.`);
        return { kind: "continue" };
      }
      return await this.builtin(name, split.words.slice(1), detach);
    }
    const result = await this.run(trimmed, this.cwd, detach, false);
    this.status = result.status;
    return { kind: "continue" };
  }

  private async builtin(name: string, args: string[], detach: AbortSignal | undefined): Promise<LineOutcome> {
    switch (name) {
      case "pwd":
        this.options.stdout.write(`${this.cwd}\n`);
        this.status = 0;
        return { kind: "continue" };
      case "help":
        this.options.stdout.write(SHELL_HELP);
        this.status = 0;
        return { kind: "continue" };
      case "exit":
      case "quit": {
        if (args.length > 1) {
          this.fail(`${name}: too many arguments.`);
          return { kind: "continue" };
        }
        const raw = args[0];
        if (raw === undefined) return { kind: "exit", status: this.status };
        if (!/^\d+$/u.test(raw)) {
          this.fail(`${name}: ${raw}: numeric argument required.`);
          return { kind: "continue" };
        }
        return { kind: "exit", status: Number(raw) % 256 };
      }
      case "export":
        this.export(args);
        return { kind: "continue" };
      case "unset":
        this.unset(args);
        return { kind: "continue" };
      default:
        await this.cd(args, detach);
        return { kind: "continue" };
    }
  }

  private export(args: string[]): void {
    if (args.length === 0) {
      for (const [name, value] of [...this.exports].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        this.options.stdout.write(`export ${name}=${shellQuote(value)}\n`);
      this.status = 0;
      return;
    }
    const assignments: [string, string][] = [];
    for (const arg of args) {
      const separator = arg.indexOf("=");
      const name = separator === -1 ? arg : arg.slice(0, separator);
      if (!ENV_NAME.test(name) || name.startsWith(RESERVED_ENV_PREFIX)) {
        this.fail(`export: ${JSON.stringify(name)} is not a valid variable name.`);
        return;
      }
      if (separator === -1) {
        this.fail(`export: ${name} needs a value, written as ${name}=value.`);
        return;
      }
      assignments.push([name, arg.slice(separator + 1)]);
    }
    for (const [name, value] of assignments) this.exports.set(name, value);
    this.status = 0;
  }

  private unset(args: string[]): void {
    for (const name of args) {
      if (!ENV_NAME.test(name)) {
        this.fail(`unset: ${JSON.stringify(name)} is not a valid variable name.`);
        return;
      }
    }
    for (const name of args) this.exports.delete(name);
    this.status = 0;
  }

  private async cd(args: string[], detach: AbortSignal | undefined): Promise<void> {
    if (args.length > 1) {
      this.fail("cd: too many arguments.");
      return;
    }
    const raw = args[0];
    let target: string;
    if (raw === undefined) target = this.options.workdir;
    else if (raw === "-") {
      if (this.previousCwd === null) {
        this.fail("cd: there is no previous directory.");
        return;
      }
      target = this.previousCwd;
    } else target = posix.resolve(this.cwd, raw);
    // Check from "/" so a deleted current directory never strands the shell.
    const result = await this.run(`cd -- ${shellQuote(target)} && pwd -P`, "/", detach, true);
    const resolved = result.stdout.trim().split("\n").at(-1) ?? "";
    if (result.status !== 0 || !resolved.startsWith("/")) {
      if (result.status !== DETACHED_STATUS) this.options.stderr.write(result.stderr);
      this.status = result.status === 0 ? 1 : result.status;
      return;
    }
    this.previousCwd = this.cwd;
    this.cwd = resolved;
    if (raw === "-") this.options.stdout.write(`${resolved}\n`);
    this.status = 0;
  }

  private fail(message: string): void {
    this.options.stderr.write(`archil-mcp: ${message}\n`);
    this.status = 1;
  }

  /**
   * Run `command` remotely and follow it to the end. Output is written as it
   * arrives unless `capture` is set, in which case it is only returned.
   *
   * @param command - Bash command text to execute remotely
   * @param cwd - Working directory on the disk in which the command starts
   * @param detach - Signal that stops the command
   * @param capture - When true, output is collected in the result instead of written to the terminal
   * @returns Exit status mapped for the shell plus the collected stdout and stderr
   */
  private async run(
    command: string,
    cwd: string,
    detach: AbortSignal | undefined,
    capture: boolean,
  ): Promise<Followed> {
    const collected: Followed = { status: 0, stdout: "", stderr: "" };
    const emit = (stream: unknown, data: string): void => {
      if (stream === "stderr") {
        collected.stderr += data;
        if (!capture) this.options.stderr.write(data);
      } else {
        collected.stdout += data;
        if (!capture) this.options.stdout.write(data);
      }
    };
    let record: Record<string, unknown>;
    try {
      // An already-aborted signal skips the initial observation window, so
      // output streams from the first read instead of after it.
      record = await this.options.executor.execCommand(
        {
          command,
          cwd,
          env: Object.fromEntries(this.exports),
          vcpuCount: this.options.vcpuCount,
          memSizeMib: this.options.memSizeMib,
          timeoutSeconds: this.options.timeoutSeconds,
          stdin: false,
          terminal: false,
          maxOutputBytes: READ_PAGE_BYTES,
          ...RECORD_FORM,
        },
        AbortSignal.abort(),
      );
    } catch (error) {
      return this.failed(collected, error, capture);
    }
    const executionId = String(record.executionId);
    let lossReported = false;
    for (;;) {
      for (const event of eventsOf(record)) emit(event.stream, event.data);
      if (!lossReported && record.outputLoss !== null && record.outputLoss !== undefined) {
        lossReported = true;
        if (!capture)
          this.warn(`some output was lost (${String((record.outputLoss as Record<string, unknown>).reason)}).`);
      }
      if (isFinished(record)) break;
      if (detach?.aborted === true) {
        await this.stop(executionId, capture);
        collected.status = DETACHED_STATUS;
        return collected;
      }
      if (this.options.maxWaitSeconds <= 0) await pause(ZERO_WAIT_POLL_MS, detach);
      try {
        record = await this.options.executor.readProcess(
          {
            executionId,
            ...(typeof record.nextCursor === "string" ? { cursor: record.nextCursor } : {}),
            waitSeconds: this.options.maxWaitSeconds,
            maxOutputBytes: READ_PAGE_BYTES,
            ...RECORD_FORM,
          },
          detach,
          // Output is written while it arrives, not once it has gone quiet.
          { returnOnFirstOutput: true },
        );
      } catch (error) {
        return this.failed(collected, error, capture);
      }
    }
    collected.status = this.statusOf(record, capture);
    return collected;
  }

  /**
   * Stop a command the user interrupted. A stop that cannot be confirmed is
   * reported, since the command may then still be running.
   *
   * @param executionId - Execution to stop
   * @param capture - True for an internal command, whose messages are not shown
   */
  private async stop(executionId: string, capture: boolean): Promise<void> {
    try {
      const stopped = await this.options.executor.terminateProcess({
        executionId,
        waitSeconds: Math.min(STOP_WAIT_SECONDS, this.options.maxWaitSeconds),
        maxOutputBytes: READ_PAGE_BYTES,
        ...RECORD_FORM,
      });
      if (!capture && stopped.completionConfirmed !== true && stopped.status !== "unknown")
        this.warn("the stop was requested but is not confirmed yet; the command may still be running.");
    } catch (error) {
      if (!capture) this.warn(`the command could not be stopped: ${sanitize(errorMessage(error))}`);
    }
  }

  private statusOf(record: Record<string, unknown>, capture: boolean): number {
    const status = record.status;
    const durability = record.durability as { status?: unknown; detail?: unknown } | undefined;
    if (!capture && (durability?.status === "unverified" || durability?.status === "failed"))
      this.warn(String(durability.detail));
    if (!capture && cleanupUnconfirmed(record))
      this.warn("the command's environment may still be running; the server keeps trying to remove it.");
    if (status === "failedToStart") {
      const startError = record.startError as { message?: unknown } | null | undefined;
      this.options.stderr.write(
        `archil-mcp: ${sanitize(String(startError?.message ?? "the command could not start."))}\n`,
      );
      return FAILED_TO_START_STATUS;
    }
    if (status === "unknown") {
      const reason = typeof record.exitReason === "string" ? record.exitReason : "the command's outcome is unknown.";
      this.options.stderr.write(`archil-mcp: ${sanitize(reason)}\n`);
      return 1;
    }
    if (typeof record.exitCode === "number") return record.exitCode;
    if (record.stopReason === "timeout") return TIMEOUT_STATUS;
    return 1;
  }

  private failed(collected: Followed, error: unknown, capture: boolean): Followed {
    const message = error instanceof DomainError || error instanceof Error ? error.message : errorMessage(error);
    const text = `archil-mcp: ${sanitize(message)}\n`;
    collected.stderr += text;
    if (!capture) this.options.stderr.write(text);
    collected.status = 1;
    return collected;
  }

  private warn(message: string): void {
    this.options.stderr.write(`archil-mcp: warning: ${sanitize(message)}\n`);
  }
}

/**
 * Wait on a real timer, ending early when `signal` aborts.
 *
 * @param ms - Milliseconds to wait
 * @param signal - Optional signal whose abort ends the wait at once
 */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function eventsOf(record: Record<string, unknown>): { stream: unknown; data: string }[] {
  const output = record.output;
  if (!Array.isArray(output)) return [];
  return output.map((event: unknown) => {
    const value = event as { stream?: unknown; data?: unknown };
    return { stream: value.stream, data: typeof value.data === "string" ? value.data : "" };
  });
}

/**
 * Decide whether following a command can stop: output is fully read and the
 * outcome is settled, or the command has ended and its environment's cleanup
 * has stopped short of confirmation. In that last state a read returns at
 * once, because nothing changes until the server retries the cleanup, so
 * following on would only spin.
 *
 * @param record - Latest execution record returned by the manager
 * @returns True when the record is `unknown`, fully observed with durability no longer pending, or ended with its output read and its cleanup unconfirmed
 */
function isFinished(record: Record<string, unknown>): boolean {
  if (record.status === "unknown") return true;
  const durability = record.durability as { status?: unknown } | undefined;
  if (record.observationComplete === true && durability?.status !== "pending") return true;
  const ended = record.status === "exited" || record.status === "failedToStart";
  return ended && record.hasMoreOutput === false && cleanupUnconfirmed(record);
}

function cleanupUnconfirmed(record: Record<string, unknown>): boolean {
  const cleanup = record.cleanup as { status?: unknown } | undefined;
  return cleanup?.status === "unverified" || cleanup?.status === "failed";
}

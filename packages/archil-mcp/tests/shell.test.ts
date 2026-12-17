/**
 * Drives the shell against a scripted executor: word splitting, remote lines
 * with output streaming and status mapping, `cd` validation and the local
 * built-in commands.
 *
 * @summary Unit tests for shell line parsing, command execution mapping and built-ins
 */

import { afterEach, describe, expect, it } from "vitest";
import type { ExecInput, ReadInput, TerminateInput } from "../src/contracts.js";
import { DomainError } from "../src/errors.js";
import type { ReadOptions } from "../src/execution-manager.js";
import {
  DETACHED_STATUS,
  EXPORT_PATH_REFUSAL,
  FAILED_TO_START_STATUS,
  SHELL_HELP,
  Shell,
  type ShellExecutor,
  splitWords,
  TIMEOUT_STATUS,
  ZERO_WAIT_POLL_MS,
} from "../src/shell.js";
import { createHarness, FakeProcess, type Harness, until } from "./support/fakes.js";

type Event = { stream: "stdout" | "stderr"; data: string };
type Final = Record<string, unknown>;

/** How the fake answers one command: output pages and the final record fields. */
interface Script {
  pages?: Event[][];
  final?: Final;
  throws?: Error;
  /** Never finishes; used to test detaching. */
  hang?: boolean;
}

class FakeExecutor implements ShellExecutor {
  readonly execs: ExecInput[] = [];
  readonly reads: ReadInput[] = [];
  readonly readOptions: (ReadOptions | undefined)[] = [];
  readonly terminations: TerminateInput[] = [];
  /**
   * What terminateProcess reports; replace it to simulate an unconfirmed or failing stop.
   *
   * @param input - The termination the shell requested
   * @returns The record the stop yields; by default a confirmed stop
   */
  onTerminate: (input: TerminateInput) => Record<string, unknown> = (input) => ({
    executionId: input.executionId,
    status: "exited",
    stopReason: "user",
    completionConfirmed: true,
  });
  private readonly runs = new Map<string, { script: Script; page: number }>();
  constructor(private readonly respond: (input: ExecInput) => Script) {}

  async execCommand(input: ExecInput, signal?: AbortSignal): Promise<Record<string, unknown>> {
    expect(signal?.aborted).toBe(true);
    this.execs.push(input);
    const script = this.respond(input);
    if (script.throws !== undefined) throw script.throws;
    const executionId = `exe-${this.execs.length}`;
    this.runs.set(executionId, { script, page: 0 });
    return this.record(executionId, [], false, 1);
  }

  async readProcess(input: ReadInput, signal?: AbortSignal, options?: ReadOptions): Promise<Record<string, unknown>> {
    this.reads.push(input);
    this.readOptions.push(options);
    const run = this.runs.get(input.executionId);
    if (run === undefined) throw new DomainError("EXECUTION_NOT_FOUND", "gone");
    if (run.script.hang === true) {
      await new Promise<void>((resolve) => {
        if (signal?.aborted === true) resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return this.record(input.executionId, [], false, 2);
    }
    const pages = run.script.pages ?? [];
    const events = pages[run.page] ?? [];
    run.page++;
    const done = run.page >= pages.length;
    return { ...this.record(input.executionId, events, done, run.page + 1), ...(done ? run.script.final : {}) };
  }

  async terminateProcess(input: TerminateInput): Promise<Record<string, unknown>> {
    this.terminations.push(input);
    return this.onTerminate(input);
  }

  private record(executionId: string, events: Event[], done: boolean, version: number): Record<string, unknown> {
    return {
      executionId,
      status: done ? "exited" : "running",
      exitCode: done ? 0 : null,
      stopReason: null,
      startError: null,
      exitReason: null,
      output: events.map((event, sequence) => ({ sequence, offset: 0, ...event })),
      nextCursor: `cursor-${version}`,
      outputLoss: null,
      observationComplete: done,
      durability: done ? { status: "confirmed", detail: "ok" } : { status: "pending", detail: "" },
    };
  }
}

function harness(respond: (input: ExecInput) => Script = () => ({ pages: [[]] }), maxWaitSeconds = 20) {
  const executor = new FakeExecutor(respond);
  const out: string[] = [];
  const err: string[] = [];
  const shell = new Shell({
    executor,
    stdout: { write: (text) => void out.push(text) },
    stderr: { write: (text) => void err.push(text) },
    workdir: "/mnt/archil",
    vcpuCount: 2,
    memSizeMib: 4096,
    timeoutSeconds: 300,
    maxWaitSeconds,
  });
  return { shell, executor, stdout: () => out.join(""), stderr: () => err.join("") };
}

/**
 * Answer `cd` checks: existing directories print their physical path.
 *
 * @param dirs - Map from requested directory to the physical path `pwd -P` reports; absent keys do not exist
 * @param other - Script factory for every command that is not a `cd` check
 * @returns An executor script factory for the fake shell executor
 */
function cdAware(dirs: Record<string, string>, other: (input: ExecInput) => Script = () => ({ pages: [[]] })) {
  return (input: ExecInput): Script => {
    const match = /^cd -- '(.*)' && pwd -P$/u.exec(input.command);
    if (match === null) return other(input);
    const physical = dirs[match[1] ?? ""];
    return physical === undefined
      ? {
          pages: [[{ stream: "stderr", data: `bash: cd: ${match[1]}: No such file or directory\n` }]],
          final: { exitCode: 1 },
        }
      : { pages: [[{ stream: "stdout", data: `${physical}\n` }]] };
  };
}

describe("splitWords", () => {
  it.each([
    ["cd  a\\ b", ["cd", "a b"]],
    [`export A='x y' B="q \\"z\\""`, ["export", "A=x y", 'B=q "z"']],
    ["pwd # trailing comment", ["pwd"]],
    ["echo a#b", ["echo", "a#b"]],
    ["cd ''", ["cd", ""]],
  ])("splits %j", (line, words) => {
    expect(splitWords(line)).toMatchObject({ kind: "words", words });
  });

  it.each(["cd a && ls", "cd a; ls", "export A=1 | cat", "cd >x", "cd 'unterminated", "cd (a)"])(
    "reports shell syntax in %j",
    (line) => {
      expect(splitWords(line)).toEqual({ kind: "syntax" });
    },
  );

  it("marks unquoted and double-quoted expansions but not single-quoted ones", () => {
    expect(splitWords("export A=$HOME")).toMatchObject({ expands: true });
    expect(splitWords('export A="$HOME"')).toMatchObject({ expands: true });
    expect(splitWords("export A='$HOME'")).toMatchObject({ expands: false, words: ["export", "A=$HOME"] });
  });
});

describe("remote lines", () => {
  it("runs the PATH change the export refusal suggests as Bash, with no env PATH", async () => {
    const h = harness();
    await h.shell.runLine("PATH=/mnt/archil/bin:$PATH mytool --version");
    expect(h.executor.execs[0]).toMatchObject({ command: "PATH=/mnt/archil/bin:$PATH mytool --version", env: {} });
    expect(h.stderr()).toBe("");
  });

  it("sends the line verbatim with the shell's cwd, exports and configured resources", async () => {
    const h = harness();
    h.shell.exports.set("FOO", "bar");
    await h.shell.runLine("  ls -la | sort  ");
    expect(h.executor.execs[0]).toEqual({
      command: "ls -la | sort",
      cwd: "/mnt/archil",
      env: { FOO: "bar" },
      vcpuCount: 2,
      memSizeMib: 4096,
      timeoutSeconds: 300,
      stdin: false,
      terminal: false,
      maxOutputBytes: 65_536,
      raw: true,
      verbose: true,
    });
    expect(h.executor.reads[0]).toMatchObject({
      waitSeconds: 20,
      maxOutputBytes: 65_536,
      cursor: "cursor-1",
      raw: true,
      verbose: true,
    });
    // The shell writes output while it arrives, so each read returns at the first new output.
    expect(h.executor.readOptions[0]).toEqual({ returnOnFirstOutput: true });
  });

  it("routes stdout and stderr events as they arrive and follows cursors", async () => {
    const h = harness(() => ({
      pages: [
        [{ stream: "stdout", data: "one\n" }],
        [
          { stream: "stderr", data: "warn\n" },
          { stream: "stdout", data: "two\n" },
        ],
      ],
    }));
    await h.shell.runLine("make");
    expect(h.stdout()).toBe("one\ntwo\n");
    expect(h.stderr()).toBe("warn\n");
    expect(h.executor.reads.map((read) => read.cursor)).toEqual(["cursor-1", "cursor-2"]);
    expect(h.shell.status).toBe(0);
  });

  it("treats a line that combines a built-in with shell syntax as remote", async () => {
    const h = harness();
    await h.shell.runLine("cd sub && make");
    expect(h.executor.execs[0]?.command).toBe("cd sub && make");
    expect(h.shell.cwd).toBe("/mnt/archil");
  });

  it("ignores blank lines and comments", async () => {
    const h = harness();
    await h.shell.runLine("   ");
    await h.shell.runLine("# note");
    expect(h.executor.execs).toHaveLength(0);
  });

  it.each([
    ["the exit code", { exitCode: 7 }, 7],
    ["a deadline", { exitCode: null, stopReason: "timeout" }, TIMEOUT_STATUS],
    ["no exit information", { exitCode: null }, 1],
  ])("maps %s to the line status", async (_name, final, status) => {
    const h = harness(() => ({ pages: [[]], final }));
    await h.shell.runLine("work");
    expect(h.shell.status).toBe(status);
  });

  it("reports a start failure with status 125", async () => {
    const h = harness(() => ({
      pages: [[]],
      final: {
        status: "failedToStart",
        exitCode: null,
        startError: { code: "BOOTSTRAP_FAILED", message: "the working directory /mnt/archil/x does not exist" },
        durability: { status: "notApplicable", detail: "never ran" },
      },
    }));
    await h.shell.runLine("ls");
    expect(h.shell.status).toBe(FAILED_TO_START_STATUS);
    expect(h.stderr()).toBe("archil-mcp: the working directory /mnt/archil/x does not exist\n");
  });

  it("reports an unknown outcome with status 1", async () => {
    const h = harness(() => ({
      pages: [[]],
      final: { status: "unknown", exitCode: null, exitReason: "the stream broke", observationComplete: false },
    }));
    await h.shell.runLine("ls");
    expect(h.shell.status).toBe(1);
    expect(h.stderr()).toBe("archil-mcp: the stream broke\n");
  });

  it("warns about unverified durability and lost output", async () => {
    const h = harness(() => ({
      pages: [[]],
      final: {
        durability: { status: "unverified", detail: "The command was stopped before completing." },
        outputLoss: { reason: "transcriptLimit", droppedBytes: 10, exact: true },
      },
    }));
    await h.shell.runLine("ls");
    expect(h.stderr()).toBe(
      "archil-mcp: warning: some output was lost (transcriptLimit).\narchil-mcp: warning: The command was stopped before completing.\n",
    );
    expect(h.shell.status).toBe(0);
  });

  it("stops following a finished command whose environment cleanup is unconfirmed", async () => {
    // The manager answers such a record at once on every read, so following on would never return.
    const h = harness(() => ({
      pages: [[{ stream: "stdout", data: "done\n" }]],
      final: {
        observationComplete: false,
        hasMoreOutput: false,
        cleanup: { status: "unverified", detail: "The sandbox could not be confirmed deleted." },
      },
    }));
    await h.shell.runLine("ls");
    expect(h.executor.reads).toHaveLength(1);
    expect(h.stdout()).toBe("done\n");
    expect(h.stderr()).toBe(
      "archil-mcp: warning: the command's environment may still be running; the server keeps trying to remove it.\n",
    );
    expect(h.shell.status).toBe(0);
  });

  it("prints a refused start and continues with status 1", async () => {
    const h = harness(() => ({
      throws: new DomainError("CAPACITY_EXCEEDED", "The server already runs 16 executions."),
    }));
    const outcome = await h.shell.runLine("ls");
    expect(outcome).toEqual({ kind: "continue" });
    expect(h.shell.status).toBe(1);
    expect(h.stderr()).toBe("archil-mcp: The server already runs 16 executions.\n");
  });

  it("redacts credentials from error text", async () => {
    const h = harness(() => ({ throws: new Error("denied for key-abcdef0123456789") }));
    await h.shell.runLine("ls");
    expect(h.stderr()).not.toContain("key-abcdef0123456789");
  });

  it("pauses on a real timer between reads when the wait is zero", async () => {
    const h = harness(() => ({ pages: [[], [], [{ stream: "stdout", data: "done\n" }]] }), 0);
    const started = Date.now();
    await h.shell.runLine("sleep 1");
    expect(h.executor.reads).toHaveLength(3);
    expect(h.executor.reads.every((read) => read.waitSeconds === 0)).toBe(true);
    // Three reads, each preceded by a timer: the loop yields instead of spinning.
    expect(Date.now() - started).toBeGreaterThanOrEqual(3 * ZERO_WAIT_POLL_MS - 20);
    expect(h.stdout()).toBe("done\n");
  });

  it("stops the command when interrupted and reports status 130", async () => {
    const h = harness(() => ({ hang: true }));
    const detach = new AbortController();
    const running = h.shell.runLine("sleep 100", detach.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    detach.abort();
    await running;
    expect(h.shell.status).toBe(DETACHED_STATUS);
    expect(h.executor.terminations).toEqual([
      { executionId: "exe-1", waitSeconds: 5, maxOutputBytes: 65_536, raw: true, verbose: true },
    ]);
    expect(h.stderr()).toBe("");
  });

  it("says so when an interrupted command's stop is not confirmed", async () => {
    const h = harness(() => ({ hang: true }));
    h.executor.onTerminate = (input) => ({
      executionId: input.executionId,
      status: "running",
      completionConfirmed: false,
    });
    const detach = new AbortController();
    const running = h.shell.runLine("sleep 100", detach.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    detach.abort();
    await running;
    expect(h.shell.status).toBe(DETACHED_STATUS);
    expect(h.stderr()).toContain("not confirmed yet");
  });

  it("reports a stop that fails", async () => {
    const h = harness(() => ({ hang: true }));
    h.executor.onTerminate = () => {
      throw new DomainError("EXECUTION_NOT_FOUND", "gone");
    };
    const detach = new AbortController();
    const running = h.shell.runLine("sleep 100", detach.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    detach.abort();
    await running;
    expect(h.shell.status).toBe(DETACHED_STATUS);
    expect(h.stderr()).toContain("could not be stopped: gone");
  });
});

describe("cd", () => {
  it("checks the target from / and moves to its physical path", async () => {
    const h = harness(cdAware({ "/mnt/archil/project": "/mnt/archil/project" }));
    await h.shell.runLine("cd project");
    expect(h.executor.execs[0]).toMatchObject({ command: "cd -- '/mnt/archil/project' && pwd -P", cwd: "/" });
    expect(h.shell.cwd).toBe("/mnt/archil/project");
    expect(h.shell.status).toBe(0);
    expect(h.stdout()).toBe("");
  });

  it("keeps the directory and prints the remote error when the target is missing", async () => {
    const h = harness(cdAware({}));
    await h.shell.runLine("cd nope");
    expect(h.shell.cwd).toBe("/mnt/archil");
    expect(h.shell.status).toBe(1);
    expect(h.stderr()).toBe("bash: cd: /mnt/archil/nope: No such file or directory\n");
  });

  it("returns to the start with no argument and to the previous directory with -", async () => {
    const h = harness(
      cdAware({ "/mnt/archil": "/mnt/archil", "/tmp/work": "/tmp/work", "/mnt/archil/a": "/mnt/archil/a" }),
    );
    await h.shell.runLine("cd /tmp/work");
    await h.shell.runLine("cd");
    expect(h.shell.cwd).toBe("/mnt/archil");
    await h.shell.runLine("cd -");
    expect(h.shell.cwd).toBe("/tmp/work");
    expect(h.stdout()).toBe("/tmp/work\n");
    await h.shell.runLine("cd ../../mnt/archil/a");
    expect(h.shell.cwd).toBe("/mnt/archil/a");
  });

  it("refuses cd - with no previous directory, extra arguments and expansions without running anything", async () => {
    const h = harness(cdAware({}));
    await h.shell.runLine("cd -");
    await h.shell.runLine("cd a b");
    await h.shell.runLine("cd $HOME");
    expect(h.executor.execs).toHaveLength(0);
    expect(h.stderr()).toBe(
      [
        "archil-mcp: cd: there is no previous directory.",
        "archil-mcp: cd: too many arguments.",
        "archil-mcp: cd: variables and command substitution are not expanded here; write the value literally.",
        "",
      ].join("\n"),
    );
    expect(h.shell.status).toBe(1);
  });

  it("uses the shell's cwd for later commands", async () => {
    const h = harness(cdAware({ "/mnt/archil/a": "/mnt/archil/a" }));
    await h.shell.runLine("cd a");
    await h.shell.runLine("ls");
    expect(h.executor.execs[1]?.cwd).toBe("/mnt/archil/a");
  });
});

describe("local built-ins", () => {
  it("prints the directory, help and prompt without compute", async () => {
    const h = harness();
    await h.shell.runLine("pwd");
    await h.shell.runLine("help");
    expect(h.stdout()).toBe(`/mnt/archil\n${SHELL_HELP}`);
    expect(h.executor.execs).toHaveLength(0);
    expect(h.shell.prompt()).toBe("archil:/mnt/archil$ ");
    h.shell.status = 3;
    expect(h.shell.prompt()).toBe("archil:/mnt/archil [3]$ ");
  });

  it("sets, lists and removes exported variables", async () => {
    const h = harness();
    await h.shell.runLine("export B='it''s' A=1");
    await h.shell.runLine("export");
    expect(h.stdout()).toBe("export A='1'\nexport B='its'\n");
    await h.shell.runLine("unset A");
    expect([...h.shell.exports]).toEqual([["B", "its"]]);
  });

  it.each([
    ["export 1A=x", 'export: "1A" is not a valid variable name.'],
    ["export ARCHIL_MCP_INTERNAL_X=1", 'export: "ARCHIL_MCP_INTERNAL_X" is not a valid variable name.'],
    ["export NAME", "export: NAME needs a value, written as NAME=value."],
    ["export PATH=/x", EXPORT_PATH_REFUSAL],
    ["export A=1 PATH=/x", EXPORT_PATH_REFUSAL],
    ["unset a-b", 'unset: "a-b" is not a valid variable name.'],
  ])("rejects %j", async (line, message) => {
    const h = harness();
    await h.shell.runLine(line);
    expect(h.stderr()).toBe(`archil-mcp: ${message}\n`);
    expect(h.shell.status).toBe(1);
    expect(h.shell.exports.size).toBe(0);
  });

  it.each([
    "export PATH=$PATH:/mnt/archil/bin",
    "export PATH=/mnt/archil/bin:$PATH",
    'export PATH="$(pwd)/bin"',
    "export PATH",
    "export A=1 PATH=/x",
  ])("gives %j the same PATH refusal, literal or expanded", async (line) => {
    const h = harness();
    await h.shell.runLine(line);
    expect(h.stderr()).toBe(`archil-mcp: ${EXPORT_PATH_REFUSAL}\n`);
    expect(EXPORT_PATH_REFUSAL).toContain("PATH=/dir:$PATH cmd");
    expect(EXPORT_PATH_REFUSAL).toContain('the path setting (--path or "path" in archil-mcp.json)');
    expect(h.shell.status).toBe(1);
    expect(h.shell.exports.size).toBe(0);
    expect(h.executor.execs).toHaveLength(0);
  });

  it("still refuses other expanded export values without a PATH hint", async () => {
    const h = harness();
    await h.shell.runLine("export A=$HOME");
    expect(h.stderr()).toBe(
      "archil-mcp: export: variables and command substitution are not expanded here; write the value literally.\n",
    );
  });

  it("exits with the given status or the last one", async () => {
    const h = harness(() => ({ pages: [[]], final: { exitCode: 4 } }));
    expect(await h.shell.runLine("exit 3")).toEqual({ kind: "exit", status: 3 });
    await h.shell.runLine("false");
    expect(await h.shell.runLine("exit")).toEqual({ kind: "exit", status: 4 });
    expect(await h.shell.runLine("quit")).toEqual({ kind: "exit", status: 4 });
    expect(await h.shell.runLine("exit x")).toEqual({ kind: "continue" });
    expect(h.stderr()).toBe("archil-mcp: exit: x: numeric argument required.\n");
  });
});

describe("state changes against the real execution manager", () => {
  const managers: Harness[] = [];
  afterEach(() => {
    for (const created of managers.splice(0)) created.dispose();
  });

  /**
   * Build a shell over a real execution manager whose reads may wait the full 20 seconds.
   *
   * @param process - The remote process every started command runs as
   * @param wrap - Interposes on the shell's calls to the manager; by default the manager itself
   * @returns The shell, its manager harness and its collected stdout
   */
  function realShell(process: () => FakeProcess, wrap: (executor: ShellExecutor) => ShellExecutor = (e) => e) {
    const manager = createHarness({ config: { maxWaitSeconds: 20 } });
    managers.push(manager);
    manager.serverless.onStart = process;
    const out: string[] = [];
    const shell = new Shell({
      executor: wrap(manager.manager),
      stdout: { write: (text) => void out.push(text) },
      stderr: { write: () => undefined },
      workdir: "/mnt/archil",
      vcpuCount: 2,
      memSizeMib: 4096,
      timeoutSeconds: 300,
      maxWaitSeconds: 20,
    });
    return { shell, manager, stdout: () => out.join("") };
  }

  it("reports a silent command that ends during a read without waiting out the read", async () => {
    const h = realShell(() => new FakeProcess().finishLater({ status: "completed", exitCode: 3, reason: null }, 300));
    const started = Date.now();
    await h.shell.runLine("sleep 0.3");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(h.shell.status).toBe(3);
  });

  it("reports a command that ended between two reads at once", async () => {
    // The output arrives after the start returns, so the shell's first read is the one that carries it.
    const process = new FakeProcess();
    const readTimes: number[] = [];
    let harnessRef: Harness | undefined;
    const h = realShell(
      () => {
        setTimeout(() => process.emit("stdout", "done\n"), 100);
        return process;
      },
      (executor) => ({
        execCommand: (input, signal) => executor.execCommand(input, signal),
        terminateProcess: (input, signal) => executor.terminateProcess(input, signal),
        async readProcess(input, signal, options) {
          const began = Date.now();
          const record = await executor.readProcess(input, signal, options);
          readTimes.push(Date.now() - began);
          if (readTimes.length === 1) {
            // End the command after the first read returns and before the shell's next read begins.
            process.finish({ status: "completed", exitCode: 0, reason: null });
            const manager = harnessRef?.manager;
            if (manager === undefined) throw new Error("harness not ready");
            await until(
              async () =>
                (
                  await manager.readProcess({
                    executionId: input.executionId,
                    from: "end",
                    waitSeconds: 0,
                    maxOutputBytes: 1024,
                    raw: true,
                    verbose: true,
                  })
                ).status === "exited",
            );
          }
          return record;
        },
      }),
    );
    harnessRef = h.manager;
    await h.shell.runLine("echo done");
    expect(readTimes.length).toBeGreaterThanOrEqual(2);
    expect(readTimes[0]).toBeLessThan(2000);
    expect(readTimes[1]).toBeLessThan(1000);
    expect(h.shell.status).toBe(0);
    expect(h.stdout()).toBe("done\n");
  });
});

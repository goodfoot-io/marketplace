/**
 * Live gates: launches (1), durability (3), fresh execution (4),
 * manager portability with the default image (5), stdin and terminal (9).
 *
 * @summary Live gates for launches, durability, fresh execution, portability and stdin against real executions
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Archil, Disk } from "disk";
import { afterAll, beforeAll, describe, it } from "vitest";
import { ArchilServerless } from "../../src/adapters/archil.js";
import { DEFAULT_BASE_IMAGE, REGION_CONTROL_URLS } from "../../src/config.js";
import { exitStatusPath, ObjectExitStatusStore } from "../../src/exit-status.js";
import { ObjectClient } from "../../src/object-client.js";
import { buildBootstrap } from "../../src/runtime.js";
import {
  archilClient,
  type Credentials,
  createDisk,
  errorCode,
  LiveServer,
  loadCredentials,
  type Result,
  sleep,
  teardown,
  tempDir,
  textOf,
} from "./harness.js";

let credentials: Credentials;
let archil: Archil;
let disk: Disk;
let server: LiveServer;

beforeAll(async () => {
  credentials = loadCredentials();
  archil = archilClient(credentials);
  disk = await createDisk(archil, "exec");
  server = await LiveServer.start(credentials, disk.id);
});

afterAll(async () => {
  await server?.close();
  await teardown(disk);
});

describe.concurrent("gate 1: launches", () => {
  it.for<[string, Record<string, unknown>]>([
    ["default budget", {}],
    ["1801-second budget", { timeoutSeconds: 1801 }],
    ["day-long budget", { timeoutSeconds: 86_400 }],
  ])("%s runs serverless", async ([, extra], { expect }) => {
    const started = await server.call("exec_command", { command: "pwd; echo ok", ...extra });
    const { last, output } = await server.complete(started);
    expect(last).toMatchObject({
      status: "exited",
      exitCode: 0,
      cleanup: { status: "notRequired" },
      completionConfirmed: true,
    });
    expect(output).toBe("/mnt/archil\nok\n");
  });

  it("reports Archil's refusal of a budget over its own limit", async ({ expect }) => {
    const refused = await server.call("exec_command", {
      command: "echo ran > over-budget.txt",
      timeoutSeconds: 86_401,
    });
    expect(refused).toMatchObject({ status: "failedToStart", startError: { code: "PROVIDER_REJECTED" } });
    expect(String((refused.startError as { message: string }).message)).toContain("timeout_seconds");
    expect(errorCode(await server.call("stat_file", { path: "over-budget.txt" }))).toBe("NOT_FOUND");
  });

  it("stdin runs serverless and ends at EOF", async ({ expect }) => {
    const started = await server.call("exec_command", { command: "cat", stdin: true, timeoutSeconds: 120 });
    expect(started).toMatchObject({ stdinOpen: true, cleanup: { status: "notRequired" } });
    const write = await server.call("write_stdin", {
      executionId: started.executionId,
      data: "piped\n",
      closeStdin: true,
    });
    expect(write.deliveryStatus).toBe("handedOff");
    const { last, output } = await server.complete(started);
    expect(output).toBe("piped\n");
    expect(last).toMatchObject({
      exitCode: 0,
      cleanup: { status: "notRequired" },
      durability: { status: "confirmed" },
    });
  });

  it("terminal runs serverless", async ({ expect }) => {
    const started = await server.call("exec_command", {
      command: "tty; stty size",
      terminal: true,
      timeoutSeconds: 120,
    });
    expect(started).toMatchObject({ terminal: true });
    const { last, output } = await server.complete(started);
    expect(output).toContain("/dev/pts/");
    expect(output).toContain("24 80");
    expect(last).toMatchObject({ exitCode: 0, cleanup: { status: "notRequired" } });
    expect((last.output as { stream: string }[]).every((event) => event.stream === "terminal")).toBe(true);
  });
});

describe.concurrent("gate 3: durability", () => {
  /**
   * Whether nothing was written for the execution under the tools directory's former barrier path.
   *
   * @param executionId - Execution to look for
   * @returns True when the path does not exist on the disk
   */
  async function nothingWrittenAfter(executionId: string): Promise<boolean> {
    const read = await server.call("read_file", { path: `.tools/.archil-mcp/barriers/${executionId}` });
    return read.isError && errorCode(read) === "NOT_FOUND";
  }

  it("confirms serverless durability from Archil's commit guarantee", async ({ expect }) => {
    const started = await server.call("exec_command", { command: "printf durable > durable-serverless.txt" });
    const { last } = await server.complete(started);
    expect(last.durability).toMatchObject({ status: "confirmed" });
    expect(String((last.durability as { detail: string }).detail)).toMatch(/documented guarantee/u);
    // Nothing is written after a serverless command, and its write is visible at once.
    expect(await nothingWrittenAfter(String(started.executionId))).toBe(true);
    const read = await server.call("read_file", { path: "durable-serverless.txt" });
    expect(read.content).toBe("durable");
  });
});

describe.concurrent("gate 4: fresh execution", () => {
  const plant =
    "echo private > /tmp/fresh-marker; nohup sleep 300 >/dev/null 2>&1 & echo shared > fresh-shared; echo planted";
  const probe =
    "if [ -e /tmp/fresh-marker ]; then echo tmp:present; else echo tmp:absent; fi; " +
    "n=0; for p in /proc/[0-9]*; do c=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null); case \"$c\" in 'sleep 300 ') n=$((n+1));; esac; done; echo sleepers:$n; " +
    "cat fresh-shared";

  it("serverless executions share only the workspace", async ({ expect }) => {
    const first = await server.complete(await server.call("exec_command", { command: plant, timeoutSeconds: 60 }));
    expect(first.output).toBe("planted\n");
    const second = await server.complete(await server.call("exec_command", { command: probe, timeoutSeconds: 60 }));
    expect(second.output).toBe("tmp:absent\nsleepers:0\nshared\n");
  });
});

describe("gate 5: shared npm tools with the default image", () => {
  it("installs a global npm command once and runs it from a later command", async ({ expect }) => {
    const install = await server.complete(
      await server.call("exec_command", {
        command: "npm install --global json@11.0.0 2>&1 | tail -3; command -v json",
      }),
    );
    expect(install.last.exitCode).toBe(0);
    expect(install.output).toContain("/mnt/archil/.tools/npm/bin/json");

    const later = await server.complete(await server.call("exec_command", { command: "json --version" }));
    expect(later.output).toContain("json 11.0.0");

    const listing = await server.call("list_processes", { includeServerInfo: true });
    expect(listing.capabilities).toEqual({ stdin: true, terminal: { supported: true, cols: 80, rows: 24 } });
  });
});

describe.concurrent("gate 9: stdin and terminal", () => {
  it("delivers pipe input, replays a write identity and rejects a conflicting one", async ({ expect }) => {
    const started = await server.call("exec_command", {
      command: "read -r first; echo got:$first; cat",
      stdin: true,
      timeoutSeconds: 120,
    });
    const first = await server.call("write_stdin", { executionId: started.executionId, data: "x\n", writeId: "w-1" });
    expect(first).toMatchObject({ deliveryStatus: "handedOff", replayed: false, bytesAccepted: 2 });
    const replay = await server.call("write_stdin", { executionId: started.executionId, data: "x\n", writeId: "w-1" });
    expect(replay).toMatchObject({ replayed: true, deliveryStatus: "handedOff" });
    const conflict = await server.call("write_stdin", {
      executionId: started.executionId,
      data: "y\n",
      writeId: "w-1",
    });
    expect(errorCode(conflict)).toBe("WRITE_CONFLICT");
    const last = await server.call("write_stdin", {
      executionId: started.executionId,
      data: "rest\n",
      closeStdin: true,
      writeId: "w-2",
    });
    expect(last.deliveryStatus).toBe("handedOff");
    const closed = await server.call("write_stdin", { executionId: started.executionId, data: "late\n" });
    expect(errorCode(closed)).toBe("STDIN_CLOSED");
    const { output, last: final } = await server.complete(started);
    expect(output).toBe("got:x\nrest\n");
    expect(final.exitCode).toBe(0);
  });

  it("rejects input for an execution started without it", async ({ expect }) => {
    const started = await server.call("exec_command", { command: "echo no-input" });
    const write = await server.call("write_stdin", { executionId: started.executionId, data: "x" });
    expect(errorCode(write)).toBe("STDIN_UNAVAILABLE");
    await server.complete(started);
  });

  it("drives a terminal program and refuses pipe-style EOF on a terminal", async ({ expect }) => {
    const started = await server.call("exec_command", {
      command: "printf 'name? '; read -r name; echo hello $name",
      terminal: true,
      timeoutSeconds: 120,
    });
    const eof = await server.call("write_stdin", {
      executionId: started.executionId,
      data: "ignored",
      closeStdin: true,
    });
    expect(errorCode(eof)).toBe("TERMINAL_EOF_UNSUPPORTED");
    const write = await server.call("write_stdin", { executionId: started.executionId, data: "bob\r" });
    expect(write.deliveryStatus).toBe("handedOff");
    const { output, last } = await server.complete(started);
    expect(output).toContain("hello bob");
    expect(output).not.toContain("ignored");
    expect(last).toMatchObject({ exitCode: 0, terminal: true });
  });

  it("interrupts a terminal program with Ctrl-C sent as base64", async ({ expect }) => {
    const started = await server.call("exec_command", {
      command: "trap 'echo caught; exit 7' INT; echo ready; while :; do sleep 0.2; done",
      terminal: true,
      timeoutSeconds: 120,
    });
    await server.until(started, (result) => textOf(result).includes("ready") || result.status === "exited");
    const write = await server.call("write_stdin", {
      executionId: started.executionId,
      data: "Aw==",
      encoding: "base64",
    });
    expect(write.deliveryStatus).toBe("handedOff");
    const { last, output } = await server.complete(started);
    expect(output).toContain("caught");
    expect(last).toMatchObject({ status: "exited", exitCode: 7, stopReason: null, cleanup: { status: "notRequired" } });
  });
});

describe.concurrent("guest environment", () => {
  // Bash indirect expansion, kept out of a template literal.
  const value = "$" + "{!name-unset}";
  const probe = `for name in PAGER GIT_PAGER GH_PAGER MANPAGER GIT_TERMINAL_PROMPT DEBIAN_FRONTEND PIP_PROGRESS_BAR TQDM_DISABLE NO_COLOR LANG; do printf "%s=%s\\n" "$name" "${value}"; done`;

  it("sets the non-interactive defaults, which env overrides", async ({ expect }) => {
    const plain = await server.complete(await server.call("exec_command", { command: probe }));
    for (const line of [
      "PAGER=cat",
      "GIT_PAGER=cat",
      "GH_PAGER=cat",
      "MANPAGER=cat",
      "GIT_TERMINAL_PROMPT=0",
      "DEBIAN_FRONTEND=noninteractive",
      "PIP_PROGRESS_BAR=off",
      "TQDM_DISABLE=1",
      "NO_COLOR=1",
    ])
      expect(plain.output).toContain(`${line}\n`);
    // The image's own LANG is kept; C.UTF-8 fills in only when it sets none.
    expect(plain.output).toMatch(/^LANG=\S+$/mu);
    const overridden = await server.complete(
      await server.call("exec_command", { command: probe, env: { PAGER: "less", NO_COLOR: "" } }),
    );
    expect(overridden.output).toContain("PAGER=less\n");
    expect(overridden.output).toContain("\nNO_COLOR=\n");
    expect(overridden.output).toContain("GIT_PAGER=cat\n");
  });

  it("leaves colour to a terminal program", async ({ expect }) => {
    const started = await server.call("exec_command", { command: probe, terminal: true, timeoutSeconds: 60 });
    const { output } = await server.complete(started);
    expect(output).toContain("PAGER=cat\n");
    expect(output).toContain("NO_COLOR=unset\n");
  });
});

describe.concurrent("shell behavior", () => {
  it("carries a 60 KiB command in the launch environment and runs it with pipefail, outside every argv", async ({
    expect,
  }) => {
    const marker = `amcp-live-marker-${String(Date.now())}`;
    // A long comment holds the size; the marker appears only in the command's own text.
    const command = [
      `# ${marker} ${"x".repeat(60 * 1024)}`,
      `pkill -f ${marker}; echo "pkill=$?"`,
      "false | true",
    ].join("\n");
    const { last, output } = await server.complete(await server.call("exec_command", { command }));
    expect(output).toBe("pkill=1\n");
    expect(last).toMatchObject({ status: "exited", exitCode: 1 });
  });

  it("survives pkill -f of its own working directory or the tools directory, which no argv names", async ({
    expect,
  }) => {
    const directory = `pkill-cwd-${String(Date.now())}`;
    await server.complete(await server.call("exec_command", { command: `mkdir -p ${directory}`, timeoutSeconds: 60 }));
    const { last, output } = await server.complete(
      await server.call("exec_command", {
        command: `pkill -f "$PWD"; echo "cwd=$?"; pkill -f /mnt/archil/.tools; echo "tools=$?"`,
        cwd: `/mnt/archil/${directory}`,
        timeoutSeconds: 60,
      }),
    );
    // Exit 1 from pkill means no process matched, so the command, its shells and the launcher all kept running.
    expect(output).toBe("cwd=1\ntools=1\n");
    expect(last).toMatchObject({ status: "exited", exitCode: 0 });
  });

  it("names a signal that ends the command and keeps the wrapper out of its stderr", async ({ expect }) => {
    const { last, output } = await server.complete(
      await server.call("exec_command", { command: "echo before; kill -BUS $$" }),
    );
    expect(output).toBe("before\n");
    expect(last).toMatchObject({
      status: "exited",
      exitCode: 135,
      // The command ran kill itself, so the reason also says it may have stopped its own shell.
      exitReason:
        "Killed by SIGBUS (signal 7), reported as exit code 135 (the command ran kill, pkill or killall, which may have stopped its own shell)",
    });
  });
});

describe.concurrent("model-facing results", () => {
  it("returns a compact page and the end of long output", async ({ expect }) => {
    const started = await server.call("exec_command", {
      command: "seq 1 20000; echo FAILED: the last line; exit 3",
      verbose: false,
    });
    const { last } = await server.complete(started);
    const tail = await server.call("read_process", {
      executionId: started.executionId,
      from: "end",
      maxOutputBytes: 200,
      verbose: false,
    });
    expect(last).toMatchObject({ status: "exited", exitCode: 3 });
    expect(tail).toMatchObject({ status: "exited", exitCode: 3, hasMoreOutput: false });
    expect(tail).not.toHaveProperty("serverInstanceId");
    expect(Number(tail.skippedBytes)).toBeGreaterThan(100_000);
    expect(textOf(tail)).toContain("FAILED: the last line\n");
    expect(textOf(tail)).toMatch(/^\d+\n/u);
  });

  it("returns the program's reply from write_stdin", async ({ expect }) => {
    const started = await server.call("exec_command", {
      command: "while read -r line; do echo got:$line; done",
      stdin: true,
      timeoutSeconds: 120,
      verbose: false,
    });
    const reply = await server.call("write_stdin", {
      executionId: started.executionId,
      data: "one\n",
      waitSeconds: 10,
      verbose: false,
    });
    expect(reply).toMatchObject({ resultKind: "input", deliveryStatus: "handedOff" });
    expect(textOf(reply)).toBe("got:one\n");
    await server.call("write_stdin", { executionId: started.executionId, closeStdin: true });
    await server.complete(started);
  });

  it("delivers control characters written as JSON string escapes byte for byte", async ({ expect }) => {
    const started = await server.call("exec_command", {
      command: "od -An -tx1 | tr -s ' '",
      stdin: true,
      timeoutSeconds: 120,
    });
    const write = await server.call("write_stdin", {
      executionId: started.executionId,
      data: "\u0003\u0004",
      closeStdin: true,
    });
    expect(write.deliveryStatus).toBe("handedOff");
    const { output, last } = await server.complete(started);
    expect(output.trim()).toBe("03 04");
    expect(last.exitCode).toBe(0);
  });

  it("cleans terminal output unless raw is requested", async ({ expect }) => {
    const started = await server.call("exec_command", {
      command: "printf '\\033[31mred\\033[0m\\n'; printf 'step 1\\rstep 2\\n'",
      terminal: true,
      timeoutSeconds: 60,
    });
    const { output } = await server.complete(started);
    expect(output).toBe("red\nstep 2\n");
    const raw = await server.call("read_process", { executionId: started.executionId, from: "start", raw: true });
    expect(textOf(raw)).toContain("\u001b[31mred");
  });
});

/**
 * Condense a tool result to one line for assertion failure messages.
 *
 * @param result - Tool result whose status, exit code and text to show
 * @returns Status, exit code and the first 80 characters of the result text
 */
export function summary(result: Result): string {
  return `${String(result.status)} exit=${String(result.exitCode)} ${textOf(result).slice(0, 80)}`;
}

describe("exit-status files and earlier instances", () => {
  /**
   * The plain text of a tool call, for results the live parser does not break into fields.
   *
   * @param target - Server to call
   * @param name - Tool to call
   * @param args - Tool arguments
   * @returns The result's text
   */
  async function rawText(target: LiveServer, name: string, args: Record<string, unknown>): Promise<string> {
    const response = (await target.client.callTool({ name, arguments: args }, { timeout: 120_000 })) as {
      content: { text?: string }[];
    };
    return response.content.map((item) => item.text ?? "").join("");
  }

  it("leaves an exit-status file after a command, which the server removes after a normal exit", async ({ expect }) => {
    // The bootstrap alone, run as the server runs it, leaves the file with the command's status and end time.
    const executionId = `exe-livecheck-${Date.now().toString(16)}`;
    const bootstrap = buildBootstrap({
      executionId,
      command: "echo checked; exit 7",
      cwd: "/mnt/archil",
      envOverrides: {},
      stdinOpen: false,
      terminal: false,
      toolsDir: "/mnt/archil/.tools",
      serverInstanceId: "srv-livecheck",
    });
    const process = await new ArchilServerless(archil, disk.id).start({
      script: bootstrap.script,
      env: bootstrap.env,
      vcpuCount: 2,
      memSizeMib: 4096,
      timeoutSeconds: 120,
      terminal: false,
      image: { kind: "baseImage", ref: DEFAULT_BASE_IMAGE, source: "default" },
    });
    for await (const _ of process.output()) {
      // Drain the stream so the exit frame arrives.
    }
    expect(await process.wait()).toMatchObject({ exitCode: 7 });
    const left = exitStatusPath("/mnt/archil/.tools", "srv-livecheck", executionId);
    // read_file prints the file's content after its `Content:` line.
    expect(await rawText(server, "read_file", { path: left })).toMatch(/\n7 \d+\n?$/u);

    // A removal says whether there was a file, which the server's removal log relies on.
    const store = new ObjectExitStatusStore(
      new ObjectClient({
        baseUrl: (REGION_CONTROL_URLS[credentials.region] ?? "").replace(/^https:\/\/control\./u, "https://s3."),
        diskId: disk.id,
        apiKey: credentials.apiKey,
      }),
      "/mnt/archil/.tools",
    );
    expect(await store.remove("srv-livecheck", executionId)).toBe(true);
    expect(await store.remove("srv-livecheck", executionId)).toBe(false);

    // Through the server, the file of a command whose exit frame arrived is deleted in the background:
    // the log says the disk held it, and it is gone.
    const started = await server.call("exec_command", { command: "echo normal" });
    const { last } = await server.complete(started);
    expect(last).toMatchObject({ status: "exited", exitCode: 0 });
    const removal = (): Record<string, unknown> | undefined =>
      readFileSync(join(server.stateDir, "diag.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((event) => event.event === "execution.exit_status_removed" && event.executionId === started.executionId);
    const deadline = Date.now() + 30_000;
    while (removal() === undefined && Date.now() < deadline) await sleep(500);
    expect(removal()).toMatchObject({ existed: true });
    const own = exitStatusPath("/mnt/archil/.tools", String(last.serverInstanceId), String(started.executionId));
    expect(errorCode(await server.call("stat_file", { path: own }))).toBe("NOT_FOUND");
  });

  it("lists and reads, by ID, the executions of an earlier server over the same state directory", async ({
    expect,
  }) => {
    const stateDir = tempDir("restart");
    const earlier = await LiveServer.start(credentials, disk.id, [], stateDir);
    let executionId = "";
    try {
      const started = await earlier.call("exec_command", {
        command: "echo before-restart; exit 4",
        label: "restart-check",
        operationId: "op-restart-check",
      });
      executionId = String(started.executionId);
      const { last } = await earlier.complete(started);
      expect(last).toMatchObject({ status: "exited", exitCode: 4 });
    } finally {
      await earlier.close();
    }

    const later = await LiveServer.start(credentials, disk.id, [], stateDir);
    try {
      const listing = await rawText(later, "list_processes", { includeCompleted: true });
      expect(listing).toContain(executionId);
      expect(listing).toContain("from an earlier server instance, no output kept");
      const read = await later.call("read_process", { executionId });
      expect(errorCode(read)).toBeUndefined();
      expect(read).toMatchObject({ status: "exited", exitCode: 4 });
      const bySuffix = await later.call("read_process", { executionId: executionId.slice(-8) });
      expect(bySuffix).toMatchObject({ executionId, exitCode: 4 });
      const lookup = await later.call("list_processes", { operationId: "op-restart-check" });
      expect(lookup.operation).toMatchObject({ operationId: "op-restart-check" });
      expect(String((lookup.operation as { status: string }).status)).toMatch(/^found/u);
    } finally {
      await later.close();
    }
  });
});

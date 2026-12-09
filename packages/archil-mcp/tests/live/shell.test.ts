/**
 * Live gate for `archil-mcp shell`: script mode, one-shot commands, builtins,
 * fresh environments, shared files with the MCP server, state-directory
 * isolation and locking, Archil check failures, help and timeouts.
 *
 * @summary Live end-to-end tests of the archil-mcp shell against real Archil resources
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Archil, Disk } from "disk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  archilClient,
  type Credentials,
  createDisk,
  LiveServer,
  liveSandboxes,
  loadCredentials,
  MAIN,
  NEUTRAL_CWD,
  OWNER_LABEL,
  ownerIdOf,
  serverEnv,
  teardown,
  tempDir,
} from "./harness.js";

let credentials: Credentials;
let archil: Archil;
let disk: Disk;
const owners: string[] = [];
const stateDirs: string[] = [];

beforeAll(async () => {
  credentials = loadCredentials();
  archil = archilClient(credentials);
  disk = await createDisk(archil, "shell");
});

afterAll(async () => {
  for (const dir of stateDirs) if (existsSync(join(dir, "owner.json"))) owners.push(ownerIdOf(dir));
  await teardown(archil, owners, disk);
});

interface ShellRun {
  code: number | null;
  stdout: string;
  stderr: string;
  stateDir: string;
}

function spawnShell(
  args: string[],
  options: { stateDir?: string | null; env?: Record<string, string> } = {},
): { child: ChildProcessWithoutNullStreams; stateDir: string; done: Promise<ShellRun> } {
  const stateDir = options.stateDir === undefined ? tempDir("shell-state") : (options.stateDir ?? "");
  if (stateDir !== "") stateDirs.push(stateDir);
  const stateArgs = options.stateDir === null ? [] : [`--state-dir=${stateDir}`];
  const child = spawn(process.execPath, [MAIN, "shell", `--disk-id=${disk.id}`, ...stateArgs, ...args], {
    cwd: NEUTRAL_CWD,
    env: options.env ?? serverEnv(credentials),
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const done = new Promise<ShellRun>((resolve) =>
    child.once("close", (code) => resolve({ code, stdout, stderr, stateDir })),
  );
  return { child, stateDir, done };
}

/**
 * Run the shell with `script` on stdin (script mode) and wait for it to exit.
 *
 * @param args - Command-line arguments passed to the shell
 * @param script - Text written to standard input before it is closed
 * @param options - Process settings
 * @param options.stateDir - State directory to use; undefined creates a fresh temporary one and null omits `--state-dir` so the shell uses its default
 * @param options.env - Extra environment variables for the process
 * @returns The exit code with the collected stdout, stderr and state directory
 */
async function runShell(
  args: string[],
  script = "",
  options: { stateDir?: string | null; env?: Record<string, string> } = {},
): Promise<ShellRun> {
  const run = spawnShell(args, options);
  run.child.stdin.end(script);
  return run.done;
}

/**
 * Gate 9: nothing owned by this shell is left behind.
 *
 * @param stateDir - State directory whose owner ID and ledger are inspected; no live sandbox may carry that owner label and the ledger must be empty
 */
async function expectClean(stateDir: string): Promise<void> {
  const owner = ownerIdOf(stateDir);
  expect(await liveSandboxes(archil, { [OWNER_LABEL]: owner })).toEqual([]);
  const ledger = JSON.parse(readFileSync(join(stateDir, "ledger.json"), "utf8")) as { entries: unknown[] };
  expect(ledger.entries).toEqual([]);
}

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line !== "");
}

describe("archil-mcp shell", () => {
  it("runs a script with builtins, shared tools and per-line status (case 1)", async () => {
    const script = [
      "pwd",
      "mkdir -p work/sub && echo hello > work/sub/a.txt",
      "cd work/sub",
      "pwd",
      "cat a.txt",
      "export GREETING='hi there'",
      'echo "$GREETING"',
      "unset GREETING",
      'test -n "$GREETING" && echo "[set]" || echo "[unset]"',
      "cd /nonexistent",
      "pwd",
      "cd -",
      "echo err >&2",
      "node --version",
      "npm install --global json@11.0.0 >/dev/null 2>&1 && json --version | head -n 1",
      "exit 3",
      "echo never",
      "",
    ].join("\n");
    const run = await runShell([], script);
    const out = lines(run.stdout);
    expect(out.slice(0, 8)).toEqual([
      "/mnt/archil",
      "/mnt/archil/work/sub",
      "hello",
      "hi there",
      "[unset]",
      "/mnt/archil/work/sub",
      "/mnt/archil",
      expect.stringMatching(/^v\d+\.\d+\.\d+$/u),
    ]);
    expect(out[8]).toMatch(/11\.0\.0/u);
    expect(out).toHaveLength(9);
    expect(run.stdout).not.toContain("never");
    const err = lines(run.stderr);
    const cdFailure = err.findIndex((line) => line.includes("/nonexistent"));
    expect(cdFailure).toBeGreaterThanOrEqual(0);
    expect(err.indexOf("err")).toBeGreaterThan(cdFailure);
    expect(run.code).toBe(3);
    await expectClean(run.stateDir);
  });

  it("runs one command with --command and exits with its status (case 2)", async () => {
    const listed = await runShell(["--command=ls /mnt/archil/work/sub"]);
    expect(lines(listed.stdout)).toEqual(["a.txt"]);
    expect(listed.code).toBe(0);
    expect((await runShell(["--command=exit 7"])).code).toBe(7);
    const failed = await runShell(["--command=false"]);
    expect(failed.code).toBe(1);
    await expectClean(failed.stateDir);
  });

  it("gives every command a fresh environment (case 3)", async () => {
    const run = await runShell(
      [],
      [
        "echo x > /tmp/f",
        "test -f /tmp/f || echo gone",
        "sleep 100 & echo started",
        "for f in /proc/[0-9]*/comm; do cat \"$f\"; done 2>/dev/null | grep -c '^sleep$' || true",
        "",
      ].join("\n"),
    );
    expect(lines(run.stdout)).toEqual(["gone", "started", "0"]);
    expect(run.code).toBe(0);
    await expectClean(run.stateDir);
  });

  it("shares files with the MCP server's file tools in both directions (case 4)", async () => {
    const server = await LiveServer.start(credentials, disk.id);
    owners.push(server.ownerId);
    try {
      const written = await server.call("write_file", { path: "share/from-server.txt", content: "from server\n" });
      expect(written.isError).toBe(false);
      const read = await runShell(["--command=cat share/from-server.txt && echo from shell > share/from-shell.txt"]);
      expect(read.stdout).toBe("from server\n");
      expect(read.code).toBe(0);
      const back = await server.call("read_file", { path: "share/from-shell.txt" });
      expect(back.content).toBe("from shell\n");
      await expectClean(read.stateDir);
    } finally {
      await server.close();
    }
  });

  it("uses its own default state directory and refuses a locked one (case 5)", async () => {
    const xdg = tempDir("xdg");
    const env = { ...serverEnv(credentials), XDG_STATE_HOME: xdg };
    const server = spawn(process.execPath, [MAIN, `--disk-id=${disk.id}`], { cwd: NEUTRAL_CWD, env, stdio: "pipe" });
    let serverOut = "";
    let serverErr = "";
    server.stderr.on("data", (chunk: Buffer) => {
      serverErr += chunk.toString("utf8");
    });
    const initialized = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not initialize: ${serverErr}`)), 60_000);
      server.stdout.on("data", (chunk: Buffer) => {
        serverOut += chunk.toString("utf8");
        if (serverOut.includes('"id":1')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    server.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "shell-live", version: "0" } },
      })}\n`,
    );
    const serverExit = new Promise<number | null>((resolve) => server.once("exit", (code) => resolve(code)));
    try {
      await initialized;
      const serverState = join(xdg, "archil-mcp", disk.id);
      owners.push(ownerIdOf(serverState));
      const alongside = await runShell(["--command=pwd"], "", { stateDir: null, env });
      expect(alongside.stderr).toBe("");
      expect(alongside.stdout).toBe("/mnt/archil\n");
      expect(alongside.code).toBe(0);
      const shellState = join(xdg, "archil-mcp", `${disk.id}-shell`);
      expect(existsSync(join(shellState, "owner.json"))).toBe(true);
      stateDirs.push(shellState);
      await expectClean(shellState);
    } finally {
      server.stdin.end();
      expect(await serverExit).toBe(0);
    }

    const holder = spawnShell([]);
    try {
      const deadline = Date.now() + 60_000;
      while (!existsSync(join(holder.stateDir, "owner.json")) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 250));
      // The holder takes the lock before it checks Archil, so give it time to finish starting.
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const second = await runShell(["--command=pwd"], "", { stateDir: holder.stateDir });
      expect(second.code).toBe(1);
      expect(second.stderr).toMatch(/^archil-mcp: .*is locked by another live server/u);
    } finally {
      holder.child.stdin.end();
    }
    expect((await holder.done).code).toBe(0);
  });

  it("fails the first remote command on a wrong disk without leaking the key (case 6)", async () => {
    const state = tempDir("shell-bad");
    const bad = spawn(
      process.execPath,
      // `pwd` is a built-in that needs no Archil access; `ls` runs remotely, so it awaits the checks.
      [MAIN, "shell", "--disk-id=dsk-00000000000000ff", `--state-dir=${state}`, "--command=ls"],
      { cwd: NEUTRAL_CWD, env: serverEnv(credentials), stdio: "pipe" },
    );
    let stdout = "";
    let stderr = "";
    bad.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    bad.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    bad.stdin.end();
    const code = await new Promise<number | null>((resolve) => bad.once("close", resolve));
    expect(code).toBe(1);
    expect(stderr).toMatch(/^archil-mcp: disk dsk-00000000000000ff was not found in /u);
    expect(stdout).toBe("");
    expect(stdout + stderr).not.toContain(credentials.apiKey);
  });

  it("prints help without credentials (case 7)", async () => {
    const help = spawn(process.execPath, [MAIN, "shell", "--help"], {
      cwd: NEUTRAL_CWD,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tempDir("home") },
      stdio: "pipe",
    });
    let stdout = "";
    help.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    help.stdin.end();
    const code = await new Promise<number | null>((resolve) => help.once("close", resolve));
    expect(code).toBe(0);
    expect(stdout).toContain("shell");
  });

  it("exits 124 when a command reaches its deadline (case 8)", async () => {
    const started = Date.now();
    const run = await runShell(["--timeout-seconds=3", "--command=sleep 20"]);
    expect(run.code).toBe(124);
    expect(Date.now() - started).toBeLessThan(60_000);
    await expectClean(run.stateDir);
  });
});

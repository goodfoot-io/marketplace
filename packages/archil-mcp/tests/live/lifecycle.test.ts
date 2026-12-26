/**
 * Live gates: cancellation and timeout (6), faults and recovery (10), and
 * package release over stdio with the account startup checks (11).
 *
 * @summary Live gates for cancellation, timeouts, fault handling, recovery and release startup checks
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Archil, Disk } from "disk";
import { afterAll, beforeAll, describe, it } from "vitest";
import { TOOL_NAMES } from "../../src/contracts.js";
import {
  archilClient,
  type Credentials,
  createDisk,
  errorCode,
  LiveServer,
  loadCredentials,
  RawServer,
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
  disk = await createDisk(archil, "lifecycle");
  server = await LiveServer.start(credentials, disk.id);
});

afterAll(async () => {
  await server?.close();
  await teardown(disk);
});

/**
 * Poll until the execution has printed `marker`.
 *
 * @param live - Server session driving the execution
 * @param started - Result of the call that started the execution
 * @param marker - Text that must appear in the accumulated output
 * @returns The latest result, which may instead show the execution exited without the marker
 */
async function untilOutput(live: LiveServer, started: Result, marker: string): Promise<Result> {
  return (await live.until(started, (result) => textOf(result).includes(marker) || result.status === "exited")).last;
}

describe.concurrent("gate 6: cancellation and timeout", () => {
  it("stops a serverless execution on request", async ({ expect }) => {
    const started = await server.call("exec_command", {
      command: "echo started; sleep 60; echo finished > terminate-serverless.txt",
      stdin: true,
      timeoutSeconds: 120,
    });
    await untilOutput(server, started, "started");
    const before = Date.now();
    const terminated = await server.call("terminate_process", { executionId: started.executionId });
    expect(terminated, JSON.stringify(terminated)).toMatchObject({
      isError: false,
      status: "exited",
      exitCode: null,
      stopRequested: "user",
      stopReason: "user",
      durability: { status: "unverified" },
      cleanup: { status: "notRequired" },
      completionConfirmed: true,
      outputBytes: 8,
    });
    expect(Date.now() - before).toBeLessThan(10_000);
    // The command was stopped, so what it would have written later never appears.
    await sleep(5_000);
    expect(errorCode(await server.call("stat_file", { path: "terminate-serverless.txt" }))).toBe("NOT_FOUND");
  });

  it("lets the provider enforce a serverless deadline", async ({ expect }) => {
    const started = await server.call("exec_command", { command: "echo started; sleep 120", timeoutSeconds: 5 });
    const { last, output } = await server.complete(started, 180_000);
    expect(output).toBe("started\n");
    expect(last.timeoutReached).toBe(true);
    expect(last.exitCode === 0).toBe(false);
  });

  it("never kills work because a read wait elapsed", async ({ expect }) => {
    const started = await server.call("exec_command", { command: "sleep 20; echo alive" });
    for (let poll = 0; poll < 3; poll++) {
      const read = await server.call("read_process", { executionId: started.executionId, waitSeconds: 1 });
      expect(read).toMatchObject({ isError: false, stopReason: null });
      expect(["starting", "running"]).toContain(read.status);
    }
    const { last, output } = await server.complete(started);
    expect(output).toBe("alive\n");
    expect(last).toMatchObject({ exitCode: 0, stopReason: null, timeoutReached: false });
  });
});

describe("gate 10: faults and recovery", () => {
  it("runs concurrent jobs without crossing their output", async ({ expect }) => {
    const runs = await Promise.all(
      [1, 2, 3].map(async (index) => {
        const started = await server.call("exec_command", {
          command: `sleep 12; echo job-$N`,
          env: { N: String(index) },
        });
        return server.complete(started);
      }),
    );
    expect(runs.map((run) => run.output)).toEqual(["job-1\n", "job-2\n", "job-3\n"]);
  });

  it("runs a second server on the state directory of a running one", async ({ expect }) => {
    const second = await LiveServer.start(credentials, disk.id, [], server.stateDir);
    try {
      const ran = await second.call("exec_command", { command: "echo second" });
      expect(ran).toMatchObject({ status: "exited", exitCode: 0 });
    } finally {
      await second.close();
    }
  });

  it("after a crash, adopts the ledger, releases the checkout and reports the run as unknown", async ({ expect }) => {
    expect((await server.call("write_file", { path: "crash-lock/seed.txt", content: "seed\n" })).isError).toBe(false);
    const stateDir = tempDir("crash");
    const first = await LiveServer.start(credentials, disk.id, [], stateDir);
    const started = await first.call("exec_command", {
      command: "echo started; sleep 30",
      timeoutSeconds: 60,
      checkoutPaths: ["crash-lock"],
      waitSeconds: 0,
    });
    const executionId = String(started.executionId);
    await untilOutput(first, started, "started");
    const firstPid = first.pid;
    process.kill(firstPid, "SIGKILL");
    await first.close();

    const ledgers = join(stateDir, "ledgers");
    const [leftover, ...others] = readdirSync(ledgers);
    expect(others).toEqual([]);
    expect(leftover).toMatch(new RegExp(`^${firstPid}-srv-[0-9a-f]+\\.json$`, "u"));
    const entriesOf = (name: string): Record<string, unknown>[] =>
      (JSON.parse(readFileSync(join(ledgers, name), "utf8")) as { entries: Record<string, unknown>[] }).entries;
    expect(entriesOf(String(leftover))).toMatchObject([{ executionId, checkoutPaths: ["/mnt/archil/crash-lock"] }]);

    const restarted = await LiveServer.start(credentials, disk.id, [], stateDir);
    try {
      // The restarted server adopted the crashed one's ledger into its own.
      expect(existsSync(join(ledgers, String(leftover)))).toBe(false);
      const [adopted, ...rest] = readdirSync(ledgers);
      expect(rest).toEqual([]);
      expect(adopted).toMatch(new RegExp(`^${restarted.pid}-srv-[0-9a-f]+\\.json$`, "u"));
      // A handle from the crashed instance is answered from the registry it left, and it is not run again.
      const earlier = await restarted.call("read_process", { executionId });
      expect(errorCode(earlier)).toBeUndefined();
      expect(earlier.status).toBe("unknown");
      // The entry leaves the ledger once Archil no longer lists the checkout.
      const deadline = Date.now() + 240_000;
      while (entriesOf(String(adopted)).length > 0 && Date.now() < deadline) await sleep(1000);
      expect(entriesOf(String(adopted))).toEqual([]);
      const held = (await disk.listDelegations()).filter((entry) => entry.path?.includes("crash-lock"));
      expect(held).toEqual([]);
    } finally {
      await restarted.close();
    }
  });
});

describe("gate 11: package release over stdio and account checks", () => {
  it("initializes, lists every tool and calls one from the built artifact, then exits 0 on stdin EOF", async ({
    expect,
  }) => {
    const stateDir = tempDir("raw");
    const raw = RawServer.spawn(credentials, [
      `--disk-id=${disk.id}`,
      `--state-dir=${stateDir}`,
      `--log=${join(stateDir, "diag.jsonl")}`,
    ]);
    const init = await raw.initialize();
    expect(init.result).toMatchObject({ serverInfo: { name: "archil" } });
    const listed = await raw.request("tools/list", {});
    const tools = (listed.result as { tools: { name: string; annotations?: unknown; outputSchema?: unknown }[] }).tools;
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());
    const ran = await raw.callTool("exec_command", { command: "echo over-stdio" });
    expect(ran).toMatchObject({ resultKind: "execution" });
    raw.endInput();
    expect(await raw.exited).toBe(0);

    // The API key never reaches the state directory, log or stderr.
    for (const entry of readdirSync(stateDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      expect(readFileSync(join(entry.parentPath, entry.name), "utf8").includes(credentials.apiKey)).toBe(false);
    }
    expect(raw.stderr.includes(credentials.apiKey)).toBe(false);
  });

  it.for<[string, string[], Partial<Credentials>, number, string]>([
    ["help", ["--help"], {}, 0, ""],
    ["an unknown option", ["--bogus"], {}, 2, "archil-mcp:"],
  ])("exits with the documented status for %s", async ([, args, override, status, message], { expect }) => {
    const raw = RawServer.spawn({ ...credentials, ...override }, [
      ...(args.some((arg) => arg.startsWith("--disk-id") || arg === "--help") ? [] : [`--disk-id=${disk.id}`]),
      `--state-dir=${tempDir("exit")}`,
      ...args,
    ]);
    expect(await raw.exited).toBe(status);
    if (message !== "") expect(raw.stderr).toContain(message);
    else expect(raw.stdoutText).toContain("Usage");
    expect(raw.stderr.includes(credentials.apiKey)).toBe(false);
    if (override.apiKey !== undefined) expect(raw.stderr.includes(override.apiKey)).toBe(false);
  });
  it.for<[string, string[], Partial<Credentials>, RegExp]>([
    ["a missing disk", ["--disk-id=dsk-0000000000000000"], {}, /was not found in/u],
    ["a rejected key", [], { apiKey: "key-invalidinvalidinvalidinvalid" }, /rejected the API key/u],
  ])("initializes despite %s and returns it as every tool's error", async ([, args, override, message], { expect }) => {
    const raw = RawServer.spawn({ ...credentials, ...override }, [
      ...(args.some((arg) => arg.startsWith("--disk-id")) ? [] : [`--disk-id=${disk.id}`]),
      `--state-dir=${tempDir("gate")}`,
      ...args,
    ]);
    const started = Date.now();
    const initialized = await raw.initialize();
    expect(initialized).toMatchObject({ result: { serverInfo: { name: "archil" } } });
    // Initialize does not wait for the Archil checks.
    expect(Date.now() - started).toBeLessThan(5000);
    for (const [name, toolArgs] of [
      ["list_files", { path: "/mnt/archil" }],
      ["exec_command", { command: "true" }],
    ] as const) {
      const result = await raw.callTool(name, toolArgs);
      expect(result).toMatchObject({ resultKind: "error", error: { code: "PROVIDER_REJECTED" } });
      expect(String((result.error as { message: unknown }).message)).toMatch(message);
    }
    raw.endInput();
    expect(await raw.exited).toBe(0);
    expect(raw.stderr).toMatch(message);
    expect(raw.stderr.includes(credentials.apiKey)).toBe(false);
    if (override.apiKey !== undefined) expect(raw.stderr.includes(override.apiKey)).toBe(false);
  });
});

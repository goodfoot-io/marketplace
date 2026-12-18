import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classify } from "../src/adapters/archil.js";
import { ProviderError } from "../src/adapters/types.js";
import { contractVersion } from "../src/contract-version.js";
import { type ExecInput, type ListInput, OUTPUT_SCHEMAS, type ReadInput, type WriteInput } from "../src/contracts.js";
import { DomainError, ERROR_DETAIL_BYTES } from "../src/errors.js";
import {
  COMMIT_FAILURE_NOTICE,
  collapseRedraws,
  EXECUTION_LABEL,
  OWNER_LABEL,
  reconcileLedger,
  signalExitReason,
  signalledExitReason,
  signalNameOf,
} from "../src/execution-manager.js";
import { EARLIER_INSTANCE_EXIT_REASON } from "../src/execution-registry.js";
import { exitStatusPath } from "../src/exit-status.js";
import { DiagnosticLogger } from "../src/logging.js";
import { renderResult } from "../src/response-text.js";
import { resultBytes as renderedBytes } from "../src/result-budget.js";
import { SOURCE_ENV_NAME } from "../src/runtime.js";
import {
  createHarness,
  execInput,
  FakeProcess,
  type FakeSandbox,
  type Harness,
  launchText,
  outputText,
  SilentLogger,
  sentinelOf,
  until,
} from "./support/fakes.js";

/**
 * Drives `ExecutionManager` against the in-process provider fakes: routing between serverless and dedicated
 * compute, admission limits, input, output cursors, observation, listing, shutdown and orphan-ledger
 * reconciliation.
 *
 * @summary Behavioural tests of the execution manager using scripted provider fakes
 */

const harnesses: Harness[] = [];
function harness(options?: Parameters<typeof createHarness>[0]): Harness {
  const created = createHarness(options);
  harnesses.push(created);
  return created;
}
/**
 * A harness whose every execution takes the dedicated route, whatever its
 * budget, so sandbox behaviour can be tested with short commands.
 *
 * @param options - Harness overrides; the serverless ceiling is forced to zero
 * @returns The harness, registered for disposal
 */
function dedicatedHarness(options: Parameters<typeof createHarness>[0] = {}): Harness {
  return harness({ ...options, limits: { ...options.limits, serverlessMaxSeconds: 0 } });
}
afterEach(async () => {
  for (const created of harnesses.splice(0)) {
    await created.manager.shutdown(2000);
    created.dispose();
  }
});

/* The read and write helpers ask for the verbose record, as `execInput` does; compact-form tests pass verbose: false. */
function read(executionId: string, overrides: Partial<ReadInput> = {}): ReadInput {
  return { executionId, waitSeconds: 0, maxOutputBytes: 32_768, raw: false, verbose: true, ...overrides };
}
function write(executionId: string, overrides: Partial<WriteInput> = {}): WriteInput {
  return {
    executionId,
    data: "",
    encoding: "utf8",
    closeStdin: false,
    waitSeconds: 0,
    maxOutputBytes: 32_768,
    raw: false,
    verbose: true,
    ...overrides,
  };
}
function list(overrides: Partial<ListInput> = {}): ListInput {
  return {
    includeCompleted: false,
    includeServerInfo: false,
    includeCheckouts: false,
    limit: 100,
    verbose: true,
    ...overrides,
  };
}
async function rejection(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}
type Execution = Record<string, unknown> & { executionId: string };
async function settledRead(h: Harness, executionId: string): Promise<Record<string, unknown>> {
  let result: Record<string, unknown> = {};
  await until(async () => {
    result = await h.manager.readProcess(read(executionId, { from: "start" }));
    return result.completionConfirmed === true && (result.durability as { status: string }).status !== "pending";
  });
  return result;
}

describe("routing", () => {
  it.each([
    ["a plain command within 1800 seconds", execInput({ timeoutSeconds: 1800 }), "serverless"],
    ["a 1801-second budget", execInput({ timeoutSeconds: 1801 }), "dedicated"],
    ["stdin", execInput({ stdin: true }), "serverless"],
    ["a terminal", execInput({ terminal: true }), "serverless"],
    ["a nondefault size", execInput({ vcpuCount: 4, memSizeMib: 8192 }), "serverless"],
  ])("routes %s to %s execution", async (_name, input, route) => {
    const h = harness();
    const result = (await h.manager.execCommand(input)) as Execution;
    await until(() => h.serverless.starts.length + h.dedicated.creates.length > 0);
    expect(h.serverless.starts.length > 0 ? "serverless" : "dedicated").toBe(route);
    expect(result).not.toHaveProperty("canCancel");
  });

  it("passes resources, image, environment and the remaining budget to serverless", async () => {
    const h = harness();
    await h.manager.execCommand(execInput({ timeoutSeconds: 120, env: { FOO: "caller-value-7f3a" } }));
    const spec = h.serverless.starts[0];
    expect(spec).toMatchObject({ vcpuCount: 2, memSizeMib: 4096, terminal: false });
    expect(spec?.image).toEqual({ kind: "baseImage", ref: "example:latest", source: "cli" });
    // Caller overrides and the source travel only as inert namespaced data; the script embeds neither.
    expect(spec?.env).toEqual({
      ARCHIL_MCP_INTERNAL_ENV_FOO: "caller-value-7f3a",
      ARCHIL_MCP_INTERNAL_SOURCE: "echo hi",
      ARCHIL_MCP_INTERNAL_BOOTSTRAP: expect.not.stringContaining("echo hi"),
    });
    expect(launchText(spec)).not.toContain("caller-value-7f3a");
    expect(spec?.timeoutSeconds).toBeGreaterThanOrEqual(119);
    expect(spec?.timeoutSeconds).toBeLessThanOrEqual(120);
    expect(launchText(spec)).not.toContain("echo hi");
  });

  it("runs commands as the configured account on both routes and reports it", async () => {
    const commandUser = { uid: 1000, gid: 1001 };
    const h = harness({ config: { commandUser } });
    await h.manager.execCommand(execInput());
    expect(launchText(h.serverless.starts[0])).toContain('"$__amcp_setpriv" --reuid=1000 --regid=1001');
    expect(await h.manager.listProcesses(list({ includeServerInfo: true }))).toMatchObject({
      defaults: { user: "1000:1001" },
    });
    const d = dedicatedHarness({ config: { commandUser } });
    await d.manager.execCommand(execInput({ timeoutSeconds: 600 }));
    await until(() => (d.dedicated.sandboxes[0]?.runs.length ?? 0) === 1);
    expect(launchText(d.dedicated.sandboxes[0]?.runs[0])).toContain('"$__amcp_setpriv" --reuid=1000 --regid=1001');
  });

  it("runs commands as root without a configured account", async () => {
    const h = harness();
    await h.manager.execCommand(execInput());
    expect(launchText(h.serverless.starts[0])).not.toContain("setpriv");
    expect(await h.manager.listProcesses(list({ includeServerInfo: true }))).toMatchObject({
      defaults: { user: "root" },
    });
  });

  it("sends the configured env beneath the call's own env on both routes", async () => {
    const commandEnv = { SHARED: "configured", ONLY_CONFIGURED: "c" };
    const h = harness({ config: { commandEnv } });
    await h.manager.execCommand(execInput({ env: { SHARED: "caller" } }));
    expect(h.serverless.starts[0]?.env).toEqual({
      ARCHIL_MCP_INTERNAL_ENV_SHARED: "caller",
      ARCHIL_MCP_INTERNAL_ENV_ONLY_CONFIGURED: "c",
      ARCHIL_MCP_INTERNAL_SOURCE: "echo hi",
      ARCHIL_MCP_INTERNAL_BOOTSTRAP: expect.any(String),
    });
    const d = dedicatedHarness({ config: { commandEnv } });
    await d.manager.execCommand(execInput({ timeoutSeconds: 600 }));
    await until(() => (d.dedicated.sandboxes[0]?.runs.length ?? 0) === 1);
    expect(d.dedicated.sandboxes[0]?.runs[0]?.env).toMatchObject({
      ARCHIL_MCP_INTERNAL_ENV_SHARED: "configured",
      ARCHIL_MCP_INTERNAL_ENV_ONLY_CONFIGURED: "c",
    });
  });

  it.each([
    [
      "entries",
      { config: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`C${i}`, "x"])) },
      Object.fromEntries(Array.from({ length: 29 }, (_, i) => [`V${i}`, "x"])),
      "env together with the server's configured env (100 variables) has 129 entries; the limit is 128.",
    ],
    [
      "bytes",
      { config: { BIG: "x".repeat(65_000) } },
      { MORE: "x".repeat(1_000) },
      "env together with the server's configured env (1 variable) holds 66007 UTF-8 bytes; the limit is 65536.",
    ],
  ])(
    "rejects a call whose env and the configured env together exceed the %s limit",
    async (_limit, configured, own, message) => {
      const h = harness({ config: { commandEnv: configured.config } });
      const error = await rejection(h.manager.execCommand(execInput({ env: own })));
      expect(error.code).toBe("INVALID_ARGUMENT");
      expect(error.message).toBe(message);
      expect(h.serverless.starts).toHaveLength(0);
    },
  );

  it("creates a labelled sandbox with a TTL covering the budget plus cleanup", async () => {
    const h = dedicatedHarness();
    const result = (await h.manager.execCommand(execInput({ timeoutSeconds: 600, vcpuCount: 3 }))) as Execution;
    await until(() => h.dedicated.creates.length === 1);
    const create = h.dedicated.creates[0];
    expect(create).toMatchObject({ vcpuCount: 3, memSizeMib: 4096 });
    expect(create?.labels).toEqual({ [OWNER_LABEL]: h.ledger.ownerId, [EXECUTION_LABEL]: result.executionId });
    expect(create?.maxTtlSeconds).toBeGreaterThan(600);
    expect(create?.maxTtlSeconds).toBeLessThanOrEqual(86_400);
  });
});

describe("admission", () => {
  it.each([
    [{ vcpuCount: 4, memSizeMib: 8192 }],
    [{ vcpuCount: 1, memSizeMib: 4096 }],
    [{ vcpuCount: 2, memSizeMib: 2048 }],
  ])("submits nondefault size %j to serverless unchanged", async (shape) => {
    const h = harness();
    const result = (await h.manager.execCommand(execInput(shape))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    expect(h.serverless.starts[0]).toMatchObject(shape);
    expect(h.dedicated.creates).toHaveLength(0);
    expect(result.resources).toEqual(shape);
  });

  it("rejects a launch bootstrap above its environment-string limit before provisioning", async () => {
    const h = dedicatedHarness({ config: { toolsDir: `/mnt/archil/${"t".repeat(2000)}` } });
    const error = await rejection(h.manager.execCommand(execInput()));
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain("102400-byte limit");
    expect(error.recovery).toContain("the command's own text is not part of the bootstrap");
    expect(h.dedicated.creates).toHaveLength(0);
  });

  it("refuses PATH in env from a caller that skips the tool schema, before any start", async () => {
    const h = harness();
    const error = await rejection(h.manager.execCommand(execInput({ env: { PATH: "/x" } })));
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toBe("env: cannot set PATH, which would hide the shared tool directories.");
    expect(error.recovery).toBe(
      "Extend PATH inside the command (export PATH=/dir:$PATH), or ask the operator to add directories with the path setting.",
    );
    expect(h.serverless.starts).toHaveLength(0);
    await h.manager.execCommand(execInput({ env: { BASH_ENV: "/y", SHELLOPTS: "xtrace" } }));
    expect(h.serverless.starts).toHaveLength(1);
  });

  it("accepts a maximum-size command with the default paths", async () => {
    const h = harness();
    await h.manager.execCommand(execInput({ command: "x".repeat(65_536) }));
    expect(h.serverless.starts).toHaveLength(1);
  });

  it("replays a matching operationId without a second start and rejects a conflicting one", async () => {
    const h = harness();
    const first = (await h.manager.execCommand(execInput({ operationId: "op-a" }))) as Execution;
    expect(first.replayed).toBe(false);
    const again = (await h.manager.execCommand(execInput({ operationId: "op-a" }))) as Execution;
    expect(again.replayed).toBe(true);
    expect(again.executionId).toBe(first.executionId);
    expect(h.serverless.starts).toHaveLength(1);
    const conflict = await rejection(h.manager.execCommand(execInput({ operationId: "op-a", command: "echo other" })));
    expect(conflict.code).toBe("OPERATION_CONFLICT");
    expect(h.serverless.starts).toHaveLength(1);
  });

  it("refuses work at capacity without contacting a backend", async () => {
    const h = harness({ config: { maxConcurrentExecutions: 1 } });
    h.serverless.onStart = () => new FakeProcess();
    await h.manager.execCommand(execInput({ command: "sleep 100" }));
    const error = await rejection(h.manager.execCommand(execInput({ command: "echo second" })));
    expect(error.code).toBe("CAPACITY_EXCEEDED");
    expect(h.serverless.starts).toHaveLength(1);
  });

  it("names each slot holder and why it still holds its slot when refusing at capacity", async () => {
    const h = harness({ config: { maxConcurrentExecutions: 2 }, limits: { initialObservationSeconds: 0 } });
    const running = new FakeProcess();
    h.serverless.onStart = () => running;
    const live = (await h.manager.execCommand(execInput({ command: "sleep 100", label: "dev server" }))) as Execution;
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "connection reset");
    };
    const lost = (await h.manager.execCommand(execInput({ command: "make" }))) as Execution;
    const error = await rejection(h.manager.execCommand(execInput({ command: "echo third" })));
    expect(error.code).toBe("CAPACITY_EXCEEDED");
    expect(error.message).toMatch(
      new RegExp(
        `^2 executions hold this server's slots \\(limit 2\\); no execution was created\\. Holding: ${live.executionId} "dev server" \\(running for \\d+ s, running\\); ${lost.executionId} \\(unknown for \\d+ s, outcome unknown, held until 60 s after its deadline\\)\\. An execution holds its slot while it runs and after it ends until its output is closed and its cleanup confirmed \\("unresolved"\\)`,
        "u",
      ),
    );
    expect(error.recovery).toBe(
      "Use list_processes to see every execution. If you no longer need a running execution started through this server, stop it with terminate_process; an ended one, or one whose outcome is unknown, frees its slot by itself. Retry once a slot is free.",
    );
    expect(error.context.holders).toEqual([
      expect.objectContaining({
        executionId: live.executionId,
        label: "dev server",
        status: "running",
        own: true,
        slot: "running",
      }),
      expect.objectContaining({ executionId: lost.executionId, status: "unknown", slot: "unknownUntilDeadline" }),
    ]);
    running.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("names the one holder of a single slot in the singular", async () => {
    const h = harness({ config: { maxConcurrentExecutions: 1 }, limits: { initialObservationSeconds: 0 } });
    const running = new FakeProcess();
    h.serverless.onStart = () => running;
    await h.manager.execCommand(execInput({ command: "sleep 100" }));
    const error = await rejection(h.manager.execCommand(execInput({ command: "echo second" })));
    expect(error.message).toMatch(/^1 execution holds this server's slot \(limit 1\); no execution was created\. /u);
    running.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("says a starting holder's start is in progress, not that it is running", async () => {
    const h = harness({ config: { maxConcurrentExecutions: 1 }, limits: { initialObservationSeconds: 0 } });
    let resolveStart: ((process: FakeProcess) => void) | undefined;
    h.serverless.onStart = () =>
      new Promise<FakeProcess>((resolve) => {
        resolveStart = resolve;
      });
    const pending = (await h.manager.execCommand(execInput({ command: "sleep 100" }))) as Execution;
    expect(pending.status).toBe("starting");
    const error = await rejection(h.manager.execCommand(execInput({ command: "echo second" })));
    expect(error.message).toMatch(
      new RegExp(`${pending.executionId} \\(starting for \\d+ s, start in progress\\)`, "u"),
    );
    expect(error.context.holders).toEqual([expect.objectContaining({ status: "starting", slot: "starting" })]);
    const process = new FakeProcess();
    resolveStart?.(process);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("names an ended execution whose cleanup is unconfirmed as holding its slot", async () => {
    const h = dedicatedHarness({ config: { maxConcurrentExecutions: 1 } });
    h.dedicated.onCreate = (created) => {
      created.deleteIneffective = true;
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await until(async () => {
      const result = await h.manager.readProcess(read(started.executionId, { from: "start" }));
      return (result.cleanup as { status: string }).status === "unverified";
    });
    const error = await rejection(h.manager.execCommand(execInput({ command: "echo next" })));
    expect(error.message).toMatch(
      new RegExp(`${started.executionId} \\(exited for \\d+ s, ended, cleanup not yet confirmed\\)`, "u"),
    );
    expect(error.context.holders).toEqual([expect.objectContaining({ slot: "cleanupPending" })]);
  });

  it("keeps a capacity refusal within the error bound with long labels", async () => {
    const h = harness({ config: { maxConcurrentExecutions: 6 }, limits: { initialObservationSeconds: 0 } });
    const processes: FakeProcess[] = [];
    h.serverless.onStart = () => {
      const process = new FakeProcess();
      processes.push(process);
      return process;
    };
    for (let index = 0; index < 6; index++)
      await h.manager.execCommand(execInput({ command: "sleep 100", label: `${index}${"y".repeat(127)}` }));
    const error = await rejection(h.manager.execCommand(execInput({ command: "echo next" })));
    expect(Buffer.byteLength(error.message, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(error.message).not.toContain("(truncated)");
    expect(error.message).toMatch(/ and \d more\. An execution holds its slot/u);
    expect(error.message).toContain("until its environment is deleted (dedicated).");
    expect(error.context.holders).toHaveLength(5);
    for (const process of processes) process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it.each([
    ["a command over 65,536 UTF-8 bytes", execInput({ command: "é".repeat(32_769) })],
    ["a NUL in the command", execInput({ command: "echo \0" })],
    [
      "more than 128 environment entries",
      execInput({ env: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`V${i}`, "x"])) }),
    ],
    ["an environment over 65,536 bytes", execInput({ env: { BIG: "x".repeat(65_536) } })],
  ])("rejects %s before any side effect", async (_name, input) => {
    const h = harness();
    const error = await rejection(h.manager.execCommand(input));
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(h.serverless.starts).toHaveLength(0);
  });
});

describe("serverless execution", () => {
  it("confirms durability from Archil's commit guarantee, makes no object request and reports a nonzero exit as a result", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", "out\n")
        .emit("stderr", "err\n")
        .finishLater({ status: "completed", exitCode: 3, reason: null });
    const result = (await h.manager.execCommand(execInput())) as Execution;
    expect(result).toMatchObject({
      status: "exited",
      exitCode: 3,
      completionConfirmed: true,
      observationComplete: true,
      cleanup: { status: "notRequired" },
      durability: { status: "confirmed" },
    });
    expect(result.output).toEqual([
      { sequence: 0, offset: 0, stream: "stdout", data: "out\n" },
      { sequence: 1, offset: 4, stream: "stderr", data: "err\n" },
    ]);
    expect(result.durability).toEqual({
      status: "confirmed",
      detail: expect.stringContaining("documented guarantee for serverless execution"),
    });
    expect(launchText(h.serverless.starts[0])).not.toContain("sync");
  });

  it.each([
    ["at the end of stderr", [["stderr", `boom\n${COMMIT_FAILURE_NOTICE}\n`]], false, "failed"],
    ["with trailing detail and CRLF", [["stderr", `${COMMIT_FAILURE_NOTICE}: io error\r\n\n`]], false, "failed"],
    [
      "after stdout that follows it",
      [
        ["stderr", `${COMMIT_FAILURE_NOTICE}\n`],
        ["stdout", "later\n"],
      ],
      false,
      "failed",
    ],
    [
      "on a terminal, among escape sequences",
      [["stdout", `\u001b[31m${COMMIT_FAILURE_NOTICE}\u001b[0m\r\n`]],
      true,
      "failed",
    ],
    ["quoted earlier in stderr only", [["stderr", `${COMMIT_FAILURE_NOTICE}\nthen more\n`]], false, "confirmed"],
    ["printed on stdout only", [["stdout", `${COMMIT_FAILURE_NOTICE}\n`]], false, "confirmed"],
    ["lost to Archil's stderr limit", [["stderr", "x\n[output truncated]"]], false, "unverified"],
  ] as const)("reads Archil's commit-failure notice %s", async (_name, chunks, terminal, status) => {
    const h = harness();
    h.serverless.onStart = () => {
      const process = new FakeProcess();
      for (const [stream, text] of chunks) process.emit(stream, text);
      return process.finishLater({ status: "completed", exitCode: 1, reason: null });
    };
    const result = (await h.manager.execCommand(execInput({ terminal }))) as Execution;
    const settled = await settledRead(h, result.executionId);
    expect(settled.durability).toMatchObject({ status });
  });

  it("confirms a successful command whose stderr was cut at Archil's limit", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess()
        .emit("stderr", "x\n[output truncated]")
        .finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = (await h.manager.execCommand(execInput())) as Execution;
    expect(result.durability).toMatchObject({ status: "confirmed" });
  });

  it("reports input and terminal support, and no image tool states", async () => {
    const h = harness();
    const listing = await h.manager.listProcesses(list({ includeServerInfo: true }));
    expect(listing.capabilities).toEqual({ stdin: true, terminal: { supported: true, cols: 80, rows: 24 } });
  });

  it.each([
    [new ProviderError("rejected", "bad image", 400), "PROVIDER_REJECTED"],
    [new ProviderError("unavailable", "no capacity", 503), "RESOURCE_UNAVAILABLE"],
    [classify(new Error("internal_server_error: Exec failed: could not reach its VM")), "RESOURCE_UNAVAILABLE"],
    [classify(new Error("no_capacity: no room in the region")), "RESOURCE_UNAVAILABLE"],
    [classify(new Error("runtime_retryable: try again later")), "RESOURCE_UNAVAILABLE"],
    [classify(new Error("sandbox_unavailable: temporarily gone")), "RESOURCE_UNAVAILABLE"],
    [classify(new Error("invalid_image: unknown image")), "PROVIDER_REJECTED"],
    [classify(new Error("invalid_size: too large")), "PROVIDER_REJECTED"],
    [classify(new Error("quota_exceeded: quota reached")), "PROVIDER_REJECTED"],
    [classify(new Error("permission_denied: denied")), "PROVIDER_REJECTED"],
    [classify(new Error("session_rejected: the sandbox moved")), "PROVIDER_REJECTED"],
  ])("maps a definitive start failure to failedToStart (%s)", async (failure, code) => {
    const h = harness();
    h.serverless.onStart = () => {
      throw failure;
    };
    const result = await h.manager.execCommand(execInput());
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code },
      completionConfirmed: true,
      durability: { status: "notApplicable" },
    });
  });

  it("reports a transport failure at start as unknown, never as failed or exited", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "connection reset");
    };
    const result = await h.manager.execCommand(execInput());
    expect(result).toMatchObject({ status: "unknown", exitCode: null, completionConfirmed: false });
  });

  it("reports a connection closed before start as unknown, because the command may have run", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw classify(new Error("connection_closed: Process connection closed before ready"));
    };
    const result = await h.manager.execCommand(execInput());
    expect(result).toMatchObject({ status: "unknown", exitCode: null, completionConfirmed: false });
  });

  it("treats an unrecognized in-band provider code as an unknown outcome", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw classify(new Error("mystery_failure: something happened"));
    };
    const result = await h.manager.execCommand(execInput());
    expect(result).toMatchObject({ status: "unknown", exitCode: null, completionConfirmed: false });
  });

  it("stops a serverless command on request and reports no exit code", async () => {
    const h = harness();
    const process = new FakeProcess().killDisconnects().emit("stdout", "partial\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 30", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    const stopped = await h.manager.terminateProcess({
      executionId: started.executionId,
      waitSeconds: 2,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    expect(stopped).toMatchObject({
      status: "exited",
      exitCode: null,
      signal: null,
      stopRequested: "user",
      stopReason: "user",
      exitReason: "The command and its environment were stopped on request.",
      durability: { status: "unverified" },
      cleanup: { status: "notRequired" },
      completionConfirmed: true,
      stdinOpen: false,
    });
    expect(outputText(stopped)).toBe("partial\n");
    expect(process.killed).toBe(1);
    // The slot is free again.
    expect(
      ((await h.manager.listProcesses(list({ includeServerInfo: true }))).limits as { activeExecutions: number })
        .activeExecutions,
    ).toBe(0);
  });

  it("reports the provider's exit when it arrives before the stop takes effect", async () => {
    const h = harness();
    const process = new FakeProcess();
    process.onKill = () => process.finish({ status: "completed", exitCode: 3, reason: null });
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 30", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    const stopped = await h.manager.terminateProcess({
      executionId: started.executionId,
      waitSeconds: 2,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    expect(stopped).toMatchObject({ status: "exited", exitCode: 3, stopRequested: "user", stopReason: null });
  });

  it("reports an unknown outcome when the stop cannot be sent", async () => {
    const h = harness();
    const process = new FakeProcess();
    process.onKill = () => {
      process.breakStream("Process is disconnected");
      throw new ProviderError("transport", "socket closed");
    };
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 30", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    const stopped = await h.manager.terminateProcess({
      executionId: started.executionId,
      waitSeconds: 2,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    expect(stopped).toMatchObject({
      status: "unknown",
      exitCode: null,
      stopRequested: "user",
      stopReason: "interrupted",
      durability: { status: "unverified" },
      completionConfirmed: false,
    });
    expect(h.logger.events.some((event) => event.name === "execution.kill_failed")).toBe(true);
  });

  it("applies a stop requested before the provider returned the process", async () => {
    const h = harness();
    const process = new FakeProcess().killDisconnects();
    let release: (process: FakeProcess) => void = () => undefined;
    h.serverless.onStart = () =>
      new Promise<FakeProcess>((resolve) => {
        release = resolve;
      });
    const started = (await h.manager.execCommand(execInput({ command: "sleep 30", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    const early = await h.manager.terminateProcess({
      executionId: started.executionId,
      waitSeconds: 0,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    expect(early).toMatchObject({ status: "starting", stopRequested: "user" });
    expect(process.killed).toBe(0);
    release(process);
    const result = await settledRead(h, started.executionId);
    expect(process.killed).toBe(1);
    expect(result).toMatchObject({ status: "exited", exitCode: null, stopReason: "user" });
  });

  it("delivers queued input and EOF to a serverless command once it starts", async () => {
    const h = harness();
    const process = new FakeProcess();
    let release: (process: FakeProcess) => void = () => undefined;
    h.serverless.onStart = () =>
      new Promise<FakeProcess>((resolve) => {
        release = resolve;
      });
    const started = (await h.manager.execCommand(execInput({ command: "cat", stdin: true }))) as Execution;
    expect(started).toMatchObject({ stdinOpen: true, effectiveWaitSeconds: 1 });
    await until(() => h.serverless.starts.length === 1);
    expect(h.dedicated.creates).toHaveLength(0);
    const queued = h.manager.writeStdin(write(started.executionId, { data: "early\n" }));
    release(process);
    expect(await queued).toMatchObject({ deliveryStatus: "handedOff" });
    const last = await h.manager.writeStdin(write(started.executionId, { data: "late\n", closeStdin: true }));
    expect(last).toMatchObject({ deliveryStatus: "handedOff" });
    expect(process.inputs).toEqual(["early\n", "late\n"]);
    expect(process.stdinClosed).toBe(true);
    process.emit("stdout", "early\nlate\n").finish({ status: "completed", exitCode: 0, reason: null });
    const result = await settledRead(h, started.executionId);
    expect(result).toMatchObject({ status: "exited", exitCode: 0, stdinOpen: false });
    expect(outputText(result)).toBe("early\nlate\n");
  });

  it("sends terminal input to a serverless command and refuses to close a terminal", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "bash", terminal: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    expect(h.serverless.starts[0]).toMatchObject({ terminal: true });
    const sent = await h.manager.writeStdin(write(started.executionId, { data: "Aw==", encoding: "base64" }));
    expect(sent).toMatchObject({ deliveryStatus: "handedOff" });
    expect(process.inputs).toEqual(["\u0003"]);
    const refused = await rejection(h.manager.writeStdin(write(started.executionId, { closeStdin: true })));
    expect(refused.code).toBe("TERMINAL_EOF_UNSUPPORTED");
    expect(process.stdinClosed).toBe(false);
    process.finish({ status: "completed", exitCode: 130, reason: null });
    expect(await settledRead(h, started.executionId)).toMatchObject({ status: "exited", exitCode: 130 });
  });

  it("changes nothing when terminating a finished serverless execution", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const result = (await h.manager.execCommand(execInput({ command: "sleep 30", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await settledRead(h, result.executionId);
    const noop = await h.manager.terminateProcess({
      executionId: result.executionId,
      waitSeconds: 0,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    expect(noop).toMatchObject({ status: "exited", exitCode: 0, stopRequested: null, output: [], outputBytes: 0 });
    expect(process.killed).toBe(0);
  });
});

describe("dedicated execution", () => {
  it("runs the full owned lifecycle and confirms cleanup and durability", async () => {
    const h = dedicatedHarness();
    let sandbox: FakeSandbox | undefined;
    h.dedicated.onCreate = (created) => {
      sandbox = created;
      created.onRun = () =>
        new FakeProcess().emit("stdout", "built\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    };
    const started = (await h.manager.execCommand(execInput({ timeoutSeconds: 600 }))) as Execution;
    const result = await settledRead(h, started.executionId);
    expect(result).toMatchObject({
      status: "exited",
      exitCode: 0,
      stopReason: null,
      cleanup: { status: "confirmed" },
      durability: { status: "confirmed" },
      completionConfirmed: true,
    });
    expect(outputText(result)).toBe("built\n");
    expect(sandbox?.runs).toHaveLength(1);
    expect(sandbox?.stops).toBe(1);
    expect(sandbox?.deletes).toBe(1);
    expect(h.ledger.events).toEqual([
      `intent:${started.executionId}`,
      "sandbox:sbx-1",
      `retiring:${started.executionId}`,
      `remove:${started.executionId}`,
    ]);
    expect(h.ledger.entries.size).toBe(0);
    // Durability rests on the clean stop alone: the guest never flushes, and after the command it writes
    // only this execution's exit-status file, which the clean stop flushes like any other write.
    expect(result.durability).toEqual({
      status: "confirmed",
      detail: "A clean stop flushed the shared workspace before deletion.",
    });
    const launch = launchText(sandbox?.runs[0]);
    expect(launch).not.toContain("sync");
    // The writer walks down from the tools directory by name and writes only the file and its temporary.
    expect(launch).toContain(h.instanceId);
    expect(launch).toContain(`.${started.executionId}.tmp`);
    expect(launch).not.toContain(".archil-mcp/");
  });

  it("leaves durability unverified when the environment ends without a clean stop", async () => {
    const h = dedicatedHarness();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => {
        // The sandbox is already gone when the server asks it to stop, so no clean stop is observed.
        created.status = "absent";
        return new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
      };
    };
    const started = (await h.manager.execCommand(execInput({ timeoutSeconds: 600 }))) as Execution;
    const result = await settledRead(h, started.executionId);
    expect(result).toMatchObject({ status: "exited", exitCode: 0 });
    expect(result.durability).toEqual({
      status: "unverified",
      detail: "The environment ended without an observed clean stop.",
    });
  });

  it("settles a pending durability when an internal failure interrupts retirement", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess().emit("stdout", "done\n");
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    h.ledger.recordRetiring = () => {
      throw new Error("ledger unavailable");
    };
    const started = (await h.manager.execCommand(execInput({ timeoutSeconds: 600 }))) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "start" }))).status === "running",
    );
    setTimeout(() => process.finish({ status: "completed", exitCode: 0, reason: null }), 100);
    const expected = {
      status: "exited",
      cleanup: { status: "unverified" },
      durability: { status: "unverified" },
    };
    const final = await h.manager.readProcess(read(started.executionId, { until: "exit", waitSeconds: 5 }));
    expect(final).toMatchObject(expected);
    const again = await h.manager.readProcess(read(started.executionId, { until: "exit", waitSeconds: 5 }));
    expect(again).toMatchObject(expected);
  });

  it("terminates a running command, reporting no invented exit code", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    process.onKill = () => undefined; // no exit frame ever arrives
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput({ timeoutSeconds: 900 }))) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "start" }))).status === "running",
    );
    const result = await h.manager.terminateProcess({
      executionId: started.executionId,
      waitSeconds: 2,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    let final = result;
    await until(async () => {
      final = await h.manager.readProcess(read(started.executionId, { from: "start" }));
      return final.completionConfirmed === true;
    }, 15_000);
    expect(process.killed).toBe(1);
    expect(final).toMatchObject({
      status: "exited",
      exitCode: null,
      stopReason: "user",
      cleanup: { status: "confirmed" },
      durability: { status: "unverified" },
    });
  });

  it("reports a cancelled exit frame with the requesting stop reason", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "start" }))).status === "running",
    );
    const result = await h.manager.terminateProcess({
      executionId: started.executionId,
      waitSeconds: 2,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    expect(result).toMatchObject({
      status: "exited",
      stopReason: "user",
      cleanup: { status: "confirmed" },
      output: [],
    });
  });

  it("never launches a command whose stop was requested while provisioning", async () => {
    const h = dedicatedHarness();
    let sandbox: FakeSandbox | undefined;
    h.dedicated.onCreate = (created) => {
      created.pendingRefreshes = -1;
      sandbox = created;
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await until(() => sandbox !== undefined);
    const result = await h.manager.terminateProcess({
      executionId: started.executionId,
      waitSeconds: 2,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "CANCELLED" },
      stopReason: "user",
      cleanup: { status: "confirmed" },
    });
    expect(sandbox?.runs).toHaveLength(0);
    expect(sandbox?.deletes).toBe(1);
  });

  it("does not launch after the budget expires while provisioning", async () => {
    const h = dedicatedHarness();
    let sandbox: FakeSandbox | undefined;
    h.dedicated.onCreate = (created) => {
      created.pendingRefreshes = -1;
      sandbox = created;
    };
    const started = (await h.manager.execCommand(execInput({ stdin: true, timeoutSeconds: 1 }))) as Execution;
    const result = await settledRead(h, started.executionId);
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "DEADLINE_EXCEEDED" },
      timeoutReached: true,
      cleanup: { status: "confirmed" },
    });
    expect(sandbox?.runs).toHaveLength(0);
  });

  it("launches a one-second budget and stops it at the deadline", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.pendingRefreshes = 0;
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput({ timeoutSeconds: 1 }))) as Execution;
    const result = await settledRead(h, started.executionId);
    expect(process.killed).toBe(1);
    expect(result).toMatchObject({
      status: "exited",
      stopReason: "timeout",
      timeoutReached: true,
      cleanup: { status: "confirmed" },
    });
    expect(h.dedicated.sandboxes[0]?.runs[0]?.timeoutSeconds).toBe(1);
  });

  it("keeps the slot when deletion cannot be confirmed", async () => {
    const h = dedicatedHarness({ config: { maxConcurrentExecutions: 1 } });
    h.dedicated.onCreate = (created) => {
      created.deleteIneffective = true;
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    let result: Record<string, unknown> = {};
    await until(async () => {
      result = await h.manager.readProcess(read(started.executionId, { from: "start" }));
      return (result.cleanup as { status: string }).status === "unverified";
    });
    expect(result.completionConfirmed).toBe(false);
    expect(h.ledger.entries.get(started.executionId)?.failures).toHaveLength(1);
    const error = await rejection(h.manager.execCommand(execInput({ command: "echo next" })));
    expect(error.code).toBe("CAPACITY_EXCEEDED");
  });

  it.each<[string, (sandbox: FakeSandbox) => void, string]>([
    ["shape", (sandbox) => Object.assign(sandbox.settings, { vcpuCount: 1 }), "it has 1 vCPUs instead of 2"],
    [
      "timeout action",
      (sandbox) => Object.assign(sandbox.settings, { onTimeout: "pause" }),
      "its timeout action is pause",
    ],
    ["idle TTL", (sandbox) => Object.assign(sandbox.settings, { idleTtlSeconds: 600 }), "its idle TTL is 600 seconds"],
    [
      "mount",
      (sandbox) =>
        Object.assign(sandbox.settings, {
          mounts: [{ diskId: "dsk-other", path: "/mnt/archil", conditional: true, readOnly: false }],
        }),
      "it mounts dsk-other",
    ],
    [
      "mount mode",
      (sandbox) =>
        Object.assign(sandbox.settings, {
          mounts: [{ diskId: "dsk-test", path: "/mnt/archil", conditional: false, readOnly: false }],
        }),
      "not a conditional read-write mount",
    ],
  ])("never launches into a sandbox whose %s differs, and retires it", async (_name, alter, detail) => {
    const h = dedicatedHarness();
    h.dedicated.onCreate = alter;
    const started = (await h.manager.execCommand(execInput())) as Execution;
    const result = await settledRead(h, started.executionId);
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "PROVIDER_REJECTED" },
      cleanup: { status: "confirmed" },
    });
    expect((result.startError as { message: string }).message).toContain(detail);
    expect(h.dedicated.sandboxes[0]?.runs).toHaveLength(0);
    expect(h.dedicated.sandboxes[0]?.deletes).toBe(1);
  });

  it("leaves a sandbox without its ownership labels alone and keeps the slot", async () => {
    const h = dedicatedHarness({ config: { maxConcurrentExecutions: 1 } });
    h.dedicated.onCreate = (sandbox) => {
      sandbox.labels = {};
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    let result: Record<string, unknown> = {};
    await until(async () => {
      result = await h.manager.readProcess(read(started.executionId, { from: "start" }));
      return result.status === "failedToStart";
    });
    expect(result).toMatchObject({ cleanup: { status: "unverified" }, completionConfirmed: false });
    expect(h.dedicated.sandboxes[0]?.runs).toHaveLength(0);
    expect(h.dedicated.sandboxes[0]?.stops).toBe(0);
    expect(h.dedicated.sandboxes[0]?.deletes).toBe(0);
    expect(h.ledger.entries.get(started.executionId)?.failures).toHaveLength(1);
    expect((await rejection(h.manager.execCommand(execInput({ command: "next" })))).code).toBe("CAPACITY_EXCEEDED");
  });

  it("confirms cleanup only after a deleting sandbox disappears", async () => {
    const h = dedicatedHarness();
    let sandbox: FakeSandbox | undefined;
    h.dedicated.onCreate = (created) => {
      created.deletingRefreshes = 3;
      sandbox = created;
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    const result = await settledRead(h, started.executionId);
    expect(result.cleanup).toEqual({
      status: "confirmed",
      detail: "The execution environment is stopped and deleted.",
    });
    expect(sandbox?.status).toBe("absent");
  });

  it("maps a rejected creation to failedToStart without cleanup", async () => {
    const h = dedicatedHarness();
    h.dedicated.createFailure = new ProviderError("rejected", "invalid image", 400);
    const started = (await h.manager.execCommand(execInput())) as Execution;
    const result = await settledRead(h, started.executionId);
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "PROVIDER_REJECTED" },
      cleanup: { status: "notRequired" },
    });
    expect(h.ledger.entries.size).toBe(0);
  });
});

describe("input", () => {
  it("queues input before start, then hands it off in order", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    let sandbox: FakeSandbox | undefined;
    h.dedicated.onCreate = (created) => {
      created.pendingRefreshes = 20;
      created.onRun = () => process;
      sandbox = created;
    };
    // An aborted request skips the brief wait for first output, so the input is sent while the sandbox is pending.
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    expect(started).toMatchObject({ status: "starting", stdinOpen: true });
    const ack = await h.manager.writeStdin(write(started.executionId, { data: "one\n", writeId: "w1" }));
    expect(ack).toMatchObject({ deliveryStatus: "handedOff", bytesAccepted: 4, replayed: false });
    await h.manager.writeStdin(write(started.executionId, { data: "two\n", closeStdin: true, writeId: "w2" }));
    expect(process.inputs).toEqual(["one\n", "two\n"]);
    expect(process.stdinClosed).toBe(true);
    expect(sandbox?.runs).toHaveLength(1);

    const replay = await h.manager.writeStdin(write(started.executionId, { data: "one\n", writeId: "w1" }));
    expect(replay).toMatchObject({ replayed: true, deliveryStatus: "handedOff" });
    expect(process.inputs).toHaveLength(2);
    const conflict = await rejection(
      h.manager.writeStdin(write(started.executionId, { data: "uno\n", writeId: "w1" })),
    );
    expect(conflict.code).toBe("WRITE_CONFLICT");
    const closed = await rejection(h.manager.writeStdin(write(started.executionId, { data: "three\n" })));
    expect(closed.code).toBe("STDIN_CLOSED");
  });

  it("refuses input that was never enabled", async () => {
    const h = harness();
    h.serverless.onStart = () => new FakeProcess();
    const started = (await h.manager.execCommand(execInput())) as Execution;
    const error = await rejection(h.manager.writeStdin(write(started.executionId, { data: "x" })));
    expect(error.code).toBe("STDIN_UNAVAILABLE");
  });

  it("rejects pipe EOF on a terminal before sending any bytes and labels terminal output", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process.emit("stdout", "prompt> ");
    };
    const started = (await h.manager.execCommand(execInput({ terminal: true }))) as Execution;
    expect(started.stdinOpen).toBe(true);
    const error = await rejection(h.manager.writeStdin(write(started.executionId, { data: "x", closeStdin: true })));
    expect(error.code).toBe("TERMINAL_EOF_UNSUPPORTED");
    await until(
      async () => outputText(await h.manager.readProcess(read(started.executionId, { from: "start" }))) === "prompt> ",
    );
    expect(process.inputs).toEqual([]);
    const result = await h.manager.readProcess(read(started.executionId, { from: "start" }));
    expect((result.output as { stream: string }[])[0]?.stream).toBe("terminal");
    expect(h.dedicated.sandboxes[0]?.runs[0]?.terminal).toBe(true);
  });

  it("reports an unconfirmed delivery as indeterminate and does not resend it", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    process.inputFailure = new ProviderError("transport", "socket closed");
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput({ stdin: true }))) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "start" }))).status === "running",
    );
    const ack = await h.manager.writeStdin(write(started.executionId, { data: "x", writeId: "w" }));
    expect(ack.deliveryStatus).toBe("indeterminate");
    process.inputFailure = null;
    const replay = await h.manager.writeStdin(write(started.executionId, { data: "x", writeId: "w" }));
    expect(replay).toMatchObject({ replayed: true, deliveryStatus: "indeterminate" });
    expect(process.inputs).toEqual([]);
  });
});

describe("output", () => {
  it("reattaches from the last contiguous provider offset and skips duplicate bytes", async () => {
    const h = dedicatedHarness();
    const first = new FakeProcess("process_same");
    const second = new FakeProcess("process_same");
    h.dedicated.onCreate = (created) => {
      created.onRun = () => {
        first.emit("stdout", "abc");
        setTimeout(() => first.breakStream(), 20);
        return first;
      };
      created.onAttach = () =>
        second
          .emit("stdout", "abc", 0)
          .emit("stdout", "def", 3)
          .finishLater({ status: "completed", exitCode: 0, reason: null });
    };
    const started = (await h.manager.execCommand(execInput({ stdin: true }))) as Execution;
    const result = await settledRead(h, started.executionId);
    expect(h.dedicated.sandboxes[0]?.attaches).toEqual([{ processId: "process_same", offset: 3 }]);
    expect(outputText(result)).toBe("abcdef");
    expect(result).toMatchObject({ status: "exited", exitCode: 0 });
  });

  it("keeps bootstrap failures out of the transcript and reports them as startError", async () => {
    const h = harness();
    h.serverless.onStart = (spec) =>
      new FakeProcess()
        .emit("stderr", sentinelOf(spec.script).slice(0, 10))
        .emit("stderr", `${sentinelOf(spec.script).slice(10)} the working directory /mnt/archil/x does not exist\n`)
        .finishLater({ status: "completed", exitCode: 125, reason: null });
    const result = await h.manager.execCommand(execInput({ cwd: "x" }));
    expect(result).toMatchObject({
      status: "failedToStart",
      exitCode: null,
      startError: { code: "BOOTSTRAP_FAILED", message: "the working directory /mnt/archil/x does not exist" },
      output: [],
      outputBytes: 0,
      durability: { status: "notApplicable" },
    });
    expect(result.cwd).toBe("/mnt/archil/x");
  });

  it("reports a failed start when the image lacks the launcher prerequisites", async () => {
    const h = harness();
    h.serverless.onStart = (spec) =>
      new FakeProcess()
        .emit("stderr", `${sentinelOf(spec.script)} the selected image must provide bash, cat and env\n`)
        .finishLater({ status: "completed", exitCode: 127, reason: null });
    const result = await h.manager.execCommand(execInput());
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "BOOTSTRAP_FAILED", message: expect.stringContaining("must provide bash, cat and env") },
      output: [],
    });
  });

  it("releases ordinary output that only begins like the sentinel", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", "_")
        .emit("stdout", "_ARCH")
        .finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = await h.manager.execCommand(execInput());
    expect(outputText(result)).toBe("__ARCH");
    expect(result.status).toBe("exited");
  });
});

describe("observation", () => {
  it("sizes pages to the plain-text result budget and pages losslessly, compact and verbose", async () => {
    const h = harness({ limits: { resultBytes: 4096 } });
    const text = `${'"'.repeat(6000)}\n${"z".repeat(3000)}`;
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", text).finishLater({ status: "completed", exitCode: 0, reason: null });
    for (const verbose of [false, true]) {
      const started = (await h.manager.execCommand(
        execInput({ command: `echo ${String(verbose)}`, maxOutputBytes: 65_536, verbose }),
      )) as Execution;
      let result: Record<string, unknown> = started;
      let collected = "";
      for (;;) {
        expect(renderedBytes(result)).toBeLessThanOrEqual(4096);
        collected += outputText(result);
        if (result.hasMoreOutput !== true) break;
        result = await h.manager.readProcess(
          read(started.executionId, {
            cursor: String(result.nextCursor),
            maxOutputBytes: 65_536,
            verbose,
          }),
        );
      }
      expect(collected).toBe(text);
    }
  });

  it("pages with cursors without consuming output", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "0123456789").finishLater({ status: "completed", exitCode: 0, reason: null });
    const started = (await h.manager.execCommand(execInput({ maxOutputBytes: 4 }))) as Execution;
    expect(outputText(started)).toBe("0123");
    expect(started.hasMoreOutput).toBe(true);
    expect(started.observationComplete).toBe(false);
    const next = await h.manager.readProcess(
      read(started.executionId, { cursor: String(started.nextCursor), maxOutputBytes: 4 }),
    );
    expect(outputText(next)).toBe("4567");
    const again = await h.manager.readProcess(
      read(started.executionId, { cursor: String(started.nextCursor), maxOutputBytes: 4 }),
    );
    expect(outputText(again)).toBe("4567");
    const last = await h.manager.readProcess(read(started.executionId, { cursor: String(next.nextCursor) }));
    expect(outputText(last)).toBe("89");
    expect(last.observationComplete).toBe(true);
  });

  it("waits for new output, ends the wait when the command ends quietly, and stops waiting on abort", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "slow" }))) as Execution;
    const cursor = String(started.nextCursor);

    // With no output and no state change, a read waits out its full wait.
    const quiet = Date.now();
    const idle = await h.manager.readProcess(read(started.executionId, { cursor, waitSeconds: 1 }));
    expect(Date.now() - quiet).toBeGreaterThanOrEqual(800);
    expect(idle.status).toBe("running");
    expect(idle.output).toEqual([]);

    setTimeout(() => process.emit("stdout", "late\n"), 100);
    const waited = await h.manager.readProcess(read(started.executionId, { cursor, waitSeconds: 2 }));
    expect(outputText(waited)).toBe("late\n");

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const aborted = Date.now();
    const result = await h.manager.readProcess(
      read(started.executionId, { cursor: String(waited.nextCursor), waitSeconds: 2 }),
      controller.signal,
    );
    expect(Date.now() - aborted).toBeLessThan(1500);
    expect(result.status).toBe("running");
    expect(process.killed).toBe(0);

    // A command that ends during the call ends the wait without output (its final state is detected as resting).
    setTimeout(() => process.finish({ status: "completed", exitCode: 0, reason: null }), 100);
    const ending = Date.now();
    const ended = await h.manager.readProcess(
      read(started.executionId, { cursor: String(result.nextCursor), waitSeconds: 5 }),
    );
    expect(Date.now() - ending).toBeLessThan(2000);
    expect(ended.status).toBe("exited");
  });

  it("ends a read's wait when the execution starts during the call, before any output", async () => {
    // A wait cap above the read's 5 seconds, so a missed wake shows as a full wait.
    const h = harness({ limits: { initialObservationSeconds: 0 }, config: { maxWaitSeconds: 10 } });
    let resolveStart: ((process: FakeProcess) => void) | undefined;
    h.serverless.onStart = () =>
      new Promise<FakeProcess>((resolve) => {
        resolveStart = resolve;
      });
    const process = new FakeProcess();
    const started = (await h.manager.execCommand(execInput({ verbose: false }))) as CompactPage;
    expect(started.status).toBe("starting");
    await until(() => resolveStart !== undefined);
    setTimeout(() => resolveStart?.(process), 100);
    const waiting = Date.now();
    const result = await h.manager.readProcess(
      read(String(started.executionId), { waitSeconds: 5, maxOutputBytes: 32_768 }),
    );
    // Only the starting → running state change can end this wait: there is no output and the command is active.
    expect(Date.now() - waiting).toBeLessThan(2000);
    expect(result.status).toBe("running");
    expect(result.output).toEqual([]);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("refuses a foreign cursor on write_stdin and terminate_process before acting, with tool-specific recovery", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    const process = new FakeProcess();
    // Select by start order: every bootstrap script mentions cat, so the script cannot tell the launches apart.
    h.serverless.onStart = () =>
      h.serverless.starts.length === 1
        ? process
        : new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    const started = (await h.manager.execCommand(
      execInput({ command: "cat", stdin: true }),
      AbortSignal.abort(),
    )) as Execution;
    await until(() => h.serverless.starts.length === 1);
    const other = (await h.manager.execCommand(execInput({ command: "b" }))) as Execution;
    const foreign = String(other.nextCursor);

    const written = await rejection(
      h.manager.writeStdin(write(started.executionId, { data: "hello\n", cursor: foreign })),
    );
    expect(written.code).toBe("CURSOR_INVALID");
    expect(written.context.restartCursor).toBeUndefined();
    expect(written.recovery).toBe(
      "The input was not sent. Retry with lastCursor from this error, the newest output position, or with the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or omit cursor.",
    );
    expect(written.context.lastCursor).toEqual(expect.any(String));
    expect(process.inputs).toEqual([]);

    const stopped = await rejection(
      h.manager.terminateProcess({
        executionId: started.executionId,
        cursor: foreign,
        waitSeconds: 0,
        maxOutputBytes: 32_768,
        raw: false,
        verbose: true,
      }),
    );
    expect(stopped.code).toBe("CURSOR_INVALID");
    expect(stopped.context.restartCursor).toBeUndefined();
    expect(stopped.recovery).toBe(
      "The stop was not requested. Retry with lastCursor from this error, the newest output position, or with the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or with from.",
    );
    expect(process.killed).toBe(0);
    const after = await h.manager.readProcess(read(started.executionId, { from: "start" }));
    expect(after.status).toBe("running");
    expect(after.stopRequested ?? null).toBeNull();
    process.finish({ status: "completed", exitCode: 0, reason: null });
    const ended = await h.manager.readProcess(read(started.executionId, { from: "start", waitSeconds: 2 }));
    expect(ended.status).toBe("exited");
  });

  it("rejects forged and foreign cursors and distinguishes stale handles", async () => {
    const h = harness();
    const a = (await h.manager.execCommand(execInput({ command: "a" }))) as Execution;
    const b = (await h.manager.execCommand(execInput({ command: "b" }))) as Execution;
    expect(String(a.nextCursor).length).toBeLessThanOrEqual(24);
    expect(a.nextCursor).not.toBe(b.nextCursor);
    expect((await h.manager.readProcess(read(a.executionId, { cursor: String(a.nextCursor) }))).status).toBe("exited");
    const crossed = await rejection(h.manager.readProcess(read(a.executionId, { cursor: String(b.nextCursor) })));
    expect(crossed.code).toBe("CURSOR_INVALID");
    // Restarting from the earliest retained output would replay it all; the error points at the latest cursor instead.
    expect(crossed.context.restartCursor).toBeUndefined();
    expect(crossed.context.executionId).toBe(a.executionId);
    expect(crossed.message).toBe("The cursor was not issued for this execution by this server instance.");
    expect(crossed.recovery).toBe(
      "Continue with lastCursor from this error, which reads from the newest output and skips anything not yet seen; or pass the cursor from the latest result for this execution (on its first line, or next on its Page: line when verbose), or read with from.",
    );
    // lastCursor resumes at the newest output: a read from it returns nothing already shown.
    const resumed = await h.manager.readProcess(read(a.executionId, { cursor: String(crossed.context.lastCursor) }));
    expect(resumed.status).toBe("exited");
    expect(resumed.nextCursor).toBe(crossed.context.lastCursor);
    expect(outputText(resumed)).toBe("");
    expect((await rejection(h.manager.readProcess(read(a.executionId, { cursor: "forged.token" })))).code).toBe(
      "CURSOR_INVALID",
    );
    const other = createHarness();
    harnesses.push(other);
    const foreign = (await other.manager.execCommand(execInput())) as Execution;
    expect(
      (await rejection(h.manager.readProcess(read(a.executionId, { cursor: String(foreign.nextCursor) })))).code,
    ).toBe("CURSOR_INVALID");
    expect(
      (await rejection(h.manager.readProcess(read("exe-ffffffffffff-0011223344556677", { from: "start" })))).code,
    ).toBe("STALE_HANDLE");
    expect(
      (await rejection(h.manager.readProcess(read("exe-0123456789ab-0011223344556677", { from: "start" })))).code,
    ).toBe("EXECUTION_NOT_FOUND");
  });

  it("reports an expired cursor with a restart cursor after a transcript is reclaimed", async () => {
    const h = harness({ globalSpoolBytes: 64 });
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "x".repeat(40)).finishLater({ status: "completed", exitCode: 0, reason: null });
    const first = (await h.manager.execCommand(execInput({ command: "first" }))) as Execution;
    await h.manager.execCommand(execInput({ command: "second" }));
    const error = await rejection(
      h.manager.readProcess(read(first.executionId, { cursor: String(first.readFromCursor) })),
    );
    expect(error.code).toBe("CURSOR_EXPIRED");
    expect(typeof error.context.restartCursor).toBe("string");
    const restarted = await h.manager.readProcess(
      read(first.executionId, { cursor: String(error.context.restartCursor) }),
    );
    expect(restarted).toMatchObject({ output: [], outputLoss: { reason: "reclaimed", droppedBytes: 40, exact: true } });
  });
});

describe("listing", () => {
  it("lists active work by default and completed work on request, with bound pagination", async () => {
    const h = harness();
    const running = new FakeProcess();
    h.serverless.onStart = (spec) =>
      (spec.env[SOURCE_ENV_NAME] ?? "").includes("sleep")
        ? running
        : new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    const done = (await h.manager.execCommand(execInput({ command: "true" }))) as Execution;
    const active = (await h.manager.execCommand(execInput({ command: "sleep 9" }))) as Execution;
    const listing = await h.manager.listProcesses(list());
    expect((listing.executions as Execution[]).map((execution) => execution.executionId)).toEqual([active.executionId]);
    expect(Object.keys(listing)).toEqual(["resultKind", "serverInstanceId", "hiddenCompleted", "executions"]);
    expect(listing.hiddenCompleted).toBe(1);
    expect(listing).not.toHaveProperty("operation");
    expect(listing).not.toHaveProperty("continuationToken");
    expect(listing).toMatchObject({ resultKind: "listing", serverInstanceId: h.instanceId });
    expect(await h.manager.listProcesses(list({ includeServerInfo: true }))).toMatchObject({
      workspaceRoot: "/mnt/archil",
      contract: contractVersion(),
      defaults: { cwd: "/mnt/archil", timeoutSeconds: 300 },
      capabilities: { stdin: true },
      limits: { outputDefaultBytes: 24_576, outputMaxBytes: 65_536, activeExecutions: 1 },
    });
    expect((listing.executions as Record<string, unknown>[])[0]).not.toHaveProperty("output");

    const page = await h.manager.listProcesses(list({ includeCompleted: true, limit: 1 }));
    expect((page.executions as Execution[]).map((execution) => execution.executionId)).toEqual([done.executionId]);
    const token = String(page.continuationToken);
    const second = await h.manager.listProcesses(list({ includeCompleted: true, limit: 1, continuationToken: token }));
    expect((second.executions as Execution[]).map((execution) => execution.executionId)).toEqual([active.executionId]);
    expect(second).not.toHaveProperty("continuationToken");
    const mismatch = await rejection(
      h.manager.listProcesses(list({ includeCompleted: false, limit: 1, continuationToken: token })),
    );
    expect(mismatch.code).toBe("CURSOR_INVALID");
    running.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("pages listings to the plain-text result budget", async () => {
    const h = harness({ limits: { resultBytes: 600 } });
    h.serverless.onStart = () => new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    for (let index = 0; index < 5; index++)
      await h.manager.execCommand(execInput({ command: `echo ${index}`, verbose: false }));
    const seen: string[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const result = await h.manager.listProcesses(
        list({
          includeCompleted: true,
          limit: 100,
          verbose: false,
          ...(token === undefined ? {} : { continuationToken: token }),
        }),
      );
      expect(renderedBytes(result)).toBeLessThanOrEqual(600);
      const executions = result.executions as Execution[];
      expect(executions.length).toBeGreaterThan(0);
      seen.push(...executions.map((execution) => execution.executionId));
      token = result.continuationToken as string | undefined;
      pages++;
    } while (token !== undefined);
    expect(pages).toBeGreaterThan(1);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it("looks up operations as found, notFound, or expired after eviction", async () => {
    const h = harness();
    await h.manager.execCommand(execInput({ operationId: "op-0" }));
    const found = await h.manager.listProcesses(list({ operationId: "op-0" }));
    expect(found.operation).toMatchObject({ operationId: "op-0", status: "found" });
    for (let index = 1; index <= 64; index++) await h.manager.execCommand(execInput({ operationId: `op-${index}` }));
    const expired = await h.manager.listProcesses(list({ operationId: "op-0" }));
    expect(expired.operation).toEqual({ operationId: "op-0", status: "expired" });
    const retained = await h.manager.listProcesses(list({ operationId: "op-1" }));
    expect(retained.operation).toMatchObject({ status: "found" });
    const missing = await h.manager.listProcesses(list({ operationId: "never" }));
    expect(missing.operation).toEqual({ operationId: "never", status: "notFound" });
    const reused = (await h.manager.execCommand(execInput({ operationId: "op-0", command: "different" }))) as Execution;
    expect(reused.replayed).toBe(false);
  });

  it("lists compact entries by default and full records with verbose", async () => {
    const h = harness();
    const running = new FakeProcess().emit("stdout", "working\n");
    h.serverless.onStart = (spec) =>
      (spec.env[SOURCE_ENV_NAME] ?? "").includes("sleep")
        ? running
        : new FakeProcess().emit("stdout", "ok\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    const done = (await h.manager.execCommand(execInput({ command: "true\necho second line" }))) as Execution;
    const active = (await h.manager.execCommand(
      execInput({ command: "sleep 9", label: "waiting", stdin: true }),
    )) as Execution;
    const compact = await h.manager.listProcesses(list({ includeCompleted: true, verbose: false }));
    const [first, second] = compact.executions as Record<string, unknown>[];
    expect(first).toEqual({
      executionId: done.executionId,
      commandSummary: "true …",
      status: "exited",
      exitCode: 0,
      elapsedSeconds: expect.any(Number),
      totalOutputBytes: 3,
      resting: true,
      operationId: expect.any(String),
      resources: { vcpuCount: 2, memSizeMib: 4096 },
    });
    expect(second).toEqual({
      executionId: active.executionId,
      label: "waiting",
      commandSummary: "sleep 9",
      status: "running",
      exitCode: null,
      stdinOpen: true,
      elapsedSeconds: expect.any(Number),
      quietSeconds: expect.any(Number),
      outputSeen: true,
      totalOutputBytes: 8,
      operationId: expect.any(String),
      resources: { vcpuCount: 2, memSizeMib: 4096 },
    });
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(compact).success).toBe(true);
    expect(OUTPUT_SCHEMAS.list_processes.safeParse({ ...compact, executions: [{ ...first, cwd: "/" }] }).success).toBe(
      false,
    );

    // A stopped execution shows its stop and its unconfirmed durability; the operation lookup is compact too.
    await h.manager.terminateProcess({
      executionId: active.executionId,
      waitSeconds: 2,
      maxOutputBytes: 1024,
      raw: false,
      verbose: false,
    });
    const lookup = await h.manager.listProcesses(list({ operationId: String(active.operationId), verbose: false }));
    expect(lookup.operation).toEqual({
      operationId: active.operationId,
      status: "found",
      execution: {
        executionId: active.executionId,
        label: "waiting",
        commandSummary: "sleep 9",
        status: "exited",
        exitCode: null,
        stopRequested: "user",
        stopDelivery: "delivered",
        stopReason: "user",
        stdinOpen: false,
        elapsedSeconds: expect.any(Number),
        durability: { status: "unverified", detail: expect.any(String) },
        totalOutputBytes: 8,
        resting: true,
        operationId: active.operationId,
        resources: { vcpuCount: 2, memSizeMib: 4096 },
      },
    });
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(lookup).success).toBe(true);

    const verbose = await h.manager.listProcesses(list({ includeCompleted: true, verbose: true }));
    expect((verbose.executions as Record<string, unknown>[])[0]).toMatchObject({
      resultKind: "execution",
      executionId: done.executionId,
      operationId: done.operationId,
      cwd: "/mnt/archil",
      durability: { status: "confirmed" },
    });
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(verbose).success).toBe(true);
  });
});

describe("checkout hold and holders in listings", () => {
  /**
   * Start a serverless checkout execution and wait until it runs.
   *
   * @param h - Harness to run it on
   * @param checkoutPaths - Paths it checks out
   * @param label - Optional label shown for it
   * @returns Its execution ID and the process to finish it with
   */
  async function holding(
    h: Harness,
    checkoutPaths: string[],
    label?: string,
  ): Promise<{ executionId: string; process: FakeProcess }> {
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(
      execInput({ command: "sleep 60", checkoutPaths, ...(label === undefined ? {} : { label }), waitSeconds: 0 }),
    )) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { waitSeconds: 0 }))).status === "running",
    );
    return { executionId: started.executionId, process };
  }

  it("adds checkout with paths and hold to compact and verbose entries and results", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    const { executionId, process } = await holding(h, ["project", "docs"]);
    const compact = await h.manager.listProcesses(list({ verbose: false }));
    expect((compact.executions as Record<string, unknown>[])[0]?.checkout).toEqual({
      paths: ["/mnt/archil/docs", "/mnt/archil/project"],
      hold: { state: "held" },
    });
    const verbose = await h.manager.listProcesses(list());
    expect((verbose.executions as Record<string, unknown>[])[0]?.checkout).toMatchObject({ hold: { state: "held" } });
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(compact).success).toBe(true);
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(verbose).success).toBe(true);
    const page = await h.manager.readProcess(read(executionId, { waitSeconds: 0, verbose: false }));
    expect(page.checkout).toMatchObject({ hold: { state: "held" } });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("leaves checkout out of an execution that requested none", async () => {
    const h = harness();
    const result = await h.manager.execCommand(execInput({ verbose: false }));
    expect(result).not.toHaveProperty("checkout");
    expect(await h.manager.listProcesses(list({ includeCompleted: true }))).not.toHaveProperty("checkouts");
  });

  it("lists every hold on the disk with includeCheckouts, naming this server's holder", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    const { executionId, process } = await holding(h, ["repo/held"], "long tests");
    h.delegations.delegations = [
      { clientId: "mine", inodeId: 3, path: "repo/held", isPending: false, isOrphaned: false },
      // Beneath the checkout, not at it: nested exclusivity is unmeasured, so no path credit.
      { clientId: "nested", inodeId: 7, path: "repo/held/src", isPending: false, isOrphaned: false },
      { clientId: "other", inodeId: 4, path: "elsewhere", isPending: false, isOrphaned: false },
      { clientId: "waiting", inodeId: 5, path: "repo/held", isPending: true, isOrphaned: false },
      { clientId: "gone", inodeId: 6, path: undefined, isPending: false, isOrphaned: true },
    ];
    const listing = await h.manager.listProcesses(list({ includeCheckouts: true, verbose: false }));
    expect(listing.checkouts).toEqual({
      status: "listed",
      entries: [
        { path: "/mnt/archil/elsewhere", state: "active", holder: "another client" },
        { path: "/mnt/archil/repo/held", state: "active", holder: { executionId, label: "long tests" } },
        { path: "/mnt/archil/repo/held", state: "pending", holder: "another client" },
        { path: "/mnt/archil/repo/held/src", state: "active", holder: "another client" },
        { path: "inode 6 (path unresolved)", state: "orphaned", holder: "another client" },
      ],
      more: 0,
    });
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(listing).success).toBe(true);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("reports an unavailable listing, never an empty one", async () => {
    const h = harness();
    h.delegations.listFailure = new Error("disk API down");
    const listing = await h.manager.listProcesses(list({ includeCheckouts: true }));
    expect(listing.checkouts).toEqual({ status: "unavailable", reason: expect.stringContaining("disk API down") });
  });

  it("caps the entries at 50 and counts the rest", async () => {
    const h = harness();
    h.delegations.delegations = Array.from({ length: 60 }, (_, index) => ({
      clientId: "other",
      inodeId: index + 10,
      path: `dir-${String(index).padStart(2, "0")}`,
      isPending: false,
      isOrphaned: false,
    }));
    const listing = await h.manager.listProcesses(list({ includeCheckouts: true }));
    const checkouts = listing.checkouts as { entries: { path: string }[]; more: number };
    expect(checkouts.entries).toHaveLength(50);
    expect(checkouts.entries[0]?.path).toBe("/mnt/archil/dir-00");
    expect(checkouts.more).toBe(10);
  });

  it("trims entries, never the object, when the result would exceed its byte budget", async () => {
    const h = harness({ limits: { resultBytes: 4_000 } });
    h.delegations.delegations = Array.from({ length: 50 }, (_, index) => ({
      clientId: "other",
      inodeId: index + 10,
      path: `${"deep/".repeat(20)}dir-${String(index).padStart(2, "0")}`,
      isPending: false,
      isOrphaned: false,
    }));
    const listing = await h.manager.listProcesses(list({ includeCheckouts: true, verbose: false }));
    const checkouts = listing.checkouts as { status: string; entries: unknown[]; more: number };
    expect(checkouts.status).toBe("listed");
    expect(checkouts.entries.length).toBeLessThan(50);
    expect(checkouts.entries.length + checkouts.more).toBe(50);
    expect(renderedBytes(listing)).toBeLessThanOrEqual(4_000);
  });

  it("combines includeCheckouts with an operationId lookup", async () => {
    const h = harness();
    await h.manager.execCommand(execInput({ operationId: "op-1" }));
    const listing = await h.manager.listProcesses(list({ includeCheckouts: true, operationId: "op-1" }));
    expect(listing.operation).toMatchObject({ status: "found" });
    expect(listing.checkouts).toMatchObject({ status: "listed", entries: [], more: 0 });
  });
});

describe("shutdown", () => {
  it("stops admission, retires dedicated work and reports unresolved cleanup", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    await h.manager.execCommand(execInput());
    await until(() => h.dedicated.sandboxes[0]?.runs.length === 1);
    const result = await h.manager.shutdown(5000);
    expect(result).toEqual({ unresolved: 0 });
    expect(process.killed).toBe(1);
    expect(h.dedicated.sandboxes[0]?.status).toBe("absent");
    const refused = await rejection(h.manager.execCommand(execInput()));
    expect(refused.code).toBe("RESOURCE_UNAVAILABLE");
  });

  it("counts environments whose deletion could not be confirmed", async () => {
    const h = dedicatedHarness();
    h.dedicated.onCreate = (created) => {
      created.deleteIneffective = true;
      created.onRun = () => new FakeProcess();
    };
    await h.manager.execCommand(execInput());
    await until(() => h.dedicated.sandboxes[0]?.runs.length === 1);
    expect(await h.manager.shutdown(5000)).toEqual({ unresolved: 1 });
  });
});

describe("reconcileLedger", () => {
  it("retires owned sandboxes, skips absent ones and refuses a label mismatch", async () => {
    const h = harness();
    const owned = await h.dedicated.create({
      labels: { [OWNER_LABEL]: h.ledger.ownerId, [EXECUTION_LABEL]: "exe-a" },
      vcpuCount: 1,
      memSizeMib: 256,
      image: { kind: "baseImage", ref: "x", source: "cli" },
      maxTtlSeconds: 60,
    });
    const ambiguous = await h.dedicated.create({
      labels: { [OWNER_LABEL]: h.ledger.ownerId, [EXECUTION_LABEL]: "exe-b" },
      vcpuCount: 1,
      memSizeMib: 256,
      image: { kind: "baseImage", ref: "x", source: "cli" },
      maxTtlSeconds: 60,
    });
    const foreign = await h.dedicated.create({
      labels: { [OWNER_LABEL]: "own-someone-else", [EXECUTION_LABEL]: "exe-c" },
      vcpuCount: 1,
      memSizeMib: 256,
      image: { kind: "baseImage", ref: "x", source: "cli" },
      maxTtlSeconds: 60,
    });
    for (const id of ["exe-a", "exe-b", "exe-c", "exe-gone"]) h.ledger.recordIntent(id);
    const result = await reconcileLedger(
      [
        { executionId: "exe-a", sandboxId: owned.id },
        { executionId: "exe-b", sandboxId: null },
        { executionId: "exe-c", sandboxId: foreign.id },
        { executionId: "exe-gone", sandboxId: "sbx-missing" },
      ],
      h.ledger,
      h.dedicated,
      new SilentLogger(),
    );
    expect(result).toEqual({ retired: 2, unresolved: 1 });
    expect((owned as FakeSandbox).status).toBe("absent");
    expect((ambiguous as FakeSandbox).status).toBe("absent");
    expect((foreign as FakeSandbox).status).toBe("pending");
    expect((foreign as FakeSandbox).deletes).toBe(0);
    expect([...h.ledger.entries.keys()]).toEqual(["exe-c"]);
  });
});

describe("startup latency", () => {
  it("polls a provisioning sandbox quickly at first, then backs off to the interval", async () => {
    const h = dedicatedHarness({ pollIntervalMs: 1000 });
    h.dedicated.onCreate = (created) => {
      // Three pending refreshes: the early waits stay at 100 ms each, not 1 s.
      created.pendingRefreshes = 3;
      created.onRun = () => new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await settledRead(h, started.executionId);
    const running = h.logger.events.find((event) => event.name === "execution.running");
    expect(running?.fields.route).toBe("dedicated");
    expect(running?.fields.elapsedMs).toBeGreaterThanOrEqual(250);
    expect(running?.fields.elapsedMs).toBeLessThan(900);
  });

  it("logs each serverless phase with the time since acceptance", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "out\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = (await h.manager.execCommand(execInput())) as Execution;
    const phases = h.logger.events.filter(
      // The exit-status file's removal runs in the background, outside the phases.
      (event) => event.fields.executionId === result.executionId && event.name !== "execution.exit_status_removed",
    );
    expect(phases.map((event) => event.name)).toEqual([
      "execution.accepted",
      "execution.running",
      "execution.first_output",
      "execution.exited",
      "execution.finalized",
    ]);
    for (const event of phases.slice(1)) expect(typeof event.fields.elapsedMs).toBe("number");
    expect(phases.at(-1)?.fields).toMatchObject({ status: "exited", durability: "confirmed" });
  });

  it("starts no execution until the inherited ledger is reconciled", async () => {
    let reconciled: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      reconciled = resolve;
    });
    const h = harness({ ready });
    h.serverless.onStart = () => new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    const pending = h.manager.execCommand(execInput());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.serverless.starts).toHaveLength(0);
    reconciled();
    await expect(pending).resolves.toMatchObject({ status: "exited" });
    expect(h.serverless.starts).toHaveLength(1);
  });
});

describe("observation and reporting", () => {
  const TERMINATE = { waitSeconds: 2, maxOutputBytes: 32_768, raw: false, verbose: true };

  it("reports a command that overruns a short budget once its stop is confirmed", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "timed_out", exitCode: null, reason: "deadline" }, 1300);
    const result = await h.manager.execCommand(execInput({ command: "sleep 30", timeoutSeconds: 1 }));
    expect(result).toMatchObject({ status: "exited", stopReason: "timeout", timeoutReached: true });
  });

  it("answers one read after the command ends with the final cleanup state", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "start" }))).status === "running",
    );
    const running = await h.manager.readProcess(read(started.executionId, { from: "start" }));
    process.emit("stdout", "done\n").finish({ status: "completed", exitCode: 0, reason: null });
    const afterOutput = await h.manager.readProcess(
      read(started.executionId, { waitSeconds: 5, cursor: running.nextCursor as string }),
    );
    const final =
      afterOutput.completionConfirmed === true
        ? afterOutput
        : await h.manager.readProcess(
            read(started.executionId, { waitSeconds: 5, cursor: afterOutput.nextCursor as string }),
          );
    // At most one read carries the output and one the end state; cleanup steps in between wake nobody.
    expect(final).toMatchObject({
      status: "exited",
      completionConfirmed: true,
      observationComplete: true,
      cleanup: { status: "confirmed" },
      durability: { status: "confirmed" },
    });
  });

  it("does not hold a read on an execution whose outcome is unknown", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "connection reset");
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    const before = Date.now();
    const result = await h.manager.readProcess(read(started.executionId, { from: "start", waitSeconds: 5 }));
    expect(result.status).toBe("unknown");
    expect(Date.now() - before).toBeLessThan(1000);
  });

  it("never reports a deadline as reached for a command that did not start", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("rejected", "image not found", 400);
    };
    const started = (await h.manager.execCommand(execInput({ timeoutSeconds: 1 }))) as Execution;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await h.manager.readProcess(read(started.executionId, { from: "start" }))).toMatchObject({
      status: "failedToStart",
      timeoutReached: false,
    });
  });

  it("marks an operationId conflict as not accepted", async () => {
    const h = harness();
    await h.manager.execCommand(execInput({ command: "echo one", operationId: "op-same" }));
    const error = await rejection(h.manager.execCommand(execInput({ command: "echo two", operationId: "op-same" })));
    expect(error.code).toBe("OPERATION_CONFLICT");
    expect(error.context.accepted).toBe(false);
  });

  it("returns output from terminate_process with a cursor that continues after it", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess().emit("stdout", "starting\n");
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await until(
      async () =>
        outputText(await h.manager.readProcess(read(started.executionId, { from: "start" }))) === "starting\n",
    );
    const stopped = await h.manager.terminateProcess({ executionId: started.executionId, ...TERMINATE });
    expect(outputText(stopped)).toBe("starting\n");
    expect(stopped).toMatchObject({ status: "exited", stopReason: "user", hasMoreOutput: false });
    const rest = await h.manager.terminateProcess({
      executionId: started.executionId,
      ...TERMINATE,
      cursor: stopped.nextCursor as string,
    });
    expect(rest).toMatchObject({ output: [], observationComplete: true });
  });

  it("does not attribute a provider cancellation to the user", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "cancelled", exitCode: null, reason: "provider cancelled" });
    const result = await h.manager.execCommand(execInput());
    expect(result).toMatchObject({ status: "exited", stopReason: "interrupted", exitCode: null });
  });

  it("stops a serverless command that stays silent past its deadline", async () => {
    const h = harness({ serverlessOverdueMs: 150 });
    const silent = new FakeProcess().killDisconnects();
    h.serverless.onStart = () => silent;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 1", timeoutSeconds: 1 }))) as Execution;
    const final = await settledRead(h, started.executionId);
    expect(final).toMatchObject({
      status: "exited",
      stopReason: "timeout",
      exitCode: null,
      durability: { status: "unverified" },
      completionConfirmed: true,
    });
    expect(silent.killed).toBe(1);
    expect(h.logger.events.some((event) => event.name === "execution.overdue")).toBe(true);
  });

  it("gives up on an overdue serverless command whose stop is not confirmed", async () => {
    const h = harness({ serverlessOverdueMs: 150, killSettleMs: 50 });
    const silent = new FakeProcess();
    silent.onKill = () => undefined;
    h.serverless.onStart = () => silent;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 1", timeoutSeconds: 1 }))) as Execution;
    let final: Record<string, unknown> = {};
    await until(async () => {
      final = await h.manager.readProcess(read(started.executionId, { from: "start" }));
      return final.status === "unknown";
    }, 5000);
    expect(final).toMatchObject({
      status: "unknown",
      stopReason: "timeout",
      exitCode: null,
      durability: { status: "unverified" },
      completionConfirmed: false,
    });
    expect(silent.killed).toBe(1);
    // Closing the connection is what stops a command the provider never reported on.
    expect(silent.disconnected).toBe(1);
  });

  it("reports an overdue serverless command that never started as unknown", async () => {
    const h = harness({ serverlessOverdueMs: 150 });
    h.serverless.onStart = () => new Promise<FakeProcess>(() => undefined);
    const started = (await h.manager.execCommand(execInput({ command: "sleep 1", timeoutSeconds: 1 }))) as Execution;
    let final: Record<string, unknown> = {};
    await until(async () => {
      final = await h.manager.readProcess(read(started.executionId, { from: "start" }));
      return final.status === "unknown";
    }, 5000);
    expect(final).toMatchObject({ status: "unknown", stopReason: "timeout", exitCode: null });
  });

  it("leaves alone a serverless command that ends within the margin after its deadline", async () => {
    const h = harness({ serverlessOverdueMs: 2000 });
    const late = new FakeProcess().finishLater({ status: "timed_out", exitCode: null, reason: "deadline" }, 1300);
    h.serverless.onStart = () => late;
    const result = await h.manager.execCommand(execInput({ command: "sleep 9", timeoutSeconds: 1 }));
    expect(result).toMatchObject({ status: "exited", stopReason: "timeout" });
    expect(late.disconnected).toBe(0);
  });

  it("sends base64 input as raw bytes, so control characters reach a terminal", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput({ terminal: true }))) as Execution;
    const sent = await h.manager.writeStdin(write(started.executionId, { data: "AwQ=", encoding: "base64" }));
    expect(sent).toMatchObject({ bytesAccepted: 2, deliveryStatus: "handedOff" });
    expect(process.inputs).toEqual(["\u0003\u0004"]);
    const bad = await rejection(h.manager.writeStdin(write(started.executionId, { data: "A", encoding: "base64" })));
    expect(bad.code).toBe("INVALID_ENCODING");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("treats a retry that differs only in its label as the same operation", async () => {
    const h = harness();
    const first = (await h.manager.execCommand(execInput({ operationId: "op-label", label: "first" }))) as Execution;
    const again = await h.manager.execCommand(execInput({ operationId: "op-label", label: "second" }));
    expect(again).toMatchObject({ executionId: first.executionId, replayed: true, label: "first" });
  });

  it("shows a recorded stop request before the stop is confirmed", async () => {
    const h = dedicatedHarness();
    const process = new FakeProcess();
    process.onKill = () => undefined;
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "start" }))).status === "running",
    );
    expect(await h.manager.readProcess(read(started.executionId, { from: "start" }))).toMatchObject({
      stopRequested: null,
    });
    const stopping = await h.manager.terminateProcess({
      executionId: started.executionId,
      waitSeconds: 0,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    expect(stopping).toMatchObject({ stopRequested: "user" });
  });

  it("stops a running serverless command at shutdown", async () => {
    const h = harness();
    const process = new FakeProcess().killDisconnects();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 200", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    const before = Date.now();
    expect(await h.manager.shutdown(5000)).toEqual({ unresolved: 0 });
    expect(Date.now() - before).toBeLessThan(1000);
    expect(process.killed).toBe(1);
    expect(await h.manager.readProcess(read(started.executionId, { from: "start" }))).toMatchObject({
      status: "exited",
      stopReason: "shutdown",
      exitCode: null,
      completionConfirmed: true,
    });
  });

  it("does not hold shutdown past its grace for a serverless command that ignores the stop", async () => {
    const h = harness();
    const process = new FakeProcess();
    process.onKill = () => undefined;
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 200", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    const before = Date.now();
    expect(await h.manager.shutdown(200)).toEqual({ unresolved: 0 });
    expect(Date.now() - before).toBeLessThan(1500);
    expect(await h.manager.readProcess(read(started.executionId, { from: "start" }))).toMatchObject({
      status: "running",
      stopRequested: "shutdown",
    });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });
});

/** The page the compact form returns, as the model reads it. */
type CompactPage = Record<string, unknown> & { output: { stream: string; data: string }[]; nextCursor: string };

/**
 * Emit `text` from `process` after `ms` milliseconds.
 *
 * @param process - Fake process that emits the output
 * @param ms - Delay before the output
 * @param text - Output text on stdout
 */
function emitLater(process: FakeProcess, ms: number, text: string): void {
  setTimeout(() => process.emit("stdout", text), ms);
}

describe("collecting output", () => {
  it("keeps collecting until the output has been quiet, then returns the whole burst", async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(() => h.serverless.starts.length === 1);
    emitLater(process, 50, "one\n");
    emitLater(process, 150, "two\n");
    emitLater(process, 250, "three\n");
    // Arrives after a quiet period longer than 200 ms, so it belongs to the next read.
    emitLater(process, 800, "later\n");
    const first = await h.manager.readProcess(read(started.executionId, { from: "start", waitSeconds: 2 }));
    expect(outputText(first)).toBe("one\ntwo\nthree\n");
    const second = await h.manager.readProcess(
      read(started.executionId, { waitSeconds: 2, cursor: first.nextCursor as string }),
    );
    expect(outputText(second)).toBe("later\n");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("returns as soon as the page is full, without waiting for quiet", async () => {
    const h = harness({ outputQuietMs: 5000 });
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(() => h.serverless.starts.length === 1);
    emitLater(process, 20, "12345678");
    const before = Date.now();
    const page = await h.manager.readProcess(
      read(started.executionId, { from: "start", waitSeconds: 2, maxOutputBytes: 8 }),
    );
    expect(Date.now() - before).toBeLessThan(1000);
    expect(outputText(page)).toBe("12345678");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("returns at the first output for the shell, which streams it", async () => {
    const h = harness({ outputQuietMs: 5000 });
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(() => h.serverless.starts.length === 1);
    emitLater(process, 20, "first\n");
    const before = Date.now();
    const page = await h.manager.readProcess(read(started.executionId, { from: "start", waitSeconds: 2 }), undefined, {
      returnOnFirstOutput: true,
    });
    expect(Date.now() - before).toBeLessThan(1000);
    expect(outputText(page)).toBe("first\n");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it('waits for output new to a from: "start" read, then returns the page from the start', async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess().emit("stdout", "old\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(
      async () => outputText(await h.manager.readProcess(read(started.executionId, { from: "start" }))) === "old\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    emitLater(process, 100, "new\n");
    const before = Date.now();
    const page = await h.manager.readProcess(read(started.executionId, { from: "start", waitSeconds: 2 }));
    expect(Date.now() - before).toBeGreaterThanOrEqual(50);
    expect(outputText(page)).toBe("old\nnew\n");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it('honors waitSeconds for a from: "start" read even when earlier output is quiet', async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess().emit("stdout", "old\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(
      async () => outputText(await h.manager.readProcess(read(started.executionId, { from: "start" }))) === "old\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    const before = Date.now();
    const page = await h.manager.readProcess(read(started.executionId, { from: "start", waitSeconds: 1 }));
    expect(Date.now() - before).toBeGreaterThanOrEqual(800);
    expect(outputText(page)).toBe("old\n");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("reports unreadBytes when output is retained after the page", async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess().emit("stdout", "0123456789");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(
      async () =>
        outputText(await h.manager.readProcess(read(started.executionId, { from: "start" }))) === "0123456789",
    );
    const first = await h.manager.readProcess({
      executionId: started.executionId,
      from: "start",
      waitSeconds: 0,
      maxOutputBytes: 4,
      raw: false,
      verbose: false,
    });
    expect(outputText(first)).toBe("0123");
    expect(first).toMatchObject({ hasMoreOutput: true, unreadBytes: 6 });
    expect(OUTPUT_SCHEMAS.read_process.safeParse(first).success).toBe(true);
    const verbose = await h.manager.readProcess(read(started.executionId, { from: "start", maxOutputBytes: 4 }));
    expect(verbose).toMatchObject({ hasMoreOutput: true, unreadBytes: 6 });
    expect(OUTPUT_SCHEMAS.read_process.safeParse(verbose).success).toBe(true);
    const rest = await h.manager.readProcess({
      executionId: started.executionId,
      cursor: String(first.nextCursor),
      waitSeconds: 0,
      maxOutputBytes: 100,
      raw: false,
      verbose: false,
    });
    expect(outputText(rest)).toBe("456789");
    expect(rest).toMatchObject({ hasMoreOutput: false });
    expect(rest).not.toHaveProperty("unreadBytes");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("returns unread output past a cursor at once instead of waiting", async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess().emit("stdout", "one\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(
      async () => outputText(await h.manager.readProcess(read(started.executionId, { from: "start" }))) === "one\n",
    );
    const first = await h.manager.readProcess(read(String(started.executionId), { from: "start", waitSeconds: 0 }));
    process.emit("stdout", "two\n");
    await until(
      async () =>
        outputText(await h.manager.readProcess(read(started.executionId, { from: "start" }))) === "one\ntwo\n",
    );
    const before = Date.now();
    const page = await h.manager.readProcess(
      read(started.executionId, { cursor: String(first.nextCursor), waitSeconds: 5 }),
    );
    expect(Date.now() - before).toBeLessThan(1500);
    expect(outputText(page)).toBe("two\n");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("waits for output beyond the end for a tail read", async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess().emit("stdout", "old\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(
      async () => outputText(await h.manager.readProcess(read(started.executionId, { from: "start" }))) === "old\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    emitLater(process, 100, "new\n");
    const before = Date.now();
    const page = await h.manager.readProcess(read(started.executionId, { from: "end", waitSeconds: 2 }));
    expect(Date.now() - before).toBeGreaterThanOrEqual(50);
    expect(outputText(page)).toBe("old\nnew\n");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("waits briefly for an interactive program's first output in exec_command", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    emitLater(process, 100, "Python 3\n>>> ");
    const before = Date.now();
    const started = await h.manager.execCommand(execInput({ command: "python3 -i", stdin: true, verbose: false }));
    expect(Date.now() - before).toBeLessThan(1500);
    expect(started).toMatchObject({
      status: "running",
      stdinOpen: true,
      output: [{ stream: "stdout", data: "Python 3\n>>> " }],
    });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });
});

describe("reading without a position", () => {
  /**
   * Start an execution whose earlier output is retained and quiet.
   *
   * @param h - Harness running the execution
   * @param earlier - Output the process emits before the read under test
   * @returns The started execution and its process
   */
  async function quietAfter(h: Harness, earlier: string): Promise<{ started: Execution; process: FakeProcess }> {
    const process = new FakeProcess().emit("stdout", earlier);
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(
      async () => outputText(await h.manager.readProcess(read(started.executionId, { from: "start" }))) === earlier,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { started, process };
  }

  it("returns only output new to the call and reports the earlier bytes it skipped", async () => {
    const h = harness({ outputQuietMs: 200 });
    const { started, process } = await quietAfter(h, "old\n");
    emitLater(process, 100, "new\n");
    const compact = await h.manager.readProcess(read(started.executionId, { waitSeconds: 2, verbose: false }));
    expect(outputText(compact)).toBe("new\n");
    expect(compact).toMatchObject({ skippedBytes: 4, hasMoreOutput: false });
    expect(OUTPUT_SCHEMAS.read_process.safeParse(compact).success).toBe(true);
    emitLater(process, 100, "more\n");
    const verbose = await h.manager.readProcess(read(started.executionId, { waitSeconds: 2 }));
    expect(outputText(verbose)).toBe("more\n");
    expect(verbose).toMatchObject({ skippedBytes: 8, hasMoreOutput: false });
    expect(OUTPUT_SCHEMAS.read_process.safeParse(verbose).success).toBe(true);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("waits the full waitSeconds when no new output arrives, then returns an empty page", async () => {
    const h = harness({ outputQuietMs: 200 });
    const { started, process } = await quietAfter(h, "old\n");
    const before = Date.now();
    const page = await h.manager.readProcess(read(started.executionId, { waitSeconds: 1, verbose: false }));
    expect(Date.now() - before).toBeGreaterThanOrEqual(800);
    expect(page).toMatchObject({ status: "running", output: [], skippedBytes: 4, hasMoreOutput: false });
    expect(page).not.toHaveProperty("unreadBytes");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("returns at once with an empty page on an ended execution, counting the retained output", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "a\nb\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await settledRead(h, started.executionId);
    const before = Date.now();
    const page = await h.manager.readProcess(read(started.executionId, { waitSeconds: 5, verbose: false }));
    expect(Date.now() - before).toBeLessThan(1000);
    expect(page).toMatchObject({ status: "exited", output: [], skippedBytes: 4, hasMoreOutput: false });
    expect(OUTPUT_SCHEMAS.read_process.safeParse(page).success).toBe(true);
  });

  it("starts before a character whose first byte arrived before the call", async () => {
    const h = harness({ outputQuietMs: 200 });
    const { started, process } = await quietAfter(h, "old\n");
    process.emitBytes("stdout", Uint8Array.of(0xe2));
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "end" }))).totalOutputBytes === 5,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    setTimeout(() => process.emitBytes("stdout", Uint8Array.of(0x82, 0xac, 0x6f, 0x6b, 0x0a)), 100);
    const page = await h.manager.readProcess(read(started.executionId, { waitSeconds: 2 }));
    expect(outputText(page)).toBe("€ok\n");
    expect(page).toMatchObject({ skippedBytes: 4, invalidUtf8Observed: false });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("starts before a terminal escape sequence that began before the call", async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess().emit("stdout", "old\n\u001b[3");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ terminal: true }), AbortSignal.abort())) as Execution;
    await until(
      async () =>
        outputText(await h.manager.readProcess(read(started.executionId, { from: "start", raw: true }))) ===
        "old\n\u001b[3",
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    emitLater(process, 100, "2mgreen\u001b[0m\n");
    const page = await h.manager.readProcess(read(started.executionId, { waitSeconds: 2, verbose: false }));
    expect(outputText(page)).toBe("green\n");
    expect(page).toMatchObject({ skippedBytes: 4 });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("pages new output larger than maxOutputBytes from the call position", async () => {
    const h = harness({ outputQuietMs: 200 });
    const { started, process } = await quietAfter(h, "old\n");
    emitLater(process, 100, "0123456789");
    const first = await h.manager.readProcess(
      read(started.executionId, { waitSeconds: 2, maxOutputBytes: 4, verbose: false }),
    );
    expect(outputText(first)).toBe("0123");
    expect(first).toMatchObject({ skippedBytes: 4, unreadBytes: 6, hasMoreOutput: true });
    const rest = await h.manager.readProcess(
      read(started.executionId, { cursor: String(first.nextCursor), maxOutputBytes: 100, verbose: false }),
    );
    expect(outputText(rest)).toBe("456789");
    expect(rest).not.toHaveProperty("skippedBytes");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });
});

describe("tail reads", () => {
  it("returns the end of the output from a line boundary and reports what it skipped", async () => {
    const h = harness();
    const lines = Array.from({ length: 100 }, (_, index) => `line ${String(index).padStart(3, "0")}\n`).join("");
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", lines).finishLater({ status: "completed", exitCode: 1, reason: null });
    const started = (await h.manager.execCommand(execInput({ maxOutputBytes: 30 }))) as Execution;
    expect(started).toMatchObject({ hasMoreOutput: true, totalOutputBytes: lines.length });
    const tail = await h.manager.readProcess(
      read(started.executionId, { from: "end", maxOutputBytes: 30, verbose: false }),
    );
    // The last 30 bytes start mid-line; the page starts at the next whole line.
    expect(outputText(tail)).toBe("line 097\nline 098\nline 099\n");
    expect(tail).toMatchObject({
      skippedBytes: lines.length - 27,
      totalOutputBytes: lines.length,
      hasMoreOutput: false,
    });
    const after = await h.manager.readProcess(read(started.executionId, { cursor: tail.nextCursor as string }));
    expect(after).toMatchObject({ output: [], hasMoreOutput: false });
  });

  it("reads the whole output when it fits, and starts at a character boundary without a newline", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "ééééé").finishLater({ status: "completed", exitCode: 0, reason: null });
    const started = (await h.manager.execCommand(execInput())) as Execution;
    expect(outputText(await h.manager.readProcess(read(started.executionId, { from: "end" })))).toBe("ééééé");
    const tail = await h.manager.readProcess(read(started.executionId, { from: "end", maxOutputBytes: 5 }));
    expect(outputText(tail)).toBe("éé");
    expect(tail).toMatchObject({ skippedBytes: 6 });
  });

  it("refuses a cursor combined with from, and reads the tail when terminating", async () => {
    const h = harness();
    const process = new FakeProcess().killDisconnects().emit("stdout", "a\nb\nc\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }))) as Execution;
    const refused = await rejection(
      h.manager.readProcess(read(started.executionId, { from: "end", cursor: started.nextCursor as string })),
    );
    expect(refused.code).toBe("INVALID_ARGUMENT");
    const stopped = await h.manager.terminateProcess({
      executionId: started.executionId,
      from: "end",
      waitSeconds: 2,
      maxOutputBytes: 4,
      raw: false,
      verbose: false,
    });
    expect(stopped).toMatchObject({ status: "exited", stopReason: "user", skippedBytes: 2 });
    expect(outputText(stopped)).toBe("b\nc\n");
  });

  it("reads the end of the output when terminating without a cursor, and the start only when asked", async () => {
    const h = harness();
    const process = new FakeProcess().killDisconnects().emit("stdout", "a\nb\nc\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }))) as Execution;
    const page = { executionId: started.executionId, waitSeconds: 2, maxOutputBytes: 4, raw: false, verbose: false };
    const stopped = await h.manager.terminateProcess(page);
    expect(stopped).toMatchObject({ status: "exited", skippedBytes: 2 });
    expect(outputText(stopped)).toBe("b\nc\n");
    const fromStart = await h.manager.terminateProcess({ ...page, from: "start" });
    expect(fromStart).not.toHaveProperty("skippedBytes");
    expect(outputText(fromStart)).toBe("a\nb\n");
    const fromCursor = await h.manager.terminateProcess({ ...page, cursor: fromStart.nextCursor as string });
    expect(fromCursor).not.toHaveProperty("skippedBytes");
    expect(outputText(fromCursor)).toBe("c\n");
  });
});

describe("waiting for the end", () => {
  /**
   * A process that prints a line, pauses, prints another and exits.
   *
   * @returns The scripted process
   */
  function slowTwoLines(): FakeProcess {
    const process = new FakeProcess().emit("stdout", "first\n");
    setTimeout(() => process.emit("stdout", "second\n"), 300);
    setTimeout(() => process.finish({ status: "completed", exitCode: 0, reason: null }), 600);
    return process;
  }

  it("lets exec_command wait longer than the initial window for a quick command", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 }, outputQuietMs: 50 });
    h.serverless.onStart = slowTwoLines;
    const quick = (await h.manager.execCommand(execInput())) as Execution;
    expect(quick.status).not.toBe("exited");
    const waited = (await h.manager.execCommand(execInput({ waitSeconds: 5 }))) as Execution;
    expect(waited).toMatchObject({ status: "exited", exitCode: 0 });
    expect(outputText(waited)).toBe("first\nsecond\n");
  });

  it("reads past output bursts until the command ends and returns the end of the output", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 }, outputQuietMs: 50 });
    h.serverless.onStart = slowTwoLines;
    const started = (await h.manager.execCommand(execInput())) as Execution;
    const burst = await h.manager.readProcess(read(started.executionId, { from: "start", waitSeconds: 5 }));
    expect(burst.status).toBe("running");
    const ended = await h.manager.readProcess(
      read(started.executionId, { waitSeconds: 5, until: "exit", maxOutputBytes: 7, verbose: false }),
    );
    expect(ended).toMatchObject({ status: "exited", exitCode: 0, skippedBytes: 6 });
    expect(outputText(ended)).toBe("second\n");
  });

  it('returns the same end of the output as from: "end" once the command has ended', async () => {
    const h = harness();
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join("");
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", lines).finishLater({ status: "completed", exitCode: 0, reason: null });
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await settledRead(h, started.executionId);
    const page = { maxOutputBytes: 20, verbose: false };
    const ended = await h.manager.readProcess(read(started.executionId, { ...page, until: "exit", waitSeconds: 5 }));
    const end = await h.manager.readProcess(read(started.executionId, { ...page, from: "end" }));
    expect(ended).toMatchObject({ status: "exited", skippedBytes: lines.length - outputText(ended).length });
    expect(ended).toEqual(end);
  });

  it("returns at the wait limit when the command is still running", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 }, outputQuietMs: 50 });
    const process = new FakeProcess().emit("stdout", "working\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput())) as Execution;
    const begun = Date.now();
    const page = await h.manager.readProcess(read(started.executionId, { waitSeconds: 1, until: "exit" }));
    expect(Date.now() - begun).toBeGreaterThanOrEqual(900);
    expect(page.status).toBe("running");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });
});

describe("progress redraws without a terminal", () => {
  it("keeps the final state of each redrawn line unless raw is requested", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess()
        .emit("stderr", "Updating files:  10% (1/10)\rUpdating files:  50%")
        .emit("stderr", " (5/10)\rUpdating files: 100% (10/10), done.\n")
        .emit("stdout", "windows line\r\nplain\n")
        .finishLater({ status: "completed", exitCode: 0, reason: null });
    const started = (await h.manager.execCommand(execInput({ verbose: false }))) as Execution;
    expect(outputText(started)).toContain("Updating files: 100% (10/10), done.\n");
    expect(outputText(started)).not.toContain("50%");
    expect(outputText(started)).toContain("windows line\r\nplain\n");
    const raw = await h.manager.readProcess(read(started.executionId, { from: "start", raw: true, verbose: false }));
    expect(outputText(raw)).toContain("Updating files:  10% (1/10)\rUpdating files:  50%");
  });

  it("leaves output without carriage returns as separate events", () => {
    const events = [
      { sequence: 1, offset: 0, stream: "stdout" as const, data: "a\n" },
      { sequence: 2, offset: 2, stream: "stdout" as const, data: "b\n" },
    ];
    expect(collapseRedraws(events)).toEqual(events);
  });
});

describe("compact results", () => {
  it("keeps only what a caller acts on, state first and output last, and matches the published schema", async () => {
    const h = harness();
    h.serverless.onStart = () =>
      new FakeProcess()
        .emit("stdout", "out\n")
        .emit("stderr", "err\n")
        .finishLater({ status: "completed", exitCode: 2, reason: null });
    const result = await h.manager.execCommand(execInput({ verbose: false }));
    expect(Object.keys(result)).toEqual([
      "resultKind",
      "executionId",
      "status",
      "exitCode",
      "elapsedSeconds",
      "totalOutputBytes",
      "resting",
      "operationId",
      "resources",
      "shownFrom",
      "shownTo",
      "outputEnd",
      "outputStart",
      "hasMoreOutput",
      "nextCursor",
      "output",
    ]);
    expect(result).toMatchObject({
      status: "exited",
      exitCode: 2,
      totalOutputBytes: 8,
      hasMoreOutput: false,
      output: [
        { stream: "stdout", data: "out\n" },
        { stream: "stderr", data: "err\n" },
      ],
    });
    expect(OUTPUT_SCHEMAS.exec_command.safeParse(result).success).toBe(true);
    const verbose = await h.manager.readProcess(read(String(result.executionId), { from: "start" }));
    expect(verbose).toMatchObject({ operationId: expect.any(String), retention: { expired: false } });
    expect(OUTPUT_SCHEMAS.read_process.safeParse(verbose).success).toBe(true);
    expect(OUTPUT_SCHEMAS.read_process.safeParse({ ...result, unexpected: 1 }).success).toBe(false);
  });

  it("shows durability and stop fields when they are not the expected outcome", async () => {
    const h = harness();
    const process = new FakeProcess().killDisconnects();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true, verbose: false }))) as CompactPage;
    expect(started).toMatchObject({ status: "running", stdinOpen: true });
    expect(started).not.toHaveProperty("durability");
    expect(started).not.toHaveProperty("cleanup");
    const stopped = await h.manager.terminateProcess({
      executionId: String(started.executionId),
      waitSeconds: 2,
      maxOutputBytes: 1024,
      raw: false,
      verbose: false,
    });
    expect(stopped).toMatchObject({
      status: "exited",
      exitCode: null,
      stopRequested: "user",
      stopReason: "user",
      stdinOpen: false,
      durability: { status: "unverified" },
    });
    expect(stopped).not.toHaveProperty("cleanup");
    expect(OUTPUT_SCHEMAS.terminate_process.safeParse(stopped).success).toBe(true);
  });

  it("says that a signal ended a command the provider reports with exit code -1", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      const process = new FakeProcess();
      process.finish({ status: "completed", exitCode: -1, reason: null });
      return process;
    };
    const compact = await h.manager.execCommand(execInput({ verbose: false }));
    expect(compact).toMatchObject({ status: "exited", exitCode: -1, exitReason: signalledExitReason(false) });
    expect(signalledExitReason(false)).toBe(
      "A signal ended the command, and Archil reports this as exit code -1 without naming the signal",
    );
    expect(OUTPUT_SCHEMAS.exec_command.safeParse(compact).success).toBe(true);
    // A command that runs pkill, kill or killall is told that it may have stopped its own shell.
    for (const command of [
      "pkill -f x",
      "pkill -f server; echo done",
      "sleep 9 &\nkill $!",
      "cd /x && killall node",
      "x=$(kill -0 1)",
      "sudo -n kill 1",
      "env FOO=1 pkill x",
      "if kill -0 1; then echo up; fi",
      "pgrep x | xargs kill",
      "timeout 5 pkill x",
      "/bin/kill 1",
      "\\kill 1",
      "sudo -u root kill 1",
    ])
      expect(await h.manager.execCommand(execInput({ command, verbose: false }))).toMatchObject({
        exitReason: `${signalledExitReason(false)} (the command ran kill, pkill or killall, which may have stopped its own shell)`,
      });
    // The match is a whole shell word, so longer words that contain kill do not count.
    for (const command of [
      "echo skill",
      "./kill.sh",
      "kill-port 3000",
      "echo pkill-me",
      "killall5 -9",
      "my-kill now",
      "run --kill",
    ])
      expect(await h.manager.execCommand(execInput({ command, verbose: false }))).toMatchObject({
        exitReason: signalledExitReason(false),
      });
    // An ordinary exit carries no reason in the compact form.
    h.serverless.onStart = () => {
      const process = new FakeProcess();
      process.finish({ status: "completed", exitCode: 1, reason: null });
      return process;
    };
    expect(await h.manager.execCommand(execInput({ verbose: false }))).not.toHaveProperty("exitReason");
  });

  it("names the terminating signal behind a completed exit code of 128+N", async () => {
    const h = harness();
    const finishWith = (exit: Parameters<FakeProcess["finish"]>[0]) => {
      h.serverless.onStart = () => {
        const process = new FakeProcess();
        process.finish(exit);
        return process;
      };
    };
    finishWith({ status: "completed", exitCode: 135, reason: null });
    const bus = await h.manager.execCommand(execInput({ verbose: false }));
    expect(bus).toMatchObject({
      status: "exited",
      exitCode: 135,
      exitReason: "Killed by SIGBUS (signal 7), reported as exit code 135",
    });
    expect(OUTPUT_SCHEMAS.exec_command.safeParse(bus).success).toBe(true);
    // SIGPIPE is a closed reader, never a self-kill, so it gets no hint even when the command runs kill.
    finishWith({ status: "completed", exitCode: 141, reason: null });
    for (const command of ["ps aux | grep kill | head -1", "kill -0 1; yes | head -1"])
      expect(await h.manager.execCommand(execInput({ command, verbose: false }))).toMatchObject({
        exitCode: 141,
        exitReason: signalExitReason(141),
      });
    expect(signalExitReason(141, true)).toBe(signalExitReason(141));
    expect(signalExitReason(141)).not.toContain("may have stopped its own shell");
    const pipe = await h.manager.execCommand(execInput({ verbose: false }));
    expect(pipe).toMatchObject({
      exitReason:
        "Killed by SIGPIPE (signal 13), reported as exit code 141: a pipeline stage wrote after its reader, such as head, closed, and pipefail makes that the pipeline's status",
    });
    // The result joins its state facts with "; ", so a reason holds neither a semicolon nor a closing period.
    expect(String(pipe.exitReason)).not.toMatch(/;|\.$/u);
    // 145 (SIGCHLD) and 148 (SIGTSTP) come from signals that do not end a process by default.
    for (const exitCode of [1, 128, 145, 146, 147, 148, 151, 156, 160, 200]) {
      finishWith({ status: "completed", exitCode, reason: null });
      expect(await h.manager.execCommand(execInput({ verbose: false }))).not.toHaveProperty("exitReason");
      expect(await h.manager.execCommand(execInput())).toMatchObject({ exitCode, exitReason: null });
    }
    // A command that sent signals itself is told it may have stopped its own shell.
    finishWith({ status: "completed", exitCode: 143, reason: null });
    expect(await h.manager.execCommand(execInput({ command: "echo hi; kill -TERM $$", verbose: false }))).toMatchObject(
      {
        exitCode: 143,
        exitReason:
          "Killed by SIGTERM (signal 15), reported as exit code 143 (the command ran kill, pkill or killall, which may have stopped its own shell)",
      },
    );
    // A stop keeps its own phrase and gets no signal name.
    finishWith({ status: "timed_out", exitCode: 143, reason: null });
    expect(await h.manager.execCommand(execInput())).toMatchObject({
      exitCode: 143,
      stopReason: "timeout",
      exitReason: null,
    });
  });

  it("names only terminating signals from the fixed Linux table", () => {
    expect(signalExitReason(129)).toBe("Killed by SIGHUP (signal 1), reported as exit code 129");
    expect(signalExitReason(137)).toBe("Killed by SIGKILL (signal 9), reported as exit code 137");
    expect(signalExitReason(143)).toBe("Killed by SIGTERM (signal 15), reported as exit code 143");
    expect(signalExitReason(159)).toBe("Killed by SIGSYS (signal 31), reported as exit code 159");
    for (const code of [-1, 0, 1, 127, 128, 145, 146, 147, 148, 149, 150, 151, 156, 160, 255, 135.5])
      expect(signalExitReason(code)).toBeNull();
    expect(signalNameOf(152)).toBe("SIGXCPU");
    expect(signalNameOf(null)).toBeNull();
  });

  it("logs the exit code, the named signal and the reason in execution.exited through the diagnostic log", async () => {
    const directory = mkdtempSync(join(tmpdir(), "archil-mcp-log-"));
    const file = join(directory, "diag.jsonl");
    const logger = new DiagnosticLogger(file);
    try {
      const h = harness({ logger });
      h.serverless.onStart = () => {
        const process = new FakeProcess();
        process.finish({ status: "completed", exitCode: 143, reason: null });
        return process;
      };
      const signalled = (await h.manager.execCommand(execInput({ command: "kill -TERM $$" }))) as Execution;
      h.serverless.onStart = () => {
        const process = new FakeProcess();
        process.finish({ status: "completed", exitCode: 2, reason: null });
        return process;
      };
      const plain = (await h.manager.execCommand(execInput())) as Execution;
      logger.close();
      const exits = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((record) => record.event === "execution.exited");
      expect(exits.find((record) => record.executionId === signalled.executionId)).toMatchObject({
        status: "completed",
        exitCode: 143,
        signal: "SIGTERM",
        exitReason: expect.stringContaining("Killed by SIGTERM (signal 15)"),
      });
      expect(exits.find((record) => record.executionId === plain.executionId)).toMatchObject({
        exitCode: 2,
        signal: null,
        exitReason: null,
      });
    } finally {
      logger.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports a start failure and a reached deadline", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("rejected", "bad image");
    };
    const failed = await h.manager.execCommand(execInput({ verbose: false }));
    expect(failed).toMatchObject({ status: "failedToStart", startError: { code: "PROVIDER_REJECTED" } });
    expect(failed).not.toHaveProperty("durability");
    expect(OUTPUT_SCHEMAS.exec_command.safeParse(failed).success).toBe(true);
  });

  it("reports how long a start has been pending once it passes 30 seconds", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    let resolveStart: ((process: FakeProcess) => void) | undefined;
    h.serverless.onStart = () =>
      new Promise<FakeProcess>((resolve) => {
        resolveStart = resolve;
      });
    const established = Date.now();
    const started = (await h.manager.execCommand(execInput({ verbose: false }))) as CompactPage;
    expect(started).toMatchObject({ status: "starting" });
    expect(started).not.toHaveProperty("startingForSeconds");
    const clock = vi.spyOn(Date, "now").mockReturnValue(established + 29_000);
    try {
      const early = await h.manager.readProcess(
        read(String(started.executionId), { from: "start", waitSeconds: 0, verbose: false }),
      );
      expect(early.status).toBe("starting");
      expect(early).not.toHaveProperty("startingForSeconds");
      clock.mockReturnValue(established + 31_000);
      const compact = await h.manager.readProcess(
        read(String(started.executionId), { from: "start", waitSeconds: 0, verbose: false }),
      );
      expect(compact.status).toBe("starting");
      expect(compact.startingForSeconds).toBeGreaterThanOrEqual(30);
      expect(OUTPUT_SCHEMAS.read_process.safeParse(compact).success).toBe(true);
      const verbose = await h.manager.readProcess(read(String(started.executionId), { from: "start", waitSeconds: 0 }));
      expect(verbose.startingForSeconds).toBeGreaterThanOrEqual(30);
      expect(verbose.startingForSeconds).toBe(verbose.elapsedSeconds);
      expect(OUTPUT_SCHEMAS.read_process.safeParse(verbose).success).toBe(true);
    } finally {
      clock.mockRestore();
    }
    const finished = new FakeProcess();
    finished.finish({ status: "completed", exitCode: 0, reason: null });
    resolveStart?.(finished);
  });
});

describe("provider error classification", () => {
  it.each([
    ["internal_server_error: Exec failed: could not reach its VM", "unavailable"],
    ["no_capacity: no capacity in the region", "unavailable"],
    ["runtime_retryable: try again later", "unavailable"],
    ["disk_unavailable: temporarily down", "unavailable"],
    ["connection_closed: Process connection closed before ready", "transport"],
    ["invalid_image: unknown image", "rejected"],
    ["invalid_size: too large", "rejected"],
    ["quota_exceeded: quota reached", "rejected"],
    ["permission_denied: denied", "rejected"],
    ["session_rejected: the sandbox moved", "rejected"],
    ["mystery_failure: unknown problem", "transport"],
    ["ordinary transport failure", "transport"],
  ])("classifies %s as %s", (message, kind) => {
    expect(classify(new Error(message)).kind).toBe(kind);
  });
});

describe("write_stdin responses", () => {
  it("returns the output that follows the input, and earlier output only from a cursor", async () => {
    const h = harness();
    const process = new FakeProcess().emit("stdout", ">>> ");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(
      execInput({ command: "python3 -i", stdin: true, verbose: false }),
    )) as CompactPage;
    expect(outputText(started)).toBe(">>> ");
    const answer = process.sendInput.bind(process);
    process.sendInput = async (data) => {
      await answer(data);
      emitLater(process, 30, "42\n>>> ");
    };
    const reply = await h.manager.writeStdin(
      write(String(started.executionId), { data: "6*7\n", waitSeconds: 2, verbose: false }),
    );
    expect(reply).toMatchObject({ resultKind: "input", deliveryStatus: "handedOff", status: "running" });
    expect(reply).not.toHaveProperty("detail");
    expect(outputText(reply)).toBe("42\n>>> ");
    expect(OUTPUT_SCHEMAS.write_stdin.safeParse(reply).success).toBe(true);
    const fromCursor = await h.manager.writeStdin(
      write(String(started.executionId), { data: "\n", cursor: started.nextCursor, waitSeconds: 0, verbose: false }),
    );
    expect(outputText(fromCursor).startsWith("42\n>>> ")).toBe(true);
    const verbose = await h.manager.writeStdin(write(String(started.executionId), { data: "x\n" }));
    expect(verbose).toMatchObject({
      resultKind: "input",
      bytesAccepted: 2,
      replayed: false,
      operationId: expect.any(String),
    });
    expect(OUTPUT_SCHEMAS.write_stdin.safeParse(verbose).success).toBe(true);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("starts the response before a character whose first byte arrived before the input", async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess().emit("stdout", "old\n").emitBytes("stdout", Uint8Array.of(0xe2));
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ stdin: true }), AbortSignal.abort())) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "end" }))).totalOutputBytes === 5,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    setTimeout(() => process.emitBytes("stdout", Uint8Array.of(0x82, 0xac, 0x6f, 0x6b, 0x0a)), 100);
    const response = await h.manager.writeStdin(write(started.executionId, { data: "go\n", waitSeconds: 2 }));
    expect(outputText(response)).toBe("€ok\n");
    expect(response).toMatchObject({ invalidUtf8Observed: false });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("delivers control characters written as plain JSON string escapes byte for byte", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ terminal: true }), AbortSignal.abort())) as Execution;
    await until(() => h.serverless.starts.length === 1);
    await h.manager.writeStdin(write(started.executionId, { data: "\u0003" }));
    await h.manager.writeStdin(write(started.executionId, { data: "\u0004" }));
    expect(process.rawInputs.map((bytes) => [...bytes])).toEqual([[3], [4]]);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });
});

describe("terminal output", () => {
  it("removes escape sequences and redraws unless raw is requested", async () => {
    const h = harness();
    const raw = "\u001b[31mred\u001b[0m\r\nprogress 10%\rprogress 100%\r\n\u001b]0;title\u0007done\r\n";
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", raw).finishLater({ status: "completed", exitCode: 0, reason: null });
    const started = (await h.manager.execCommand(execInput({ terminal: true }), AbortSignal.abort())) as Execution;
    await settledRead(h, started.executionId);
    const cleaned = await h.manager.readProcess(read(started.executionId, { from: "start", verbose: false }));
    expect(cleaned.output).toEqual([{ stream: "terminal", data: "red\nprogress 100%\ndone\n" }]);
    expect(cleaned).toMatchObject({ totalOutputBytes: Buffer.byteLength(raw), hasMoreOutput: false });
    expect(outputText(await h.manager.readProcess(read(started.executionId, { from: "start", raw: true })))).toBe(raw);
  });

  it("leaves an escape sequence cut by the page end for the next page", async () => {
    const h = harness();
    const process = new FakeProcess().emit("stdout", "abc\u001b[3");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ terminal: true }), AbortSignal.abort())) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "start" }))).status === "running",
    );
    await until(
      async () =>
        outputText(await h.manager.readProcess(read(started.executionId, { from: "start", raw: true }))).length === 6,
    );
    const first = await h.manager.readProcess(read(started.executionId, { from: "start" }));
    expect(outputText(first)).toBe("abc");
    expect(first).toMatchObject({ outputBytes: 3, hasMoreOutput: true });
    process.emit("stdout", "1mdef\r\n").finish({ status: "completed", exitCode: 0, reason: null });
    await settledRead(h, started.executionId);
    const second = await h.manager.readProcess(read(started.executionId, { cursor: first.nextCursor as string }));
    expect(outputText(second)).toBe("def\n");
    // A page too small to hold the whole sequence drops it instead of stalling.
    const tiny = await h.manager.readProcess(
      read(started.executionId, { cursor: first.nextCursor as string, maxOutputBytes: 4 }),
    );
    expect(outputText(tiny)).toBe("");
    expect(tiny.outputBytes).toBe(4);
  });

  it("hands back a cursor before an escape sequence still arriving when the wait ends", async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess().emit("stdout", "old\n\u001b[3");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(
      execInput({ terminal: true, stdin: true }),
      AbortSignal.abort(),
    )) as Execution;
    await until(
      async () =>
        outputText(await h.manager.readProcess(read(started.executionId, { from: "start", raw: true }))).length === 7,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    const waited = await h.manager.readProcess(read(started.executionId, { waitSeconds: 1 }));
    expect(outputText(waited)).toBe("");
    // The page starts at byte 4, before the sequence, and the cursor stays there instead of moving to byte 7.
    expect(waited).toMatchObject({ status: "running", skippedBytes: 4, outputBytes: 0 });
    expect(waited.nextCursor).toBe(waited.readFromCursor);
    process.emit("stdout", "2mgreen\u001b[0m\n");
    await until(
      async () =>
        outputText(await h.manager.readProcess(read(started.executionId, { from: "start", raw: true }))).length > 7,
    );
    const next = await h.manager.readProcess(read(started.executionId, { cursor: waited.nextCursor as string }));
    expect(outputText(next)).toBe("green\n");
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("drops an escape sequence the output ended inside once the command has exited", async () => {
    const h = harness({ outputQuietMs: 200 });
    const process = new FakeProcess().emit("stdout", "old\n\u001b[3");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(
      execInput({ terminal: true, stdin: true }),
      AbortSignal.abort(),
    )) as Execution;
    await until(
      async () =>
        outputText(await h.manager.readProcess(read(started.executionId, { from: "start", raw: true }))).length === 7,
    );
    const open = await h.manager.readProcess(read(started.executionId, { waitSeconds: 0 }));
    expect(open).toMatchObject({ status: "running", outputBytes: 0 });
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await settledRead(h, started.executionId);
    const closed = await h.manager.readProcess(read(started.executionId, { cursor: open.nextCursor as string }));
    expect(closed).toMatchObject({ status: "exited", outputBytes: 3, hasMoreOutput: false, output: [] });
    expect(closed.nextCursor).toBe(closed.latestCursor);
  });

  it("moves past an escape sequence longer than the page while the command still runs", async () => {
    const h = harness();
    const process = new FakeProcess().emit("stdout", "abc\u001b[31mred\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ terminal: true }), AbortSignal.abort())) as Execution;
    await until(
      async () =>
        outputText(await h.manager.readProcess(read(started.executionId, { from: "start", raw: true }))).length === 12,
    );
    const first = await h.manager.readProcess(read(started.executionId, { from: "start", maxOutputBytes: 3 }));
    expect(outputText(first)).toBe("abc");
    // More output already follows the cut sequence, so the page budget, not missing output, cut it.
    const tiny = await h.manager.readProcess(
      read(started.executionId, { cursor: first.nextCursor as string, maxOutputBytes: 4 }),
    );
    expect(tiny).toMatchObject({ status: "running", outputBytes: 4 });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("leaves output without a terminal untouched", async () => {
    const h = harness();
    const text = "\u001b[1mbold\u001b[0m\r\n";
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", text).finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = await h.manager.execCommand(execInput());
    expect(outputText(result)).toBe(text);
  });
});

describe("result headers", () => {
  type Tail = { from: number; to: number; output: { stream: string; data: string }[]; lineBreakAdded: boolean };
  const numbered = (count: number): string =>
    Array.from({ length: count }, (_, index) => `line ${String(index).padStart(5, "0")}\n`).join("");
  function exited(h: Harness, text: string): void {
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", text).finishLater({ status: "completed", exitCode: 0, reason: null });
  }
  const tailText = (result: Record<string, unknown>): string =>
    (result.tail as Tail).output.map((event) => event.data).join("");

  it("reports how long the call waited on both exec paths, measured from the call", async () => {
    const h = harness();
    h.serverless.onStart = () => new FakeProcess().killDisconnects();
    const before = Date.now();
    const plain = await h.manager.execCommand(execInput({ verbose: false, waitSeconds: 1 }));
    const measured = (Date.now() - before) / 1000;
    expect(plain.status).toBe("running");
    expect(plain.waitedSeconds).toBeGreaterThanOrEqual(0.9);
    expect(plain.waitedSeconds).toBeLessThanOrEqual(measured + 0.1);
    const outcome = await h.manager.execCommandOrTask(execInput({ verbose: false, stdin: true }));
    if (outcome.kind !== "result") throw new Error("expected an inline result");
    expect(outcome.result.status).toBe("running");
    expect(outcome.result.waitedSeconds).toEqual(expect.any(Number));
    const finished = await h.manager.readProcess(
      read(String(plain.executionId), { verbose: false, waitSeconds: 0, from: "start" }),
    );
    expect(finished.waitedSeconds).toBeLessThan(0.5);
  });

  it("reports how long a running command has been quiet, and whether it has printed anything", async () => {
    const h = harness();
    const process = new FakeProcess().killDisconnects();
    h.serverless.onStart = () => process;
    const started = await h.manager.execCommand(execInput({ verbose: false, waitSeconds: 0 }));
    await until(async () => (await h.manager.readProcess(read(String(started.executionId)))).status === "running");
    const silent = await h.manager.readProcess(read(String(started.executionId), { verbose: false, from: "start" }));
    expect(silent).toMatchObject({ status: "running", outputSeen: false, quietSeconds: expect.any(Number) });
    process.emit("stdout", "tick\n");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const quiet = await h.manager.readProcess(read(String(started.executionId), { verbose: false, from: "start" }));
    expect(quiet.outputSeen).toBe(true);
    expect(quiet.quietSeconds).toBeGreaterThanOrEqual(0.2);
    expect(OUTPUT_SCHEMAS.read_process.safeParse(quiet).success).toBe(true);
  });

  it("gives the run's facts and label on the first result only, and marks a resting result", async () => {
    const h = harness();
    const first = await h.manager.execCommand(execInput({ verbose: false, label: "build", operationId: "op-facts" }));
    expect(first).toMatchObject({
      label: "build",
      resting: true,
      operationId: "op-facts",
      resources: { vcpuCount: 2, memSizeMib: 4096 },
    });
    expect(OUTPUT_SCHEMAS.exec_command.safeParse(first).success).toBe(true);
    const later = await h.manager.readProcess(read(String(first.executionId), { verbose: false, from: "start" }));
    expect(later).toMatchObject({ label: "build", resting: true });
    expect(later).not.toHaveProperty("resources");
    expect(later).not.toHaveProperty("operationId");
    const forTask = await h.manager.readProcess(
      read(String(first.executionId), { verbose: false, until: "exit" }),
      undefined,
      { runFacts: true },
    );
    expect(forTask).toMatchObject({ operationId: "op-facts", resources: { vcpuCount: 2, memSizeMib: 4096 } });
  });

  it("states the window of a compact page in transcript positions", async () => {
    const h = harness();
    exited(h, "0123456789");
    const started = await h.manager.execCommand(execInput({ verbose: false, maxOutputBytes: 4 }));
    expect(started).toMatchObject({ shownFrom: 0, shownTo: 4, outputEnd: 10, outputStart: 0, unreadBytes: 6 });
    const next = await h.manager.readProcess(
      read(String(started.executionId), { verbose: false, cursor: String(started.nextCursor), maxOutputBytes: 4 }),
    );
    expect(next).toMatchObject({ shownFrom: 4, shownTo: 8, outputEnd: 10 });
    expect(next).not.toHaveProperty("skippedBytes");
  });

  it("carries the line-aligned end of an ended run's output after a head page, without overlap", async () => {
    const h = harness();
    const text = numbered(6000);
    exited(h, text);
    const result = await h.manager.execCommand(execInput({ verbose: false, maxOutputBytes: 8192 }));
    const tail = result.tail as Tail;
    expect(tail).toBeDefined();
    expect(result.shownFrom).toBe(0);
    expect(result.shownTo).toBe(8192 - 2048);
    expect(outputText(result)).toBe(text.slice(0, 8192 - 2048));
    expect(tail.to).toBe(text.length);
    expect(tail.from).toBeGreaterThan(Number(result.shownTo));
    expect(text[tail.from - 1]).toBe("\n");
    expect(tail.to - tail.from).toBeLessThanOrEqual(2048);
    expect(tailText(result)).toBe(text.slice(tail.from));
    expect(tail.lineBreakAdded).toBe(!text.slice(0, 8192 - 2048).endsWith("\n"));
    expect(result.unreadBytes).toBe(text.length - (8192 - 2048));
    expect(OUTPUT_SCHEMAS.exec_command.safeParse(result).success).toBe(true);
    const fromStart = await h.manager.readProcess(
      read(String(result.executionId), { verbose: false, from: "start", maxOutputBytes: 8192 }),
    );
    expect(fromStart.tail).toEqual(tail);
  });

  it("says a line break was added when the head page ends mid-line", async () => {
    const h = harness();
    const text = `${"a".repeat(10_000)}\n${numbered(2000)}`;
    exited(h, text);
    const result = await h.manager.execCommand(execInput({ verbose: false, maxOutputBytes: 8192 }));
    expect((result.tail as Tail).lineBreakAdded).toBe(true);
    expect(outputText(result).endsWith("\n")).toBe(false);
  });

  it.each([
    ["all output fits, even with a long last line", `short\n${"x".repeat(5000)}`, 32_768],
    ["the page is too small for a 256-byte tail", numbered(500), 1000],
  ])("carries no tail when %s", async (_name, text, maxOutputBytes) => {
    const h = harness();
    exited(h, text);
    const result = await h.manager.execCommand(execInput({ verbose: false, maxOutputBytes }));
    expect(result).not.toHaveProperty("tail");
    expect(outputText(result)).toBe(text.slice(0, Math.min(text.length, maxOutputBytes)));
  });

  it("carries no tail on cursor continuation pages, reads of the end, running runs or write_stdin", async () => {
    const h = harness();
    const text = numbered(6000);
    exited(h, text);
    const first = await h.manager.execCommand(execInput({ verbose: false, maxOutputBytes: 8192 }));
    const id = String(first.executionId);
    const next = await h.manager.readProcess(
      read(id, { verbose: false, cursor: String(first.nextCursor), maxOutputBytes: 8192 }),
    );
    expect(next).not.toHaveProperty("tail");
    expect(
      await h.manager.readProcess(read(id, { verbose: false, from: "end", maxOutputBytes: 8192 })),
    ).not.toHaveProperty("tail");
    const process = new FakeProcess().emit("stdout", text);
    h.serverless.onStart = () => process;
    const live = await h.manager.execCommand(execInput({ verbose: false, maxOutputBytes: 8192, stdin: true }));
    expect(live.status).toBe("running");
    expect(live).not.toHaveProperty("tail");
    await h.manager.writeStdin(write(String(live.executionId), { data: "x", writeId: "w1", verbose: false }));
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await until(async () => (await h.manager.readProcess(read(String(live.executionId)))).completionConfirmed === true);
    const replay = await h.manager.writeStdin(
      write(String(live.executionId), {
        data: "x",
        writeId: "w1",
        verbose: false,
        maxOutputBytes: 8192,
        cursor: String((await h.manager.readProcess(read(String(live.executionId)))).earliestCursor),
      }),
    );
    expect(replay.shownFrom).toBe(0);
    expect(replay).not.toHaveProperty("tail");
  });

  it("fits a full page, header and tail within resultBytes and pages from the head exactly once", async () => {
    const h = harness({ limits: { resultBytes: 4096 } });
    const text = numbered(6000);
    expect(text.length).toBeGreaterThan(60_000);
    exited(h, text);
    const first = await h.manager.execCommand(
      execInput({ verbose: false, maxOutputBytes: 65_536, label: "budget", operationId: "op-budget" }),
    );
    const rendered = renderResult(first);
    expect(renderedBytes(first)).toBeLessThanOrEqual(4096);
    expect(rendered).toContain("Run: 2 vCPU, 4096 MiB; operationId op-budget");
    expect(rendered).toMatch(/^Shown: bytes 0–\d+ of \d+, then the last \d+ bytes/mu);
    expect(rendered).toMatch(/\n\[… \d+ bytes not shown(?:; line break added)? …\]\n/u);
    expect(first.tail).toBeDefined();
    let result: Record<string, unknown> = first;
    let collected = "";
    for (;;) {
      expect(renderedBytes(result)).toBeLessThanOrEqual(4096);
      collected += outputText(result);
      if (result.hasMoreOutput !== true) break;
      result = await h.manager.readProcess(
        read(String(first.executionId), { verbose: false, cursor: String(result.nextCursor), maxOutputBytes: 65_536 }),
      );
    }
    expect(collected).toBe(text);
  });

  it("counts the completed runs a listing hides across all its pages", async () => {
    const h = harness();
    const runners: FakeProcess[] = [];
    h.serverless.onStart = (spec) => {
      if (!(spec.env[SOURCE_ENV_NAME] ?? "").includes("sleep"))
        return new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
      const runner = new FakeProcess();
      runners.push(runner);
      return runner;
    };
    for (let index = 0; index < 3; index++) await h.manager.execCommand(execInput({ command: `true ${index}` }));
    await h.manager.execCommand(execInput({ command: "sleep 1" }));
    await h.manager.execCommand(execInput({ command: "sleep 2" }));
    const page = await h.manager.listProcesses(list({ limit: 1, verbose: false }));
    expect(page).toMatchObject({ hiddenCompleted: 3 });
    expect(page.executions).toHaveLength(1);
    const second = await h.manager.listProcesses(
      list({ limit: 1, verbose: false, continuationToken: String(page.continuationToken) }),
    );
    expect(second).toMatchObject({ hiddenCompleted: 3 });
    expect(await h.manager.listProcesses(list({ includeCompleted: true, verbose: false }))).not.toHaveProperty(
      "hiddenCompleted",
    );
    const entry = (page.executions as Record<string, unknown>[])[0];
    expect(entry).toMatchObject({ operationId: expect.any(String), resources: { vcpuCount: 2, memSizeMib: 4096 } });
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(page).success).toBe(true);
    for (const runner of runners) runner.finish({ status: "completed", exitCode: 0, reason: null });
  });
});

describe("result header review findings", () => {
  type Tail = { from: number; to: number; output: { stream: string; data: string }[] };
  const body = `${Array.from({ length: 7500 }, (_, index) => `row ${String(index).padStart(5, "0")}\n`).join("")}ERROR at end\n`;

  it("carries the tail on the cursor read that first reports the run as ended, and not on the pages after it", async () => {
    const h = harness();
    const process = new FakeProcess().emit("stdout", "start\n");
    h.serverless.onStart = () => process;
    const started = await h.manager.execCommand(execInput({ verbose: false, waitSeconds: 0 }));
    const id = String(started.executionId);
    await until(async () => outputText(await h.manager.readProcess(read(id, { from: "start" }))) === "start\n");
    const running = await h.manager.readProcess(read(id, { verbose: false, from: "start" }));
    expect(running.status).toBe("running");
    setTimeout(() => process.emit("stdout", body).finish({ status: "completed", exitCode: 3, reason: null }), 20);
    const ended = await h.manager.readProcess(
      read(id, {
        verbose: false,
        cursor: String(running.nextCursor),
        until: "exit",
        waitSeconds: 2,
        maxOutputBytes: 24_576,
      }),
    );
    expect(ended).toMatchObject({ status: "exited", exitCode: 3, resting: true });
    const tail = ended.tail as Tail;
    expect(tail).toBeDefined();
    expect(tail.output.map((event) => event.data).join("")).toMatch(/ERROR at end\n$/u);
    expect(renderResult(ended)).toContain("ERROR at end");
    // The next cursor page is not a first look: no tail, and its unread count says what the tail already showed.
    const next = await h.manager.readProcess(
      read(id, { verbose: false, cursor: String(ended.nextCursor), maxOutputBytes: 4096 }),
    );
    expect(next).not.toHaveProperty("tail");
    const unread = Number(next.unreadBytes);
    expect(next.unreadShownBefore).toBe(Number(next.outputEnd) - tail.from);
    expect(renderResult(next)).toContain(
      `${unread} bytes after are unread (the last ${String(next.unreadShownBefore)} of them were shown as an earlier result's tail)`,
    );
    expect(OUTPUT_SCHEMAS.read_process.safeParse(next).success).toBe(true);
    // The mark travels on: the page after that still neither repeats the tail nor forgets it was shown.
    const third = await h.manager.readProcess(
      read(id, { verbose: false, cursor: String(next.nextCursor), maxOutputBytes: 4096 }),
    );
    expect(third).not.toHaveProperty("tail");
    expect(third.unreadShownBefore).toBe(Number(third.outputEnd) - tail.from);
  });

  it("gives the tail to a cursor read after a write_stdin result that saw the run end without one", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = await h.manager.execCommand(execInput({ verbose: false, stdin: true }));
    const id = String(started.executionId);
    await until(async () => (await h.manager.readProcess(read(id))).status === "running");
    // The program answers the input with 60 KB and exits. The write's page is not full at 64 KiB, so it waits
    // and sees the end; the 40,000-byte result budget then shrinks it, leaving bytes unread.
    const answer = `${"x".repeat(59_000)}\nERROR at end\n`;
    process.sendInput = async () => {
      process.emit("stdout", answer).finish({ status: "completed", exitCode: 3, reason: null });
    };
    const written = await h.manager.writeStdin(
      write(id, { data: "quit\n", verbose: false, waitSeconds: 2, maxOutputBytes: 65_536 }),
    );
    expect(written.status).toBe("exited");
    expect(written).not.toHaveProperty("tail");
    expect(Number(written.unreadBytes)).toBeGreaterThan(0);
    const next = await h.manager.readProcess(
      read(id, { verbose: false, cursor: String(written.nextCursor), until: "exit", maxOutputBytes: 4096 }),
    );
    expect(next.tail).toBeDefined();
    expect(next).not.toHaveProperty("unreadShownBefore");
    expect(renderResult(next)).toContain("ERROR at end");
  });

  it("gives the tail to every caller that reads with the same unmarked cursor, concurrently", async () => {
    const h = harness();
    const process = new FakeProcess().emit("stdout", "start\n");
    h.serverless.onStart = () => process;
    const started = await h.manager.execCommand(execInput({ verbose: false, waitSeconds: 0 }));
    const id = String(started.executionId);
    await until(async () => outputText(await h.manager.readProcess(read(id, { from: "start" }))) === "start\n");
    const running = await h.manager.readProcess(read(id, { verbose: false, from: "start" }));
    const cursor = String(running.nextCursor);
    const reads = [1, 2].map(() =>
      h.manager.readProcess(
        read(id, { verbose: false, cursor, until: "exit", waitSeconds: 2, maxOutputBytes: 24_576 }),
      ),
    );
    setTimeout(() => process.emit("stdout", body).finish({ status: "completed", exitCode: 3, reason: null }), 20);
    for (const result of await Promise.all(reads)) {
      expect(result.tail).toBeDefined();
      expect(result).not.toHaveProperty("unreadShownBefore");
      expect(renderResult(result)).not.toContain("earlier result's tail");
    }
  });

  it("gives the tail to the cursor read after a page the result budget shrank below a tail", async () => {
    // At 1600 bytes the first page's long Run line leaves no room for a 256-byte tail; the next page has room.
    const h = harness({ limits: { resultBytes: 1600 } });
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", body).finishLater({ status: "completed", exitCode: 3, reason: null });
    const first = await h.manager.execCommand(
      execInput({ verbose: false, maxOutputBytes: 65_536, operationId: "o".repeat(120) }),
    );
    expect(first.status).toBe("exited");
    expect(first).not.toHaveProperty("tail");
    const next = await h.manager.readProcess(
      read(String(first.executionId), { verbose: false, cursor: String(first.nextCursor), maxOutputBytes: 65_536 }),
    );
    expect(next.tail).toBeDefined();
    expect(renderedBytes(next)).toBeLessThanOrEqual(1600);
  });

  it("points a verbose caller with a foreign cursor at the Page: line's next cursor", async () => {
    const h = harness();
    const first = (await h.manager.execCommand(execInput())) as Execution;
    const second = (await h.manager.execCommand(execInput())) as Execution;
    const error = await rejection(
      h.manager.readProcess(read(second.executionId, { cursor: String(first.nextCursor), verbose: true })),
    );
    expect(error.code).toBe("CURSOR_INVALID");
    expect(error.recovery).toContain("next on its Page: line when verbose");
  });

  it("says an unknown start outcome once", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "connection reset");
    };
    const text = renderResult(await h.manager.execCommand(execInput({ verbose: false })));
    expect(text.match(/unknown/giu)).toHaveLength(1);
    expect(text).toContain("Starting the execution got no clear answer: connection reset");
  });

  it("names the rejoin for a caller-set operationId and the side-effect check for a generated one", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "connection reset");
    };
    const rejoinable = await h.manager.execCommand(execInput({ operationId: "op-deploy", verbose: false }));
    expect(rejoinable).toMatchObject({ status: "unknown", operationId: "op-deploy", operationIdSet: true });
    expect(renderResult(rejoinable)).toContain(
      "look it up with list_processes operationId=op-deploy, then call exec_command with the same operationId and arguments to rejoin it rather than start a second run",
    );
    // Rejoining with the same operationId returns the original execution, not a second run.
    const rejoined = await h.manager.execCommand(execInput({ operationId: "op-deploy", verbose: false }));
    expect(rejoined.executionId).toBe(rejoinable.executionId);
    expect(h.serverless.starts).toHaveLength(1);

    const generated = (await h.manager.execCommand(execInput({ verbose: false }))) as Execution & {
      operationId: string;
    };
    expect(generated).toMatchObject({ status: "unknown", operationIdSet: false });
    expect(renderResult(generated)).toContain(
      `no operationId was set, so a rerun starts a second command: check the command's side effects first (the server generated ${generated.operationId}, which list_processes operationId=${generated.operationId} still finds)`,
    );
    const verbose = await h.manager.readProcess(read(generated.executionId, { verbose: true }));
    expect(verbose).toMatchObject({ operationIdSet: false });
    expect(renderResult(verbose)).toContain("no operationId was set");
    // The generated ID does find it.
    const found = await h.manager.listProcesses(list({ operationId: generated.operationId, verbose: false }));
    expect(found.operation).toMatchObject({ status: "found", execution: { executionId: generated.executionId } });
    // A listing is the lookup, so its entries carry no lookup advice.
    const listing = renderResult(await h.manager.listProcesses(list({ includeCompleted: true, verbose: false })));
    expect(listing).not.toContain("no operationId was set");
    expect(listing).not.toContain("rejoin");
  });
});

describe("execution handles", () => {
  const stop = (executionId: string): Parameters<Harness["manager"]["terminateProcess"]>[0] => ({
    executionId,
    waitSeconds: 2,
    maxOutputBytes: 1024,
    raw: false,
    verbose: true,
  });
  const resolvedKinds = (h: Harness): unknown[] =>
    h.logger.events.filter((event) => event.name === "execution.handle_resolved").map((event) => event.fields.kind);

  it("reads, writes to and stops an execution by its label or a unique ID suffix of six characters", async () => {
    const h = harness();
    const process = new FakeProcess().killDisconnects();
    h.serverless.onStart = (spec) =>
      (spec.env[SOURCE_ENV_NAME] ?? "").includes("cat")
        ? process
        : new FakeProcess().emit("stdout", "ok\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    const done = (await h.manager.execCommand(execInput({ label: "build" }))) as Execution;
    const open = (await h.manager.execCommand(execInput({ command: "cat", stdin: true, label: "repl" }))) as Execution;
    await until(() => h.serverless.starts.length === 2);

    expect(await h.manager.readProcess(read("build", { from: "start" }))).toMatchObject({
      executionId: done.executionId,
      status: "exited",
    });
    expect(await h.manager.readProcess(read(done.executionId.slice(-6), { from: "start" }))).toMatchObject({
      executionId: done.executionId,
    });
    expect(await h.manager.writeStdin(write("repl", { data: "x\n" }))).toMatchObject({
      executionId: open.executionId,
      deliveryStatus: "handedOff",
    });
    expect(process.inputs).toEqual(["x\n"]);
    expect(await h.manager.terminateProcess(stop(open.executionId.slice(-7)))).toMatchObject({
      executionId: open.executionId,
      status: "exited",
      stopReason: "user",
    });
    expect(resolvedKinds(h)).toEqual(["label", "suffix", "label", "suffix"]);
    await h.manager.readProcess(read(done.executionId));
    expect(resolvedKinds(h).at(-1)).toBe("exact");
  });

  it("refuses a suffix shorter than six characters and names the near misses of an unknown reference", async () => {
    const h = harness();
    const done = (await h.manager.execCommand(execInput({ label: "nightly-build" }))) as Execution;
    const short = await rejection(h.manager.readProcess(read(done.executionId.slice(-5))));
    expect(short.code).toBe("EXECUTION_NOT_FOUND");

    // One character off in the random part, as a mistyped ID is.
    const last = done.executionId.at(-1) === "0" ? "1" : "0";
    const typo = `${done.executionId.slice(0, -1)}${last}`;
    const missing = await rejection(h.manager.readProcess(read(typo)));
    expect(missing.code).toBe("EXECUTION_NOT_FOUND");
    expect(missing.context.candidates).toEqual([
      {
        executionId: done.executionId,
        label: "nightly-build",
        status: "exited",
        serverInstanceId: h.instanceId,
        origin: null,
      },
    ]);
    expect(missing.message).toBe(
      `No execution matches ${typo}; did you mean ${done.executionId} ("nightly-build", exited)?`,
    );
    expect(missing.context.suggestedExecutionId).toBe(done.executionId);
    expect(missing.recovery).toMatch(/^If that is the execution you meant, retry with its ID\. /u);
    const misspelt = await rejection(h.manager.readProcess(read("nightly-buidl")));
    expect(misspelt.context.candidates).toEqual([expect.objectContaining({ executionId: done.executionId })]);
    expect(resolvedKinds(h)).toEqual([]);
  });

  it("fails closed with every candidate when a label or a suffix matches more than one execution", async () => {
    const h = harness();
    const first = (await h.manager.execCommand(execInput({ label: "tests" }))) as Execution;
    const second = (await h.manager.execCommand(execInput({ label: "tests" }))) as Execution;
    const twice = await rejection(h.manager.readProcess(read("tests")));
    expect(twice.code).toBe("EXECUTION_AMBIGUOUS");
    expect(twice.context.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ executionId: first.executionId, label: "tests" }),
        expect.objectContaining({ executionId: second.executionId, label: "tests" }),
      ]),
    );
    expect(twice.context.candidates).toHaveLength(2);

    // A label of one execution that is also the ID suffix of another names two executions.
    const suffix = first.executionId.slice(-8);
    await h.manager.execCommand(execInput({ label: suffix }));
    const crossed = await rejection(h.manager.terminateProcess(stop(suffix)));
    expect(crossed.code).toBe("EXECUTION_AMBIGUOUS");
    expect(crossed.context.candidates).toHaveLength(2);
    expect(resolvedKinds(h)).toEqual([]);
  });

  it("keeps task IDs exact: a label or suffix finds no task", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const outcome = await h.manager.execCommandOrTask(execInput({ command: "sleep 30", label: "job", waitSeconds: 0 }));
    if (outcome.kind !== "task") throw new Error("expected a task");
    expect(h.manager.taskView(outcome.executionId)).toMatchObject({ status: "working" });
    expect(h.manager.taskView("job")).toBeUndefined();
    expect(h.manager.taskView(outcome.executionId.slice(-8))).toBeUndefined();
    expect(h.manager.cancelTask("job")).toBe(false);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("lists only executions with exactly the label asked for, and keys continuations by it", async () => {
    const h = harness();
    const running = new FakeProcess();
    h.serverless.onStart = (spec) =>
      (spec.env[SOURCE_ENV_NAME] ?? "").includes("sleep")
        ? running
        : new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    const done = (await h.manager.execCommand(execInput({ command: "true", label: "gate" }))) as Execution;
    const active = (await h.manager.execCommand(execInput({ command: "sleep 9", label: "gate" }))) as Execution;
    await h.manager.execCommand(execInput({ command: "true", label: "gate-2" }));
    await h.manager.execCommand(execInput({ command: "true" }));
    const ids = (result: Record<string, unknown>): string[] =>
      (result.executions as Execution[]).map((execution) => execution.executionId);

    const active_ = await h.manager.listProcesses(list({ label: "gate" }));
    expect(ids(active_)).toEqual([active.executionId]);
    // Only the hidden executions that carry the label are counted.
    expect(active_.hiddenCompleted).toBe(1);
    expect(ids(await h.manager.listProcesses(list({ label: "gate", includeCompleted: true })))).toEqual([
      done.executionId,
      active.executionId,
    ]);
    expect(ids(await h.manager.listProcesses(list({ label: "nothing", includeCompleted: true })))).toEqual([]);

    const page = await h.manager.listProcesses(list({ label: "gate", includeCompleted: true, limit: 1 }));
    const token = String(page.continuationToken);
    expect(
      ids(
        await h.manager.listProcesses(
          list({ label: "gate", includeCompleted: true, limit: 1, continuationToken: token }),
        ),
      ),
    ).toEqual([active.executionId]);
    const unlabelled = await rejection(
      h.manager.listProcesses(list({ includeCompleted: true, limit: 1, continuationToken: token })),
    );
    expect(unlabelled.code).toBe("CURSOR_INVALID");
    running.finish({ status: "completed", exitCode: 0, reason: null });
  });
});

describe("contact time", () => {
  it("freezes elapsed time at the last contact once the connection is lost, and reports the gap", async () => {
    const h = harness();
    const process = new FakeProcess().emit("stdout", "working\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(
      execInput({ command: "sleep 600", timeoutSeconds: 600, stdin: true, verbose: false }),
    )) as Execution;
    await until(async () => (await h.manager.readProcess(read(started.executionId))).totalOutputBytes === 8);
    const contact = Date.parse(
      String((await h.manager.readProcess(read(started.executionId, { from: "start" }))).lastContactAt),
    );
    process.breakStream();
    await until(async () => (await h.manager.readProcess(read(started.executionId))).status === "unknown");
    const lostAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(lostAt + 120_000);
    try {
      const compact = await h.manager.readProcess(read(started.executionId, { verbose: false }));
      expect(compact).toMatchObject({ status: "unknown" });
      expect(compact.elapsedSeconds).toBeLessThan(5);
      expect(compact.sinceContactSeconds).toBeGreaterThanOrEqual(120);
      expect(compact).not.toHaveProperty("timeoutReached");
      expect(OUTPUT_SCHEMAS.read_process.safeParse(compact).success).toBe(true);
      const verbose = await h.manager.readProcess(read(started.executionId));
      expect(Date.parse(String(verbose.lastContactAt))).toBe(contact);
      expect(verbose.elapsedSeconds).toBe(compact.elapsedSeconds);
      expect(verbose.sinceContactSeconds).toBe(compact.sinceContactSeconds);
      expect(OUTPUT_SCHEMAS.read_process.safeParse(verbose).success).toBe(true);

      // A run lost well before its deadline is not reported as timed out once the deadline passes.
      clock.mockReturnValue(lostAt + 700_000);
      const past = await h.manager.readProcess(read(started.executionId));
      expect(past).toMatchObject({ status: "unknown", timeoutReached: false });
      expect(past.elapsedSeconds).toBe(compact.elapsedSeconds);
    } finally {
      clock.mockRestore();
    }
  });

  it("reports no contact gap while the command runs, and advances contact on acknowledged input", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "cat", stdin: true }))) as Execution;
    await until(async () => (await h.manager.readProcess(read(started.executionId))).status === "running");
    const before = await h.manager.readProcess(read(started.executionId));
    expect(before).not.toHaveProperty("sinceContactSeconds");
    expect(await h.manager.readProcess(read(started.executionId, { verbose: false }))).not.toHaveProperty(
      "sinceContactSeconds",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await h.manager.writeStdin(write(started.executionId, { data: "x\n" }));
    const after = await h.manager.readProcess(read(started.executionId));
    expect(Date.parse(String(after.lastContactAt))).toBeGreaterThan(Date.parse(String(before.lastContactAt)));
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("counts an unknown start from acceptance, the only contact it had", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "connection reset");
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    expect(started).toMatchObject({ status: "unknown", lastContactAt: started.createdAt, elapsedSeconds: 0 });
  });
});

describe("stop delivery", () => {
  const stop = (
    executionId: string,
    overrides: Partial<Parameters<Harness["manager"]["terminateProcess"]>[0]> = {},
  ): Parameters<Harness["manager"]["terminateProcess"]>[0] => ({
    executionId,
    waitSeconds: 2,
    maxOutputBytes: 1024,
    raw: false,
    verbose: true,
    ...overrides,
  });

  it("reports a serverless stop the provider accepted as delivered, in both forms", async () => {
    const h = harness();
    h.serverless.onStart = () => new FakeProcess().killDisconnects();
    const started = (await h.manager.execCommand(execInput({ command: "sleep 30", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    const stopped = await h.manager.terminateProcess(stop(started.executionId));
    expect(stopped).toMatchObject({ status: "exited", stopRequested: "user", stopDelivery: "delivered" });
    expect(OUTPUT_SCHEMAS.terminate_process.safeParse(stopped).success).toBe(true);
    const compact = await h.manager.readProcess(read(started.executionId, { verbose: false }));
    expect(compact).toMatchObject({ stopRequested: "user", stopDelivery: "delivered" });
    expect(OUTPUT_SCHEMAS.read_process.safeParse(compact).success).toBe(true);
  });

  it("reports a kill the provider refused as failed", async () => {
    const h = harness();
    const process = new FakeProcess();
    process.onKill = () => {
      process.breakStream("Process is disconnected");
      throw new ProviderError("transport", "socket closed");
    };
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 30", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    expect(await h.manager.terminateProcess(stop(started.executionId))).toMatchObject({
      status: "unknown",
      stopRequested: "user",
      stopDelivery: "failed",
    });
  });

  it("reports a stop on an execution whose connection is lost as not delivered, and changes nothing", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 30", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 1);
    process.breakStream();
    await until(async () => (await h.manager.readProcess(read(started.executionId))).status === "unknown");
    const stopped = await h.manager.terminateProcess(stop(started.executionId, { verbose: false }));
    expect(stopped).toMatchObject({
      status: "unknown",
      stopRequested: "user",
      stopDelivery: "notDelivered",
      stopReason: "interrupted",
    });
    expect(process.killed).toBe(0);
    expect(OUTPUT_SCHEMAS.terminate_process.safeParse(stopped).success).toBe(true);
  });

  it("leaves a finished execution without a delivery, and shows a queued stop only once it is sent", async () => {
    const h = harness();
    const done = (await h.manager.execCommand(execInput())) as Execution;
    const finished = await h.manager.terminateProcess(stop(done.executionId));
    expect(finished).toMatchObject({ status: "exited", stopRequested: null, stopDelivery: null });

    const process = new FakeProcess().killDisconnects();
    let release: (process: FakeProcess) => void = () => undefined;
    h.serverless.onStart = () =>
      new Promise<FakeProcess>((resolve) => {
        release = resolve;
      });
    const started = (await h.manager.execCommand(execInput({ command: "sleep 30", stdin: true }))) as Execution;
    await until(() => h.serverless.starts.length === 2);
    const queued = await h.manager.terminateProcess(stop(started.executionId, { waitSeconds: 0 }));
    expect(queued).toMatchObject({ status: "starting", stopRequested: "user", stopDelivery: null });
    const compact = await h.manager.readProcess(read(started.executionId, { verbose: false }));
    // A stop not yet sent is not shown as a stop.
    expect(compact).not.toHaveProperty("stopRequested");
    expect(compact).not.toHaveProperty("stopDelivery");
    release(process);
    expect(await settledRead(h, started.executionId)).toMatchObject({
      status: "exited",
      stopRequested: "user",
      stopDelivery: "delivered",
    });
  });

  it("reports a dedicated stop as delivered once the kill is accepted or the environment is retired", async () => {
    const h = dedicatedHarness({ killSettleMs: 50 });
    const process = new FakeProcess();
    process.onKill = () => undefined;
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { from: "start" }))).status === "running",
    );
    await h.manager.terminateProcess(stop(started.executionId, { waitSeconds: 0 }));
    await until(async () => (await h.manager.readProcess(read(started.executionId))).stopDelivery === "delivered");

    const provisioning = dedicatedHarness();
    provisioning.dedicated.onCreate = (created) => {
      created.pendingRefreshes = -1;
    };
    const waiting = (await provisioning.manager.execCommand(execInput())) as Execution;
    expect(await provisioning.manager.terminateProcess(stop(waiting.executionId))).toMatchObject({
      status: "failedToStart",
      stopRequested: "user",
      stopDelivery: "delivered",
    });
  });
});

describe("exit-status evidence", () => {
  /**
   * Start a serverless command and lose its stream, so its outcome is unknown.
   *
   * @param h - Harness to run in
   * @param overrides - Execution input overrides
   * @returns The execution, now unknown
   */
  async function lost(h: Harness, overrides: Partial<ExecInput> = {}): Promise<Execution> {
    const process = new FakeProcess().emit("stdout", "partial\n");
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(
      execInput({ command: "make gate", stdin: true, timeoutSeconds: 600, ...overrides }),
    )) as Execution;
    await until(() => h.serverless.starts.length === 1);
    process.breakStream();
    await until(() => h.logger.events.some((event) => event.name === "execution.stream_failed"));
    // Reading or listing would probe for evidence, so the test waits without either.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return started;
  }
  const key = (h: Harness, executionId: string): string => `${h.instanceId}/${executionId}`;
  const active = async (h: Harness): Promise<number> =>
    ((await h.manager.listProcesses(list({ includeServerInfo: true }))).limits as { activeExecutions: number })
      .activeExecutions;

  it("settles a dedicated execution whose connection was lost from its exit-status file, and otherwise keeps it unknown", async () => {
    for (const left of [{ exitCode: 3, exitedAt: Date.now() }, null]) {
      const h = dedicatedHarness();
      const process = new FakeProcess();
      h.dedicated.onCreate = (created) => {
        created.onRun = () => {
          setTimeout(() => {
            // The command ends (leaving its file, or not), then the stream drops with the environment stopped.
            const executionId = String(created.labels[EXECUTION_LABEL]);
            if (left !== null) h.exitStatus.write(h.instanceId, executionId, left);
            created.status = "stopped";
            process.breakStream();
          }, 20);
          return process;
        };
      };
      const started = (await h.manager.execCommand(execInput())) as Execution;
      await until(async () => (await active(h)) === 0);
      const final = await h.manager.readProcess(read(started.executionId));
      expect(final).toMatchObject(
        left === null
          ? { status: "unknown", exitCode: null, cleanup: { status: "confirmed" } }
          : { status: "exited", exitCode: 3, stopReason: null, cleanup: { status: "confirmed" } },
      );
      expect(h.dedicated.sandboxes[0]?.deletes).toBe(1);
    }
  });

  it("shares one read and one removal between a lost dedicated execution's retirement and a concurrent probe", async () => {
    const h = dedicatedHarness();
    let releaseReads: () => void = () => undefined;
    h.exitStatus.readGate = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => {
        setTimeout(() => {
          h.exitStatus.write(h.instanceId, String(created.labels[EXECUTION_LABEL]), {
            exitCode: 4,
            exitedAt: Date.now(),
          });
          created.status = "stopped";
          process.breakStream();
        }, 20);
        return process;
      };
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    // The retirement's read is waiting on the disk when a read of the execution probes for the same file.
    await until(() => h.exitStatus.reads.length === 1);
    const probed = h.manager.readProcess(read(started.executionId));
    releaseReads();
    await probed;
    await until(async () => (await active(h)) === 0);
    expect(await h.manager.readProcess(read(started.executionId))).toMatchObject({ status: "exited", exitCode: 4 });
    await until(() => !h.exitStatus.files.has(key(h, started.executionId)));
    expect(h.exitStatus.reads).toEqual([key(h, started.executionId)]);
    expect(h.exitStatus.removals).toEqual([key(h, started.executionId)]);
  });

  it("reads again after the stop when a probe began before it, so a file the command left is found", async () => {
    const h = dedicatedHarness();
    let releaseReads: () => void = () => undefined;
    let releaseStop: () => void = () => undefined;
    h.exitStatus.readGate = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const process = new FakeProcess();
    let sandbox: FakeSandbox | undefined;
    h.dedicated.onCreate = (created) => {
      sandbox = created;
      created.stopGate = new Promise<void>((resolve) => {
        releaseStop = resolve;
      });
      created.onRun = () => {
        setTimeout(() => {
          created.status = "stopped";
          process.breakStream();
        }, 20);
        return process;
      };
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    // The outcome is unknown and the stop is under way: a read of the execution probes before the file is final.
    await until(() => sandbox?.stops === 1);
    const probed = h.manager.readProcess(read(started.executionId));
    await until(() => h.exitStatus.reads.length === 1);
    h.exitStatus.write(h.instanceId, started.executionId, { exitCode: 6, exitedAt: Date.now() });
    releaseStop();
    releaseReads();
    await probed;
    await until(async () => (await active(h)) === 0);
    expect(await h.manager.readProcess(read(started.executionId))).toMatchObject({ status: "exited", exitCode: 6 });
    expect(h.exitStatus.reads.slice(0, 2)).toEqual([key(h, started.executionId), key(h, started.executionId)]);
  });

  it("gives a file read too late for the retirement the durability a timely read would have", async () => {
    const h = dedicatedHarness();
    let releaseReads: () => void = () => undefined;
    h.exitStatus.readGate = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => {
        setTimeout(() => {
          h.exitStatus.write(h.instanceId, String(created.labels[EXECUTION_LABEL]), {
            exitCode: 0,
            exitedAt: Date.now(),
          });
          created.status = "stopped";
          process.breakStream();
        }, 20);
        return process;
      };
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    // The read outlasts the retirement's budget, so the retirement finishes with the outcome unknown.
    await until(async () => (await active(h)) === 0, 5000);
    expect(await h.manager.readProcess(read(started.executionId))).toMatchObject({ status: "unknown" });
    releaseReads();
    await until(() => h.logger.events.some((event) => event.name === "execution.resolved_from_evidence"));
    expect(await h.manager.readProcess(read(started.executionId))).toMatchObject({
      status: "exited",
      exitCode: 0,
      stopReason: null,
      durability: { status: "confirmed" },
      cleanup: { status: "confirmed" },
    });
  }, 15_000);

  it("waits at shutdown for the removal of a file evidence settled", async () => {
    const h = dedicatedHarness();
    let releaseRemovals: () => void = () => undefined;
    h.exitStatus.removeGate = new Promise<void>((resolve) => {
      releaseRemovals = resolve;
    });
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => {
        setTimeout(() => {
          h.exitStatus.write(h.instanceId, String(created.labels[EXECUTION_LABEL]), {
            exitCode: 0,
            exitedAt: Date.now(),
          });
          created.status = "stopped";
          process.breakStream();
        }, 20);
        return process;
      };
    };
    const started = (await h.manager.execCommand(execInput())) as Execution;
    await until(() => h.exitStatus.removals.includes(key(h, started.executionId)));
    let shutDown = false;
    const shutdown = h.manager.shutdown(5000).then(() => {
      shutDown = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shutDown).toBe(false);
    releaseRemovals();
    await shutdown;
    expect(h.exitStatus.files.has(key(h, started.executionId))).toBe(false);
  });

  it("tells the bootstrap where to leave the exit-status file", async () => {
    const h = harness();
    const done = (await h.manager.execCommand(execInput())) as Execution;
    const launch = launchText(h.serverless.starts[0]);
    // The writer reaches the file by name, one directory at a time below the tools directory.
    for (const segment of exitStatusPath("/mnt/archil/.tools", h.instanceId, done.executionId).split("/").slice(-4))
      expect(launch).toContain(segment);
  });

  it("removes the file of a command whose exit frame arrived, in the background", async () => {
    const h = harness();
    const done = (await h.manager.execCommand(execInput())) as Execution;
    await until(() => h.exitStatus.removals.includes(key(h, done.executionId)));
    expect(h.exitStatus.reads).toEqual([]);
    // The fake command leaves no file, and the log says so.
    await until(() => h.logger.events.some((event) => event.name === "execution.exit_status_removed"));
    expect(h.logger.events).toContainEqual({
      name: "execution.exit_status_removed",
      fields: { executionId: done.executionId, existed: false },
    });
  });

  it("settles an unknown execution from its exit-status file on read, and frees its slot through finalization", async () => {
    const h = harness();
    const started = await lost(h);
    expect(await h.manager.readProcess(read(started.executionId))).toMatchObject({ status: "unknown" });
    expect(await active(h)).toBe(1);
    const exitedAt = Date.now() - 1000;
    h.exitStatus.write(h.instanceId, started.executionId, { exitCode: 3, exitedAt });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
    let settled: Record<string, unknown>;
    try {
      settled = await h.manager.readProcess(read(started.executionId, { from: "start" }));
    } finally {
      clock.mockRestore();
    }
    expect(settled).toMatchObject({
      status: "exited",
      exitCode: 3,
      stopReason: null,
      exitedAt: new Date(exitedAt).toISOString(),
      durability: { status: "unverified" },
      completionConfirmed: true,
    });
    expect(outputText(settled)).toBe("partial\n");
    expect(settled).not.toHaveProperty("sinceContactSeconds");
    expect(OUTPUT_SCHEMAS.read_process.safeParse(settled).success).toBe(true);
    expect(await active(h)).toBe(0);
    expect(h.logger.events).toContainEqual({
      name: "execution.resolved_from_evidence",
      fields: expect.objectContaining({ executionId: started.executionId, source: "exitStatusFile", exitCode: 3 }),
    });
    await until(() => !h.exitStatus.files.has(key(h, started.executionId)));
  });

  it("probes at most once per five seconds, and never past the deadline plus its grace", async () => {
    const h = harness();
    const started = await lost(h, { timeoutSeconds: 60 });
    const reads = (): number => h.exitStatus.reads.filter((entry) => entry === key(h, started.executionId)).length;
    const base = Date.now();
    await h.manager.readProcess(read(started.executionId));
    await h.manager.readProcess(read(started.executionId));
    expect(reads()).toBe(1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(base + 6000);
    try {
      await h.manager.readProcess(read(started.executionId));
      expect(reads()).toBe(2);
      // A file left after deadline plus grace is not looked for: the outcome stays unknown for good.
      h.exitStatus.write(h.instanceId, started.executionId, { exitCode: 0, exitedAt: base });
      clock.mockReturnValue(base + 61_000 + 60_000);
      expect(await h.manager.readProcess(read(started.executionId))).toMatchObject({ status: "unknown" });
      expect(reads()).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("treats a disk that cannot be read as no evidence, and logs it", async () => {
    const h = harness();
    const started = await lost(h);
    h.exitStatus.readFailure = "the disk is unreachable";
    expect(await h.manager.readProcess(read(started.executionId))).toMatchObject({ status: "unknown" });
    expect(h.logger.events).toContainEqual({
      name: "execution.evidence_probe_failed",
      fields: expect.objectContaining({ executionId: started.executionId }),
    });
  });

  it("settles from evidence before a stop, which then has nothing to stop", async () => {
    const h = harness();
    const started = await lost(h);
    h.exitStatus.write(h.instanceId, started.executionId, { exitCode: 0, exitedAt: Date.now() });
    expect(
      await h.manager.terminateProcess({
        executionId: started.executionId,
        waitSeconds: 0,
        maxOutputBytes: 1024,
        raw: false,
        verbose: true,
      }),
    ).toMatchObject({ status: "exited", exitCode: 0, stopRequested: null, stopDelivery: null });
  });

  it("settles listed unknown executions, including an operation lookup", async () => {
    const h = harness();
    const first = await lost(h, { operationId: "op-lost" });
    h.exitStatus.write(h.instanceId, first.executionId, { exitCode: 1, exitedAt: Date.now() });
    const lookup = await h.manager.listProcesses(list({ operationId: "op-lost", verbose: false }));
    expect(lookup.operation).toMatchObject({ status: "found", execution: { status: "exited", exitCode: 1 } });

    const second = harness();
    const other = await lost(second);
    second.exitStatus.write(second.instanceId, other.executionId, { exitCode: 2, exitedAt: Date.now() });
    const listing = await second.manager.listProcesses(list({ includeCompleted: true }));
    expect(listing.executions).toEqual([
      expect.objectContaining({ executionId: other.executionId, status: "exited", exitCode: 2 }),
    ]);
  });

  it("keeps the slot of a settled execution whose checkout cleanup is still pending", async () => {
    const h = harness();
    const started = await lost(h, { checkoutPaths: ["project"] });
    h.exitStatus.write(h.instanceId, started.executionId, { exitCode: 0, exitedAt: Date.now() });
    const settled = await h.manager.readProcess(read(started.executionId));
    expect(settled).toMatchObject({ status: "exited", exitCode: 0, cleanup: { status: "unverified" } });
    expect(await active(h)).toBe(1);
  });
});

describe("earlier and other instances", () => {
  const LATER = "srv-fedcba9876543210";
  const stateDirs: string[] = [];
  afterEach(() => {
    for (const directory of stateDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
  });
  function shared(): string {
    const directory = mkdtempSync(join(tmpdir(), "archil-mcp-state-"));
    stateDirs.push(directory);
    return directory;
  }
  /**
   * End an instance as an orderly server close does: shut the manager down, then flush and release its registry.
   *
   * @param h - The instance to end
   */
  async function close(h: Harness): Promise<void> {
    await h.manager.shutdown(2000);
    h.registry.release();
  }
  const stopInput = (executionId: string) => ({
    executionId,
    waitSeconds: 0,
    maxOutputBytes: 1024,
    raw: false,
    verbose: false,
  });

  it("lists and reads an earlier instance's executions after a restart, status only", async () => {
    const stateDir = shared();
    const earlier = harness({ stateDir });
    earlier.serverless.onStart = (spec) =>
      (spec.env[SOURCE_ENV_NAME] ?? "").includes("sleep")
        ? new FakeProcess().killDisconnects()
        : new FakeProcess().emit("stdout", "out\n").finishLater({ status: "completed", exitCode: 3, reason: null });
    const done = (await earlier.manager.execCommand(
      execInput({ command: "make gate", label: "gate", operationId: "op-gate" }),
    )) as Execution;
    const long = (await earlier.manager.execCommand(execInput({ command: "sleep 600", stdin: true }))) as Execution;
    await until(() => earlier.serverless.starts.length === 2);
    await close(earlier);

    const later = harness({ stateDir, instanceId: LATER });
    const active = await later.manager.listProcesses(list({ verbose: false }));
    expect(active).toMatchObject({ executions: [], hiddenCompleted: 2 });
    const listing = await later.manager.listProcesses(list({ includeCompleted: true, verbose: false }));
    const entries = listing.executions as Record<string, unknown>[];
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          executionId: done.executionId,
          label: "gate",
          status: "exited",
          exitCode: 3,
          earlierInstance: true,
          outputRetained: false,
        }),
        // An orderly shutdown stops what still runs, and the next instance says so.
        expect.objectContaining({ executionId: long.executionId, status: "exited", stopReason: "shutdown" }),
      ]),
    );
    for (const entry of entries) {
      expect(entry).not.toHaveProperty("commandSummary");
      expect(entry).not.toHaveProperty("resources");
    }
    expect(OUTPUT_SCHEMAS.list_processes.safeParse(listing).success).toBe(true);
    expect(
      OUTPUT_SCHEMAS.list_processes.safeParse(await later.manager.listProcesses(list({ includeCompleted: true })))
        .success,
    ).toBe(true);
    expect(renderResult(listing)).not.toContain("undefined");

    const verbose = await later.manager.readProcess(read(done.executionId, { from: "start" }));
    expect(verbose).toMatchObject({
      executionId: done.executionId,
      serverInstanceId: earlier.instanceId,
      status: "exited",
      exitCode: 3,
      earlierInstance: true,
      outputRetained: false,
      output: [],
    });
    expect(verbose).not.toHaveProperty("commandSummary");
    expect(verbose).not.toHaveProperty("cwd");
    expect(OUTPUT_SCHEMAS.read_process.safeParse(verbose).success).toBe(true);
    const compact = await later.manager.readProcess(
      read(done.executionId.slice(-8), { verbose: false, waitSeconds: 5 }),
    );
    expect(compact).toMatchObject({ executionId: done.executionId, earlierInstance: true, outputRetained: false });
    expect(OUTPUT_SCHEMAS.read_process.safeParse(compact).success).toBe(true);
    expect(renderResult(compact)).not.toContain("undefined");

    // Labels name this instance's executions only; the earlier one is offered as a candidate.
    const byLabel = await rejection(later.manager.readProcess(read("gate")));
    expect(byLabel.code).toBe("EXECUTION_NOT_FOUND");
    expect(byLabel.context.candidates).toEqual([expect.objectContaining({ executionId: done.executionId })]);
    const lookup = await later.manager.listProcesses(list({ operationId: "op-gate", verbose: false }));
    expect(lookup.operation).toMatchObject({
      status: "found",
      execution: { executionId: done.executionId, exitCode: 3, earlierInstance: true },
    });
    const peerCursor = await rejection(
      later.manager.readProcess(read(done.executionId, { cursor: String(done.nextCursor) })),
    );
    expect(peerCursor.code).toBe("CURSOR_INVALID");
    // Another instance's record has no output here, so no cursor to resume from is offered.
    expect(peerCursor.context.lastCursor).toBeUndefined();
    expect(peerCursor.context.restartCursor).toBeUndefined();
    expect(peerCursor.recovery).not.toContain("lastCursor");
    expect((await rejection(later.manager.writeStdin(write(long.executionId, { data: "x\n" })))).code).toBe(
      "STDIN_CLOSED",
    );
  });

  it("reports what a crashed instance left running as unknown, and a stop on it as not delivered", async () => {
    const stateDir = shared();
    const earlier = harness({ stateDir });
    const process = new FakeProcess();
    earlier.serverless.onStart = () => process;
    const running = (await earlier.manager.execCommand(execInput({ command: "sleep 600", stdin: true }))) as Execution;
    await until(() => earlier.serverless.starts.length === 1);
    await until(() => earlier.registry.records().some((entry) => entry.status === "running"));
    // A crash: the registry file stays as last written, and the process holding it is gone.
    earlier.registry.release();

    const later = harness({ stateDir, instanceId: LATER });
    const found = await later.manager.readProcess(read(running.executionId, { verbose: false }));
    expect(found).toMatchObject({
      status: "unknown",
      exitReason: EARLIER_INSTANCE_EXIT_REASON,
      earlierInstance: true,
      outputRetained: false,
      durability: { status: "unverified" },
    });
    // Nothing is left to wait for, so the result never sends the caller back to wait.
    expect(renderResult(found)).not.toContain("waits for it");
    const stopped = await later.manager.terminateProcess(stopInput(running.executionId));
    expect(stopped).toMatchObject({ status: "unknown", stopRequested: "user", stopDelivery: "notDelivered" });
    expect(process.killed).toBe(0);
    expect(later.registry.records().find((entry) => entry.executionId === running.executionId)).toMatchObject({
      status: "unknown",
      stopReason: null,
    });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("settles an adopted unknown execution from the file its command left in its own instance's directory", async () => {
    const stateDir = shared();
    const earlier = harness({ stateDir });
    earlier.serverless.onStart = () => new FakeProcess();
    const running = (await earlier.manager.execCommand(execInput({ command: "sleep 600", stdin: true }))) as Execution;
    await until(() => earlier.registry.records().some((entry) => entry.status === "running"));
    earlier.registry.release();

    const later = harness({ stateDir, instanceId: LATER });
    later.exitStatus.write(earlier.instanceId, running.executionId, { exitCode: 0, exitedAt: Date.now() });
    expect(await later.manager.readProcess(read(running.executionId))).toMatchObject({
      status: "exited",
      exitCode: 0,
      earlierInstance: true,
    });
    expect(later.exitStatus.reads).toContain(`${earlier.instanceId}/${running.executionId}`);
    await until(() =>
      later.registry.records().some((entry) => entry.executionId === running.executionId && entry.status === "exited"),
    );
  });

  it("shows another live instance's executions read-only and never stops them", async () => {
    const stateDir = shared();
    const peer = harness({ stateDir });
    const process = new FakeProcess();
    peer.serverless.onStart = () => process;
    const running = (await peer.manager.execCommand(
      execInput({ command: "sleep 600", stdin: true, label: "peer" }),
    )) as Execution;
    await until(() => peer.serverless.starts.length === 1);
    peer.registry.flush();
    const self = harness({ stateDir, instanceId: LATER });
    const listing = await self.manager.listProcesses(list({ includeCompleted: true, verbose: false }));
    expect(listing.executions).toEqual([
      expect.objectContaining({ executionId: running.executionId, status: "running", outputRetained: false }),
    ]);
    expect((listing.executions as Record<string, unknown>[])[0]).not.toHaveProperty("earlierInstance");
    // This server cannot wait on another instance's run: no result offers a cursor or a wait it cannot honour.
    const ghostTexts = [
      renderResult(await self.manager.readProcess(read(running.executionId, { verbose: false }))),
      renderResult(await self.manager.readProcess(read(running.executionId, { verbose: true }))),
      renderResult(await self.manager.listProcesses(list({ includeCompleted: true, verbose: true }))),
    ];
    for (const text of ghostTexts) {
      expect(text).not.toContain('until: "exit"');
      expect(text).not.toContain("cursor on");
    }
    expect(ghostTexts[0]).toContain(
      `is the handle for this run; another live server instance has it: read_process executionId=${running.executionId} later shows its latest state`,
    );
    expect(ghostTexts[0]).not.toContain("cursor=");
    for (const text of ghostTexts.slice(1))
      expect(text).toContain(
        "Durability pending: Recorded by the server instance that ran the execution; its detail was not kept — the instance that ran it confirms it; read_process later shows its latest state",
      );
    // Its own instance still runs it: the task is working, and a default listing counts nothing as completed.
    expect(self.manager.persistedTaskView(running.executionId)).toMatchObject({ status: "working" });
    expect(await self.manager.listProcesses(list({ verbose: false }))).not.toHaveProperty("hiddenCompleted");
    const stopped = await self.manager.terminateProcess(stopInput(running.executionId));
    expect(stopped).toMatchObject({ stopDelivery: "notDelivered" });
    expect(renderResult(stopped)).toContain("another live server instance runs it, and only that instance can stop it");
    expect(renderResult(stopped)).not.toContain("no live connection");
    // The refused stop is this call's answer only; later reads show the record as its instance left it.
    const after = await self.manager.readProcess(read(running.executionId, { verbose: false }));
    expect(after).not.toHaveProperty("stopRequested");
    expect(process.killed).toBe(0);
    expect((await peer.manager.readProcess(read(running.executionId))).status).toBe("running");
    expect(self.registry.records().map((entry) => entry.executionId)).not.toContain(running.executionId);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("finds an instance's executions after it exits while this one runs, as on a reconnect", async () => {
    const stateDir = shared();
    const first = harness({ stateDir });
    first.serverless.onStart = () => new FakeProcess().finishLater({ status: "completed", exitCode: 5, reason: null });
    const done = (await first.manager.execCommand(execInput({ label: "job", operationId: "op-job" }))) as Execution;
    await until(async () => (await first.manager.readProcess(read(done.executionId))).completionConfirmed === true);
    first.registry.flush();
    // The new server starts while the old one is still in its shutdown grace.
    const later = harness({ stateDir, instanceId: LATER });
    expect(await later.manager.readProcess(read(done.executionId))).toMatchObject({ status: "exited" });
    await close(first);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2001 });
    try {
      const listing = await later.manager.listProcesses(list({ includeCompleted: true, verbose: false }));
      expect(listing.executions).toEqual([
        expect.objectContaining({ executionId: done.executionId, label: "job", earlierInstance: true }),
      ]);
      expect(await later.manager.readProcess(read(done.executionId))).toMatchObject({
        status: "exited",
        exitCode: 5,
        earlierInstance: true,
      });
      expect(later.manager.persistedTaskView(done.executionId)).toMatchObject({ status: "completed" });
      expect(later.registry.records().map((entry) => entry.executionId)).toContain(done.executionId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers the execution a mistyped full ID or suffix means instead of calling it stale", async () => {
    const flip = (text: string, at: number): string =>
      `${text.slice(0, at)}${text[at] === "0" ? "1" : "0"}${text.slice(at + 1)}`;
    const stateDir = shared();
    const earlier = harness({ stateDir });
    const done = (await earlier.manager.execCommand(execInput())) as Execution;
    await close(earlier);
    const later = harness({ stateDir, instanceId: LATER });
    const own = (await later.manager.execCommand(execInput())) as Execution;
    const ownTag = own.executionId.split("-")[1] ?? "";
    for (const [typo, meant] of [
      // One wrong character in an earlier instance's ID, after a restart.
      [flip(done.executionId, done.executionId.length - 3), done.executionId],
      // One wrong character in this instance's own tag.
      [own.executionId.replace(ownTag, flip(ownTag, 2)), own.executionId],
      // One wrong character in an 8-character suffix.
      [flip(own.executionId.slice(-8), 3), own.executionId],
    ] as const) {
      const missed = await rejection(later.manager.readProcess(read(typo)));
      expect(missed.code, typo).toBe("EXECUTION_NOT_FOUND");
      expect(missed.context.candidates, typo).toEqual([expect.objectContaining({ executionId: meant })]);
      expect(missed.context.suggestedExecutionId, typo).toBe(meant);
      expect(missed.message, typo).toContain(
        meant === done.executionId ? "run by another server instance)?" : `did you mean ${meant} (`,
      );
    }
  });

  it("answers STALE_HANDLE only for an ID with another instance's tag found nowhere", async () => {
    const stateDir = shared();
    const earlier = harness({ stateDir });
    const done = (await earlier.manager.execCommand(execInput())) as Execution;
    await close(earlier);
    const later = harness({ stateDir, instanceId: LATER });
    expect((await later.manager.readProcess(read(done.executionId))).status).toBe("exited");
    const unknownTwin = `${done.executionId.slice(0, -16)}ffffffffffffffff`;
    expect((await rejection(later.manager.readProcess(read(unknownTwin)))).code).toBe("STALE_HANDLE");
  });
});

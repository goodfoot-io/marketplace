import { afterEach, describe, expect, it } from "vitest";
import { ProviderError } from "../src/adapters/types.js";
import type { ListInput, ReadInput, WriteInput } from "../src/contracts.js";
import { DomainError } from "../src/errors.js";
import { EXECUTION_LABEL, OWNER_LABEL, reconcileLedger } from "../src/execution-manager.js";
import {
  createHarness,
  execInput,
  FakeProcess,
  type FakeSandbox,
  type Harness,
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
afterEach(async () => {
  for (const created of harnesses.splice(0)) {
    await created.manager.shutdown(2000);
    created.dispose();
  }
});

function read(executionId: string, overrides: Partial<ReadInput> = {}): ReadInput {
  return { executionId, waitSeconds: 0, maxOutputBytes: 32_768, ...overrides };
}
function write(executionId: string, overrides: Partial<WriteInput> = {}): WriteInput {
  return { executionId, data: "", closeStdin: false, ...overrides };
}
function list(overrides: Partial<ListInput> = {}): ListInput {
  return { includeCompleted: false, limit: 100, ...overrides };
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
    result = await h.manager.readProcess(read(executionId));
    return result.completionConfirmed === true && (result.durability as { status: string }).status !== "pending";
  });
  return result;
}

describe("routing", () => {
  it.each([
    ["a plain command within 300 seconds", execInput({ timeoutSeconds: 300 }), "serverless"],
    ["a 301-second budget", execInput({ timeoutSeconds: 301 }), "dedicated"],
    ["stdin", execInput({ stdin: true }), "dedicated"],
    ["a terminal", execInput({ terminal: true }), "dedicated"],
    ["explicit cancellation", execInput({ cancellable: true }), "dedicated"],
    ["a nondefault size", execInput({ vcpuCount: 4, memSizeMib: 8192 }), "serverless"],
  ])("routes %s to %s execution", async (_name, input, route) => {
    const h = harness();
    const result = (await h.manager.execCommand(input)) as Execution;
    await until(() => h.serverless.starts.length + h.dedicated.creates.length > 0);
    expect(h.serverless.starts.length > 0 ? "serverless" : "dedicated").toBe(route);
    expect(result.canCancel).toBe(route === "dedicated");
  });

  it("passes resources, image, environment and the remaining budget to serverless", async () => {
    const h = harness();
    await h.manager.execCommand(execInput({ timeoutSeconds: 120, env: { FOO: "caller-value-7f3a" } }));
    const spec = h.serverless.starts[0];
    expect(spec).toMatchObject({ vcpuCount: 2, memSizeMib: 4096, terminal: false });
    expect(spec?.image).toEqual({ kind: "baseImage", ref: "example:latest", source: "cli" });
    // Caller overrides travel only as inert namespaced data; the script never embeds their values.
    expect(spec?.env).toEqual({ ARCHIL_MCP_INTERNAL_ENV_FOO: "caller-value-7f3a" });
    expect(spec?.script).not.toContain("caller-value-7f3a");
    expect(spec?.timeoutSeconds).toBeGreaterThanOrEqual(119);
    expect(spec?.timeoutSeconds).toBeLessThanOrEqual(120);
    expect(spec?.script).toContain("echo hi");
  });

  it("creates a labelled sandbox with a TTL covering the budget plus cleanup", async () => {
    const h = harness();
    const result = (await h.manager.execCommand(
      execInput({ cancellable: true, timeoutSeconds: 600, vcpuCount: 3 }),
    )) as Execution;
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
    expect(result.canCancel).toBe(false);
  });

  it("rejects a wrapped command above the provider's command limit before provisioning", async () => {
    const h = harness({ config: { toolsDir: `/mnt/archil/${"t".repeat(2000)}` } });
    const error = await rejection(h.manager.execCommand(execInput({ command: "x".repeat(65_536), cancellable: true })));
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain("102400-byte command limit");
    expect(h.dedicated.creates).toHaveLength(0);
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
  it("confirms durability from the barrier marker and reports a nonzero exit as a result", async () => {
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
    expect(h.markers.reads).toEqual([`.tools/.archil-mcp/barriers/${result.executionId}`]);
    expect(h.markers.deletes).toEqual(h.markers.reads);
    const listing = await h.manager.listProcesses(list());
    expect((listing.capabilities as { tools: unknown }).tools).toEqual({
      bash: "available",
      npm: "available",
      uv: "unavailable",
      cargo: "available",
    });
  });

  it("reports durability unverified without a marker", async () => {
    const h = harness();
    h.markers.text = null;
    const result = await h.manager.execCommand(execInput());
    expect(result.durability).toMatchObject({ status: "unverified" });
    expect(result.completionConfirmed).toBe(true);
  });

  it("starts custom-image capabilities as unverified", async () => {
    const h = harness();
    const listing = await h.manager.listProcesses(list());
    expect((listing.capabilities as { tools: unknown }).tools).toEqual({
      bash: "unverified",
      npm: "unverified",
      uv: "unverified",
      cargo: "unverified",
    });
  });

  it.each([
    [new ProviderError("rejected", "bad image", 400), "PROVIDER_REJECTED"],
    [new ProviderError("unavailable", "no capacity", 503), "RESOURCE_UNAVAILABLE"],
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

  it("refuses to cancel an active serverless execution and sends nothing", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const result = (await h.manager.execCommand(execInput({ command: "sleep 30" }))) as Execution;
    const error = await rejection(h.manager.terminateProcess({ executionId: result.executionId, waitSeconds: 0 }));
    expect(error.code).toBe("CANCELLATION_UNSUPPORTED");
    expect(error.context.observation).toMatchObject({ status: "running", canCancel: false });
    expect(process.killed).toBe(0);
    expect(process.disconnected).toBe(0);
    process.finish({ status: "completed", exitCode: 0, reason: null });
    await settledRead(h, result.executionId);
    const noop = await h.manager.terminateProcess({ executionId: result.executionId, waitSeconds: 0 });
    expect(noop).toMatchObject({ status: "exited", exitCode: 0, output: [], outputBytes: 0 });
  });
});

describe("dedicated execution", () => {
  it("runs the full owned lifecycle and confirms cleanup and durability", async () => {
    const h = harness();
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
  });

  it("terminates a running command, reporting no invented exit code", async () => {
    const h = harness();
    const process = new FakeProcess();
    process.onKill = () => undefined; // no exit frame ever arrives
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput({ cancellable: true, timeoutSeconds: 900 }))) as Execution;
    await until(async () => (await h.manager.readProcess(read(started.executionId))).status === "running");
    const result = await h.manager.terminateProcess({ executionId: started.executionId, waitSeconds: 2 });
    let final = result;
    await until(async () => {
      final = await h.manager.readProcess(read(started.executionId));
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
    const h = harness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput({ cancellable: true }))) as Execution;
    await until(async () => (await h.manager.readProcess(read(started.executionId))).status === "running");
    const result = await h.manager.terminateProcess({ executionId: started.executionId, waitSeconds: 2 });
    expect(result).toMatchObject({
      status: "exited",
      stopReason: "user",
      cleanup: { status: "confirmed" },
      output: [],
    });
  });

  it("never launches a command whose stop was requested while provisioning", async () => {
    const h = harness();
    let sandbox: FakeSandbox | undefined;
    h.dedicated.onCreate = (created) => {
      created.pendingRefreshes = -1;
      sandbox = created;
    };
    const started = (await h.manager.execCommand(execInput({ cancellable: true }))) as Execution;
    await until(() => sandbox !== undefined);
    const result = await h.manager.terminateProcess({ executionId: started.executionId, waitSeconds: 2 });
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
    const h = harness();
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
    const h = harness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.pendingRefreshes = 0;
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput({ cancellable: true, timeoutSeconds: 1 }))) as Execution;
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
    const h = harness({ config: { maxConcurrentExecutions: 1 } });
    h.dedicated.onCreate = (created) => {
      created.deleteIneffective = true;
    };
    const started = (await h.manager.execCommand(execInput({ cancellable: true }))) as Execution;
    let result: Record<string, unknown> = {};
    await until(async () => {
      result = await h.manager.readProcess(read(started.executionId));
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
    const h = harness();
    h.dedicated.onCreate = alter;
    const started = (await h.manager.execCommand(execInput({ cancellable: true }))) as Execution;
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
    const h = harness({ config: { maxConcurrentExecutions: 1 } });
    h.dedicated.onCreate = (sandbox) => {
      sandbox.labels = {};
    };
    const started = (await h.manager.execCommand(execInput({ cancellable: true }))) as Execution;
    let result: Record<string, unknown> = {};
    await until(async () => {
      result = await h.manager.readProcess(read(started.executionId));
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
    const h = harness();
    let sandbox: FakeSandbox | undefined;
    h.dedicated.onCreate = (created) => {
      created.deletingRefreshes = 3;
      sandbox = created;
    };
    const started = (await h.manager.execCommand(execInput({ cancellable: true }))) as Execution;
    const result = await settledRead(h, started.executionId);
    expect(result.cleanup).toEqual({
      status: "confirmed",
      detail: "The execution environment is stopped and deleted.",
    });
    expect(sandbox?.status).toBe("absent");
  });

  it("maps a rejected creation to failedToStart without cleanup", async () => {
    const h = harness();
    h.dedicated.createFailure = new ProviderError("rejected", "invalid image", 400);
    const started = (await h.manager.execCommand(execInput({ cancellable: true }))) as Execution;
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
    const h = harness();
    const process = new FakeProcess();
    let sandbox: FakeSandbox | undefined;
    h.dedicated.onCreate = (created) => {
      created.pendingRefreshes = 20;
      created.onRun = () => process;
      sandbox = created;
    };
    const started = (await h.manager.execCommand(execInput({ stdin: true }))) as Execution;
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
    const h = harness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process.emit("stdout", "prompt> ");
    };
    const started = (await h.manager.execCommand(execInput({ terminal: true }))) as Execution;
    expect(started.stdinOpen).toBe(true);
    const error = await rejection(h.manager.writeStdin(write(started.executionId, { data: "x", closeStdin: true })));
    expect(error.code).toBe("TERMINAL_EOF_UNSUPPORTED");
    await until(async () => outputText(await h.manager.readProcess(read(started.executionId))) === "prompt> ");
    expect(process.inputs).toEqual([]);
    const result = await h.manager.readProcess(read(started.executionId));
    expect((result.output as { stream: string }[])[0]?.stream).toBe("terminal");
    expect(h.dedicated.sandboxes[0]?.runs[0]?.terminal).toBe(true);
  });

  it("reports an unconfirmed delivery as indeterminate and does not resend it", async () => {
    const h = harness();
    const process = new FakeProcess();
    process.inputFailure = new ProviderError("transport", "socket closed");
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    const started = (await h.manager.execCommand(execInput({ stdin: true }))) as Execution;
    await until(async () => (await h.manager.readProcess(read(started.executionId))).status === "running");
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
    const h = harness();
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

  it("marks Bash unavailable when the image lacks the launcher prerequisites", async () => {
    const h = harness();
    h.serverless.onStart = (spec) =>
      new FakeProcess()
        .emit("stderr", `${sentinelOf(spec.script)} the selected image must provide bash, cat and env\n`)
        .finishLater({ status: "completed", exitCode: 127, reason: null });
    const result = await h.manager.execCommand(execInput());
    expect(result).toMatchObject({ status: "failedToStart", startError: { code: "BOOTSTRAP_FAILED" }, output: [] });
    const listing = await h.manager.listProcesses(list());
    expect((listing.capabilities as { tools: { bash: string } }).tools.bash).toBe("unavailable");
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

  it("waits for new output, returns at once for a newer state version, and stops waiting on abort", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ command: "slow" }))) as Execution;
    const cursor = String(started.nextCursor);

    const stale = Date.now();
    const known = await h.manager.readProcess(
      read(started.executionId, { cursor, waitSeconds: 2, knownStateVersion: 0 }),
    );
    expect(Date.now() - stale).toBeLessThan(500);
    expect(known.status).toBe("running");

    setTimeout(() => process.emit("stdout", "late\n"), 100);
    const waited = await h.manager.readProcess(
      read(started.executionId, { cursor, waitSeconds: 2, knownStateVersion: Number(started.stateVersion) }),
    );
    expect(outputText(waited)).toBe("late\n");

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const aborted = Date.now();
    const result = await h.manager.readProcess(
      read(started.executionId, {
        cursor: String(waited.nextCursor),
        waitSeconds: 2,
        knownStateVersion: Number(waited.stateVersion),
      }),
      controller.signal,
    );
    expect(Date.now() - aborted).toBeLessThan(1500);
    expect(result.status).toBe("running");
    expect(process.killed).toBe(0);
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("rejects forged and foreign cursors and distinguishes stale handles", async () => {
    const h = harness();
    const a = (await h.manager.execCommand(execInput({ command: "a" }))) as Execution;
    const b = (await h.manager.execCommand(execInput({ command: "b" }))) as Execution;
    expect((await rejection(h.manager.readProcess(read(a.executionId, { cursor: String(b.nextCursor) })))).code).toBe(
      "CURSOR_INVALID",
    );
    expect((await rejection(h.manager.readProcess(read(a.executionId, { cursor: "forged.token" })))).code).toBe(
      "CURSOR_INVALID",
    );
    const other = createHarness();
    harnesses.push(other);
    const foreign = (await other.manager.execCommand(execInput())) as Execution;
    expect(
      (await rejection(h.manager.readProcess(read(a.executionId, { cursor: String(foreign.nextCursor) })))).code,
    ).toBe("CURSOR_INVALID");
    expect((await rejection(h.manager.readProcess(read("exe-ffffffffffff-0011223344556677")))).code).toBe(
      "STALE_HANDLE",
    );
    expect((await rejection(h.manager.readProcess(read("exe-0123456789ab-0011223344556677")))).code).toBe(
      "EXECUTION_NOT_FOUND",
    );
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
      spec.script.includes("sleep")
        ? running
        : new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    const done = (await h.manager.execCommand(execInput({ command: "true" }))) as Execution;
    const active = (await h.manager.execCommand(execInput({ command: "sleep 9" }))) as Execution;
    const listing = await h.manager.listProcesses(list());
    expect((listing.executions as Execution[]).map((execution) => execution.executionId)).toEqual([active.executionId]);
    expect(listing).toMatchObject({
      resultKind: "listing",
      serverInstanceId: h.instanceId,
      workspaceRoot: "/mnt/archil",
    });
    expect((listing.executions as Record<string, unknown>[])[0]).not.toHaveProperty("output");

    const page = await h.manager.listProcesses(list({ includeCompleted: true, limit: 1 }));
    expect((page.executions as Execution[]).map((execution) => execution.executionId)).toEqual([done.executionId]);
    const token = String(page.continuationToken);
    const second = await h.manager.listProcesses(list({ includeCompleted: true, limit: 1, continuationToken: token }));
    expect((second.executions as Execution[]).map((execution) => execution.executionId)).toEqual([active.executionId]);
    expect(second.continuationToken).toBeNull();
    const mismatch = await rejection(
      h.manager.listProcesses(list({ includeCompleted: false, limit: 1, continuationToken: token })),
    );
    expect(mismatch.code).toBe("CURSOR_INVALID");
    running.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("looks up operations as found, notFound, or expired after eviction", async () => {
    const h = harness();
    await h.manager.execCommand(execInput({ operationId: "op-0" }));
    const found = await h.manager.listProcesses(list({ operationId: "op-0" }));
    expect(found.operation).toMatchObject({ operationId: "op-0", status: "found" });
    for (let index = 1; index <= 64; index++) await h.manager.execCommand(execInput({ operationId: `op-${index}` }));
    const expired = await h.manager.listProcesses(list({ operationId: "op-0" }));
    expect(expired.operation).toEqual({ operationId: "op-0", status: "expired", execution: null });
    const retained = await h.manager.listProcesses(list({ operationId: "op-1" }));
    expect(retained.operation).toMatchObject({ status: "found" });
    const missing = await h.manager.listProcesses(list({ operationId: "never" }));
    expect(missing.operation).toEqual({ operationId: "never", status: "notFound", execution: null });
    const reused = (await h.manager.execCommand(execInput({ operationId: "op-0", command: "different" }))) as Execution;
    expect(reused.replayed).toBe(false);
  });
});

describe("shutdown", () => {
  it("stops admission, retires dedicated work and reports unresolved cleanup", async () => {
    const h = harness();
    const process = new FakeProcess();
    h.dedicated.onCreate = (created) => {
      created.onRun = () => process;
    };
    await h.manager.execCommand(execInput({ cancellable: true }));
    await until(() => h.dedicated.sandboxes[0]?.runs.length === 1);
    const result = await h.manager.shutdown(5000);
    expect(result).toEqual({ unresolved: 0 });
    expect(process.killed).toBe(1);
    expect(h.dedicated.sandboxes[0]?.status).toBe("absent");
    const refused = await rejection(h.manager.execCommand(execInput()));
    expect(refused.code).toBe("RESOURCE_UNAVAILABLE");
  });

  it("counts environments whose deletion could not be confirmed", async () => {
    const h = harness();
    h.dedicated.onCreate = (created) => {
      created.deleteIneffective = true;
      created.onRun = () => new FakeProcess();
    };
    await h.manager.execCommand(execInput({ cancellable: true }));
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
    const h = harness({ pollIntervalMs: 1000 });
    h.dedicated.onCreate = (created) => {
      // Two pending refreshes: the first waits are 100 ms and 200 ms, not 1 s each.
      created.pendingRefreshes = 2;
      created.onRun = () => new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    };
    const started = (await h.manager.execCommand(execInput({ cancellable: true }))) as Execution;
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
    const phases = h.logger.events.filter((event) => event.fields.executionId === result.executionId);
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

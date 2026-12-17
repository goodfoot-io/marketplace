/**
 * Drives execution checkout ownership, failure mapping, cleanup fallback and
 * startup reconciliation against scripted provider fakes.
 *
 * @summary Behavioural tests of exec_command checkoutPaths through the execution manager
 */
import { afterEach, describe, expect, it } from "vitest";
import { ProviderError } from "../src/adapters/types.js";
import type { ReadInput } from "../src/contracts.js";
import { DomainError } from "../src/errors.js";
import { reconcileLedger } from "../src/execution-manager.js";
import {
  createHarness,
  execInput,
  FakeProcess,
  type Harness,
  launchText,
  outputText,
  SilentLogger,
  until,
} from "./support/fakes.js";

const harnesses: Harness[] = [];
function harness(options: Parameters<typeof createHarness>[0] = {}): Harness {
  const created = createHarness(options);
  harnesses.push(created);
  return created;
}
function dedicatedHarness(options: Parameters<typeof createHarness>[0] = {}): Harness {
  return harness({ ...options, limits: { ...options.limits, serverlessMaxSeconds: 0 } });
}
afterEach(async () => {
  for (const created of harnesses.splice(0)) {
    await created.manager.shutdown(2000);
    created.dispose();
  }
});

function read(executionId: string, overrides: Partial<ReadInput> = {}): ReadInput {
  return { executionId, waitSeconds: 2, maxOutputBytes: 32_768, raw: false, verbose: true, ...overrides };
}

function sentinels(script: string): { sentinel: string; cleanupSentinel: string } {
  const sentinel = /__ARCHIL_MCP_BOOTSTRAP_[0-9a-f]+__/u.exec(script)?.[0];
  const cleanupSentinel = /__ARCHIL_MCP_CLEANUP_[0-9a-f]+__/u.exec(script)?.[0];
  if (sentinel === undefined || cleanupSentinel === undefined) throw new Error("bootstrap sentinels missing");
  return { sentinel, cleanupSentinel };
}

async function rejection(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected DomainError");
}

describe("checkoutPaths validation and identity", () => {
  it.each([
    ["mount root", ["/mnt/archil"]],
    ["reserved .archil", [".archil/data"]],
    ["outside workspace", ["/etc/passwd"]],
    ["escape", ["../outside"]],
    ["duplicate", ["project", "/mnt/archil/project"]],
    ["nested", ["project", "project/src"]],
  ])("rejects %s before starting an execution", async (_name, checkoutPaths) => {
    const h = harness();
    const error = await rejection(h.manager.execCommand(execInput({ checkoutPaths })));
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(h.serverless.starts).toHaveLength(0);
    expect(h.dedicated.creates).toHaveLength(0);
  });

  it("compares canonical checkoutPaths under operationId and treats [] as omitted", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      const process = new FakeProcess();
      process.emit("stdout", "ok\n").finish({ status: "completed", exitCode: 0, reason: null });
      return process;
    };
    const first = await h.manager.execCommand(execInput({ operationId: "op-1", checkoutPaths: ["src/../project"] }));
    expect(first.status).toBe("exited");
    const replay = await h.manager.execCommand(
      execInput({ operationId: "op-1", checkoutPaths: ["/mnt/archil/project"] }),
    );
    expect(replay).toMatchObject({ replayed: true, executionId: first.executionId });
    expect(h.serverless.starts).toHaveLength(1);
    const conflict = await rejection(
      h.manager.execCommand(execInput({ operationId: "op-1", checkoutPaths: ["other"] })),
    );
    expect(conflict.code).toBe("OPERATION_CONFLICT");

    const empty = await harness().manager.execCommand(execInput({ operationId: "op-empty", checkoutPaths: [] }));
    expect(empty.status).toBe("exited");
  });

  it("accounts for checkout bootstrap bytes against the provider command limit", async () => {
    const h = dedicatedHarness();
    // Each quote quadruples when the path is shell-quoted into the launch script.
    const checkoutPaths = Array.from({ length: 16 }, (_, index) => `${String(index)}${"'".repeat(4094)}`);
    const error = await rejection(h.manager.execCommand(execInput({ timeoutSeconds: 600, checkoutPaths })));
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain("102400-byte limit");
    expect(h.dedicated.creates).toHaveLength(0);
  });
});

describe("serverless checkout ownership", () => {
  it("passes relative checkoutPaths to the serverless launch and records ownership", async () => {
    const h = harness();
    const process = new FakeProcess();
    process.emit("stdout", "ok\n").finish({ status: "completed", exitCode: 0, reason: null });
    h.serverless.onStart = () => process;
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["src/app", "/mnt/archil/docs"] }));
    expect(result).toMatchObject({ status: "exited", exitCode: 0 });
    expect(h.serverless.starts[0]?.checkoutPaths).toEqual(["docs", "src/app"]);
    expect(launchText(h.serverless.starts[0])).not.toContain("__amcp_checkout_paths");
    expect(h.ledger.events).toEqual([expect.stringContaining("intent:"), expect.stringContaining("remove:")]);
    expect(h.delegations.revokes).toEqual([]);
    expect(h.delegations.listCalls).toBe(0);
  });

  it("maps serverless contention to DELEGATION_CONFLICT and ignores another client's active holder", async () => {
    const h = harness();
    h.delegations.delegations = [
      { clientId: "holder", inodeId: 7, path: "project", isPending: false, isOrphaned: false },
    ];
    h.serverless.onStart = () => {
      throw new ProviderError(
        "conflict",
        "invalid_request: Exec failed: Delegation checkout timed out. Server details: timed out after 5000 ms",
      );
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }));
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "DELEGATION_CONFLICT" },
    });
    expect(h.delegations.revokes).toEqual([]);
    expect(h.ledger.entries.size).toBe(0);
    expect((result.cleanup as { status: string }).status).toBe("confirmed");
  });

  it("maps an invalid serverless mount and revokes the orphaned root delegation", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      h.delegations.delegations.push({
        clientId: "failed-client",
        inodeId: 12,
        path: "/",
        isPending: false,
        isOrphaned: true,
      });
      throw new ProviderError("invalid", "container_failed: Exec failed: initialization failed");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["missing"] }));
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "INVALID_ARGUMENT" },
    });
    expect((result.startError as { message: string }).message).toContain("initialization failed");
    expect(h.delegations.revokes).toEqual([{ clientId: "failed-client", inodeId: 12 }]);
    expect((result.cleanup as { status: string }).status).toBe("confirmed");
    expect(h.ledger.entries.size).toBe(0);
  });

  it("revokes orphaned checkout delegations after an abnormal serverless exit", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      h.delegations.delegations.push(
        { clientId: "c-timeout", inodeId: 1, path: "project", isPending: false, isOrphaned: true },
        { clientId: "c-timeout", inodeId: 2, path: "/", isPending: false, isOrphaned: true },
      );
      const process = new FakeProcess();
      process.finish({ status: "timed_out", exitCode: null, reason: "deadline" });
      return process;
    };
    const result = await h.manager.execCommand(execInput({ timeoutSeconds: 1, checkoutPaths: ["project"] }));
    expect(result).toMatchObject({ status: "exited", stopReason: "timeout" });
    expect(h.delegations.revokes).toEqual([
      { clientId: "c-timeout", inodeId: 1 },
      { clientId: "c-timeout", inodeId: 2 },
    ]);
    expect((result.cleanup as { status: string }).status).toBe("confirmed");
    expect(h.ledger.entries.size).toBe(0);
  });

  it("exposes a cleanup issue when serverless fallback fails and keeps the ledger entry", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    h.delegations.listFailure = new Error("disk unavailable");
    h.serverless.onStart = () => {
      throw new ProviderError("invalid", "initialization failed");
    };
    const result = (await h.manager.execCommand(execInput({ checkoutPaths: ["missing"] }))) as Record<string, unknown>;
    const executionId = result.executionId as string;
    const page = await h.manager.readProcess(read(executionId, { from: "start" }));
    expect(page.startError).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(page.cleanup).toMatchObject({ status: "unverified" });
    expect((page.cleanup as { detail: string }).detail).toContain("disk unavailable");
    expect(h.ledger.entries.size).toBe(1);
    expect(h.ledger.events.some((event) => event.startsWith("failure:"))).toBe(true);
  });

  it("keeps an unknown-outcome cleanup pending until the provider deadline", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "stream reset before confirmation");
    };
    const result = (await h.manager.execCommand(
      execInput({ timeoutSeconds: 1, checkoutPaths: ["project"] }),
    )) as Record<string, unknown>;
    const executionId = result.executionId as string;
    const page = await h.manager.readProcess(read(executionId, { from: "start" }));
    expect(page.status).toBe("unknown");
    expect((page.cleanup as { status: string }).status).toBe("unverified");
    expect((page.cleanup as { detail: string }).detail).toContain("cleanup is pending");
    expect(h.ledger.entries.size).toBe(1);
    expect(h.delegations.listCalls).toBe(0);
  });

  it("marks checkout cleanup pending when the watchdog gives up on a running command", async () => {
    const h = harness({
      serverlessOverdueMs: 150,
      killSettleMs: 50,
      limits: { initialObservationSeconds: 0 },
    });
    const silent = new FakeProcess();
    silent.onKill = () => undefined;
    h.serverless.onStart = () => silent;
    const started = (await h.manager.execCommand(
      execInput({ command: "sleep 1", timeoutSeconds: 1, checkoutPaths: ["project"] }),
    )) as Record<string, unknown>;
    const executionId = started.executionId as string;
    let page: Record<string, unknown> = {};
    await until(async () => {
      page = await h.manager.readProcess(read(executionId, { from: "start" }));
      return page.status === "unknown";
    }, 5000);
    expect(page.cleanup).toMatchObject({ status: "unverified" });
    expect((page.cleanup as { detail: string }).detail).toContain("checkout cleanup is pending");
    expect(h.ledger.entries.size).toBe(1);
    expect(h.delegations.listCalls).toBe(0);
  });
});

describe("checkout waiting and conflicts", () => {
  it("passes the requested checkout wait to the provider and defaults to five seconds", async () => {
    const h = harness();
    await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }));
    await h.manager.execCommand(execInput({ checkoutPaths: ["other"], checkoutWaitSeconds: 120 }));
    expect(h.serverless.starts.map((spec) => spec.checkoutQueueMs)).toEqual([5000, 120_000]);
  });

  it("refuses a checkout wait that leaves no time for the command", async () => {
    const h = harness();
    const error = await rejection(
      h.manager.execCommand(execInput({ timeoutSeconds: 60, checkoutPaths: ["project"], checkoutWaitSeconds: 60 })),
    );
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(h.serverless.starts).toHaveLength(0);
  });

  it("names the checked-out paths that block a conflicting request", async () => {
    const h = harness();
    h.delegations.delegations.push(
      { clientId: "other", inodeId: 7, path: "repo/.worktrees/feature", isPending: false, isOrphaned: false },
      { clientId: "gone", inodeId: 8, path: "/mnt/archil/repo/node_modules", isPending: false, isOrphaned: true },
      { clientId: "other", inodeId: 9, path: "elsewhere", isPending: false, isOrphaned: false },
    );
    h.serverless.onStart = () => {
      throw new ProviderError("conflict", "delegation held by another client");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["repo"] }));
    expect(result).toMatchObject({ status: "failedToStart", startError: { code: "DELEGATION_CONFLICT" } });
    const message = (result.startError as { message: string }).message;
    expect(message).toMatch(/^delegation held by another client\. Checked-out paths overlapping the request: /u);
    expect(message).toContain("/mnt/archil/repo/.worktrees/feature");
    expect(message).toContain("/mnt/archil/repo/node_modules (orphaned)");
    expect(message).not.toContain("elsewhere");
    expect(message).toContain("checkoutWaitSeconds");
  });

  it("names the execution of this server that holds a blocking checkout", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    const holding = new FakeProcess();
    h.serverless.onStart = () => holding;
    const holder = (await h.manager.execCommand(
      execInput({ command: "sleep 60", label: "long tests", checkoutPaths: ["repo/held"] }),
    )) as { executionId: string };
    h.delegations.delegations.push({
      clientId: "mine",
      inodeId: 3,
      path: "repo/held",
      isPending: false,
      isOrphaned: false,
    });
    h.serverless.onStart = () => {
      throw new ProviderError("conflict", "delegation held by another client");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["repo"], waitSeconds: 5 }));
    const message = (result.startError as { message: string }).message;
    expect(message).toMatch(
      new RegExp(`/mnt/archil/repo/held \\(held by ${holder.executionId} "long tests", running for \\d+ s\\)`, "u"),
    );
    holding.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("keeps the provider message when the delegation listing fails", async () => {
    const h = harness();
    h.delegations.listFailure = new Error("listing unavailable");
    h.serverless.onStart = () => {
      throw new ProviderError("conflict", "delegation held by another client");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["repo"] }));
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "DELEGATION_CONFLICT", message: "delegation held by another client" },
    });
  });
});

describe("dedicated checkout ownership", () => {
  it("embeds canonical paths in the root bootstrap and uses no host delegation API on a clean run", async () => {
    const h = dedicatedHarness({ config: { commandUser: { uid: 1000, gid: 1001 } } });
    let script = "";
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => {
        script = launchText(sandbox.runs[0]);
        const process = new FakeProcess();
        process.finish({ status: "completed", exitCode: 7, reason: null });
        return process;
      };
    };
    const result = await h.manager.execCommand(execInput({ timeoutSeconds: 600, checkoutPaths: ["src/app", "docs"] }));
    expect(result).toMatchObject({ status: "exited", exitCode: 7 });
    expect(script).toContain("__amcp_checkout_paths=('/mnt/archil/docs' '/mnt/archil/src/app')");
    expect(script.indexOf("__amcp_checkout_paths")).toBeLessThan(script.indexOf('"$__amcp_setpriv" --reuid'));
    expect(h.dedicated.sandboxes[0]?.runs[0]?.checkoutPaths).toBeUndefined();
    expect(h.delegations.listCalls).toBe(0);
    expect(h.delegations.revokes).toEqual([]);
    expect(h.ledger.entries.size).toBe(0);
    expect(result.cleanup).toMatchObject({ status: "confirmed" });
  });

  it("keeps the command result, strips the marker and releases orphaned delegations after check-in failure", async () => {
    const h = dedicatedHarness();
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => {
        const process = new FakeProcess();
        const { cleanupSentinel } = sentinels(launchText(sandbox.runs[0]));
        process
          .emit("stdout", "command out\n")
          .emit("stderr", `${cleanupSentinel} checkin /mnt/archil/project failed: checkin exploded\n`)
          .finish({ status: "completed", exitCode: 3, reason: null });
        return process;
      };
    };
    h.delegations.delegations = [
      { clientId: "c-ded", inodeId: 5, path: "/mnt/archil/project", isPending: false, isOrphaned: true },
    ];
    const result = await h.manager.execCommand(execInput({ timeoutSeconds: 600, checkoutPaths: ["project"] }));
    expect(result).toMatchObject({ status: "exited", exitCode: 3 });
    const output = (result.output as { data: string }[]).map((event) => event.data).join("");
    expect(output).toBe("command out\n");
    expect(output).not.toContain("__ARCHIL_MCP_CLEANUP");
    expect(result.cleanup).toMatchObject({ status: "confirmed" });
    expect(h.delegations.revokes).toEqual([{ clientId: "c-ded", inodeId: 5 }]);
    expect(h.ledger.entries.size).toBe(0);
    expect(h.logger.events.some((event) => event.name === "execution.checkin_failed")).toBe(true);
    expect(h.logger.events.some((event) => event.name === "delegation.cleanup_succeeded")).toBe(true);
  });

  it("keeps a plain read's start within the output when the check-in marker is stripped from its end", async () => {
    const h = dedicatedHarness({ limits: { initialObservationSeconds: 0 } });
    const process = new FakeProcess();
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => {
        const { cleanupSentinel } = sentinels(sandbox.runs[0]?.script ?? "");
        return process
          .emit("stdout", "command out\n")
          .emit("stderr", `${cleanupSentinel} checkin /mnt/archil/project failed: checkin exploded\n`);
      };
    };
    const started = (await h.manager.execCommand(
      execInput({ timeoutSeconds: 600, checkoutPaths: ["project"] }),
    )) as Record<string, unknown>;
    const executionId = started.executionId as string;
    await until(async () => {
      const page = await h.manager.readProcess(read(executionId, { from: "start", waitSeconds: 0 }));
      return (page.totalOutputBytes as number) > 12;
    });
    setTimeout(() => process.finish({ status: "completed", exitCode: 0, reason: null }), 200);
    const page = await h.manager.readProcess(read(executionId, { waitSeconds: 5, verbose: false }));
    expect(page).toMatchObject({ status: "exited", skippedBytes: 12, output: [] });
    const next = await h.manager.readProcess(
      read(executionId, { cursor: page.nextCursor as string, waitSeconds: 0, verbose: false }),
    );
    expect(next).toMatchObject({ status: "exited", output: [] });
  });

  it("does not count output after the call as skipped when the check-in marker is removed before it", async () => {
    const h = dedicatedHarness({ limits: { initialObservationSeconds: 0 } });
    const process = new FakeProcess();
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => {
        const { cleanupSentinel } = sentinels(sandbox.runs[0]?.script ?? "");
        return process
          .emit("stdout", "command out\n")
          .emit("stderr", `${cleanupSentinel} checkin /mnt/archil/project failed: checkin exploded\n`);
      };
    };
    const started = (await h.manager.execCommand(
      execInput({ timeoutSeconds: 600, checkoutPaths: ["project"] }),
    )) as Record<string, unknown>;
    const executionId = started.executionId as string;
    await until(async () => {
      const page = await h.manager.readProcess(read(executionId, { from: "start", waitSeconds: 0 }));
      return (page.totalOutputBytes as number) > 12;
    });
    // Buffered stdout arrives after the marker, so the marker is then removed from the middle of the output.
    setTimeout(() => process.emit("stdout", "late\n").finish({ status: "completed", exitCode: 0, reason: null }), 100);
    const page = await h.manager.readProcess(read(executionId, { waitSeconds: 5, verbose: false }));
    expect(page).toMatchObject({ status: "exited", skippedBytes: 12 });
    expect(outputText(page)).toBe("late\n");
  });

  it("exposes cleanup as unverified when guest check-in and host fallback both fail", async () => {
    const h = dedicatedHarness({ limits: { initialObservationSeconds: 0 } });
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => {
        const process = new FakeProcess();
        const { cleanupSentinel } = sentinels(launchText(sandbox.runs[0]));
        process
          .emit("stdout", "out\n")
          .emit("stderr", `${cleanupSentinel} checkin /mnt/archil/project failed: checkin exploded\n`)
          .finish({ status: "completed", exitCode: 0, reason: null });
        return process;
      };
    };
    h.delegations.delegations = [
      { clientId: "c-ded", inodeId: 5, path: "/mnt/archil/project", isPending: false, isOrphaned: true },
    ];
    h.delegations.revokeFailure = new Error("revoke denied");
    const started = (await h.manager.execCommand(
      execInput({ timeoutSeconds: 600, checkoutPaths: ["project"] }),
    )) as Record<string, unknown>;
    const page = await h.manager.readProcess(read(started.executionId as string, { from: "start" }));
    expect(page.status).toBe("exited");
    expect(page.exitCode).toBe(0);
    expect(page.cleanup).toMatchObject({ status: "unverified" });
    const detail = (page.cleanup as { detail: string }).detail;
    expect(detail).toContain("guest check-in failed");
    expect(detail).toContain("revoke denied");
    expect(h.ledger.entries.size).toBe(1);
    expect(h.ledger.events.some((event) => event.startsWith("failure:"))).toBe(true);
    expect(h.logger.events.some((event) => event.name === "delegation.cleanup_failed")).toBe(true);
  });

  it("parses a bootstrap start failure code and fallback-revokes after a failed check-in", async () => {
    const h = dedicatedHarness();
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => {
        const process = new FakeProcess();
        const { sentinel, cleanupSentinel } = sentinels(launchText(sandbox.runs[0]));
        process
          .emit("stderr", `${sentinel} [NOT_FOUND] checkout /mnt/archil/missing failed: does not exist\n`)
          .emit("stderr", `${cleanupSentinel} checkin /mnt/archil/first failed: checkin exploded\n`)
          .finish({ status: "completed", exitCode: 125, reason: null });
        return process;
      };
    };
    h.delegations.delegations = [
      { clientId: "c-fail", inodeId: 9, path: "/mnt/archil/first", isPending: false, isOrphaned: true },
    ];
    const result = await h.manager.execCommand(execInput({ timeoutSeconds: 600, checkoutPaths: ["first", "missing"] }));
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "NOT_FOUND" },
    });
    expect((result.startError as { message: string }).message).toContain("does not exist");
    expect(h.delegations.revokes).toEqual([{ clientId: "c-fail", inodeId: 9 }]);
    expect((result.cleanup as { status: string }).status).toBe("confirmed");
    expect(h.ledger.entries.size).toBe(0);
  });

  it("does not call host fallback on a clean bootstrap failure without a check-in failure", async () => {
    const h = dedicatedHarness();
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => {
        const process = new FakeProcess();
        const { sentinel } = sentinels(launchText(sandbox.runs[0]));
        process
          .emit("stderr", `${sentinel} [DELEGATION_CONFLICT] checkout /mnt/archil/project timed out\n`)
          .finish({ status: "completed", exitCode: 125, reason: null });
        return process;
      };
    };
    const result = await h.manager.execCommand(execInput({ timeoutSeconds: 600, checkoutPaths: ["project"] }));
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: { code: "DELEGATION_CONFLICT" },
    });
    expect(h.delegations.listCalls).toBe(0);
    expect(h.ledger.entries.size).toBe(0);
  });

  it("runs the host fallback after an abnormal dedicated termination", async () => {
    const h = dedicatedHarness({ limits: { initialObservationSeconds: 0 } });
    const process = new FakeProcess();
    process.onKill = () => process.finish({ status: "cancelled", exitCode: null, reason: "killed" });
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => process;
    };
    const started = (await h.manager.execCommand(
      execInput({ timeoutSeconds: 600, checkoutPaths: ["project"] }),
    )) as Record<string, unknown>;
    await until(() => h.dedicated.sandboxes[0]?.runs.length === 1);
    await until(async () => {
      const page = await h.manager.readProcess(read(started.executionId as string, { from: "start", waitSeconds: 0 }));
      return page.status === "running";
    });
    h.delegations.delegations = [
      { clientId: "c-kill", inodeId: 3, path: "/mnt/archil/project", isPending: false, isOrphaned: true },
    ];
    const stopped = await h.manager.terminateProcess({
      executionId: started.executionId as string,
      waitSeconds: 2,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    expect(stopped).toMatchObject({ status: "exited" });
    expect(stopped.cleanup).toMatchObject({ status: "confirmed" });
    expect(h.delegations.revokes).toEqual([{ clientId: "c-kill", inodeId: 3 }]);
    expect(h.ledger.entries.size).toBe(0);
  });
});

describe("reconcileLedger checkout cleanup", () => {
  it("releases inherited serverless delegations and only removes the entry after confirmation", async () => {
    const h = harness();
    h.delegations.delegations = [{ clientId: "old", inodeId: 1, path: "project", isPending: false, isOrphaned: true }];
    const failed = await reconcileLedger(
      [{ executionId: "exe-s", sandboxId: null, route: "serverless", checkoutPaths: ["/mnt/archil/project"] }],
      h.ledger,
      h.dedicated,
      new SilentLogger(),
      h.delegations,
    );
    expect(failed).toEqual({ retired: 0, unresolved: 0 });
    expect(h.delegations.revokes).toEqual([{ clientId: "old", inodeId: 1 }]);

    h.delegations.delegations = [{ clientId: "old", inodeId: 2, path: "project", isPending: false, isOrphaned: true }];
    h.delegations.revokeFailure = new Error("cannot revoke");
    const unresolved = await reconcileLedger(
      [{ executionId: "exe-s2", sandboxId: null, route: "serverless", checkoutPaths: ["/mnt/archil/project"] }],
      h.ledger,
      h.dedicated,
      new SilentLogger(),
      h.delegations,
    );
    expect(unresolved).toEqual({ retired: 0, unresolved: 1 });
  });

  it("releases orphaned dedicated delegations after retiring the sandbox", async () => {
    const h = harness();
    const sandbox = await h.dedicated.create({
      labels: { "goodfoot-archil-mcp-owner": h.ledger.ownerId, "goodfoot-archil-mcp-execution": "exe-d" },
      vcpuCount: 1,
      memSizeMib: 256,
      image: { kind: "baseImage", ref: "x", source: "cli" },
      maxTtlSeconds: 60,
    });
    h.delegations.delegations = [
      { clientId: "c-d", inodeId: 4, path: "/mnt/archil/project", isPending: false, isOrphaned: true },
    ];
    const result = await reconcileLedger(
      [
        {
          executionId: "exe-d",
          sandboxId: sandbox.id,
          route: "dedicated",
          checkoutPaths: ["/mnt/archil/project"],
        },
      ],
      h.ledger,
      h.dedicated,
      new SilentLogger(),
      h.delegations,
    );
    expect(result).toEqual({ retired: 1, unresolved: 0 });
    expect(h.delegations.revokes).toEqual([{ clientId: "c-d", inodeId: 4 }]);
  });
});

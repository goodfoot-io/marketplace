/**
 * Drives execution checkout ownership, failure mapping, cleanup fallback and
 * startup reconciliation against scripted provider fakes.
 *
 * @summary Behavioural tests of exec_command checkoutPaths through the execution manager
 */
import { afterEach, describe, expect, it } from "vitest";
import { ProviderError } from "../src/adapters/types.js";
import type { ReadInput } from "../src/contracts.js";
import { DomainError, ERROR_DETAIL_BYTES } from "../src/errors.js";
import { COMMIT_FAILURE_NOTICE, reconcileLedger } from "../src/execution-manager.js";
import type { LedgerEntry } from "../src/ownership-store.js";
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
    expect(h.ledger.events).toEqual([
      expect.stringContaining("intent:"),
      expect.stringMatching(/^release:.*:exit$/u),
      expect.stringContaining("remove:"),
    ]);
    expect(result.checkout).toMatchObject({ hold: { state: "released" } });
    expect(h.delegations.revokes).toEqual([]);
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
    expect((result.startError as { message: string }).message).toBe(
      'Archil could not set up the checkout of "missing"; it did not name a path, and whether it exists could not be checked; check with stat_file, and if one is missing, create it in an earlier call (for example write_file on a file inside it, or a command without that checkout), then start again. Archil said: container_failed: Exec failed: initialization failed',
    );
    expect(result.startError).not.toHaveProperty("missingCheckoutPath");
    expect(h.delegations.revokes).toEqual([{ clientId: "failed-client", inodeId: 12 }]);
    expect((result.cleanup as { status: string }).status).toBe("confirmed");
    expect(h.ledger.entries.size).toBe(0);
  });

  it.each<[string, Record<string, boolean | undefined>, string[], string, string | undefined]>([
    [
      "names the one missing path as passed",
      { "/mnt/archil/docs": true, "/mnt/archil/src/app": false },
      ["./src/app/", "docs"],
      'Archil could not set up the checkout: "./src/app/" does not exist on the disk. Create it in an earlier call (for example write_file on a file inside it, or a command without that checkout), then start again. Archil said: container_failed: Exec failed: initialization failed',
      "./src/app/",
    ],
    [
      "names the first of two missing paths and counts the other",
      { "/mnt/archil/a": false, "/mnt/archil/b": false },
      ["b", "a"],
      'Archil could not set up the checkout: "a" does not exist on the disk (1 more requested path is missing too). Create it in an earlier call (for example write_file on a file inside it, or a command without that checkout), then start again. Archil said: container_failed: Exec failed: initialization failed',
      "a",
    ],
    [
      "says the provider named no path when every path exists",
      { "/mnt/archil/a": true, "/mnt/archil/b": true },
      ["a", "b"],
      'Archil could not set up the checkout of "a", "b"; it did not name a path, and every requested path exists on the disk. Archil said: container_failed: Exec failed: initialization failed',
      undefined,
    ],
    [
      "never claims a path missing that could not be checked",
      { "/mnt/archil/a": true },
      ["a", "b"],
      'Archil could not set up the checkout of "a", "b"; it did not name a path, and whether "b" exists could not be checked; check with stat_file, and if one is missing, create it in an earlier call (for example write_file on a file inside it, or a command without that checkout), then start again. Archil said: container_failed: Exec failed: initialization failed',
      undefined,
    ],
  ])("%s after a serverless checkout cannot be set up", async (_name, disk, checkoutPaths, message, missing) => {
    const probed: string[] = [];
    const h = harness({
      pathExists: async (path) => {
        probed.push(path);
        if (path === "/mnt/archil/b" && disk[path] === undefined) throw new Error("stat failed");
        return disk[path];
      },
    });
    h.serverless.onStart = () => {
      throw new ProviderError("invalid", "container_failed: Exec failed: initialization failed");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths }));
    expect(result).toMatchObject({ status: "failedToStart", startError: { code: "INVALID_ARGUMENT", message } });
    expect((result.startError as { missingCheckoutPath?: string }).missingCheckoutPath).toBe(missing);
    // Every requested path is checked, in its canonical form.
    expect(probed).toHaveLength(checkoutPaths.length);
    expect(probed.every((path) => path.startsWith("/mnt/archil/"))).toBe(true);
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
    // The only listing is the one taken when the start succeeded; release checking waits for the retry time.
    expect(h.delegations.listCalls).toBe(1);
    expect(h.delegations.revokes).toEqual([]);
    expect((page.checkout as { hold: { state: string } }).hold.state).toBe("releasing");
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

  it("names the requested path as passed, counts unmapped holders as other clients and keeps raw IDs out", async () => {
    const h = harness();
    h.delegations.delegations.push(
      { clientId: "other", inodeId: 7, path: "repo/.worktrees/feature", isPending: false, isOrphaned: false },
      { clientId: "gone", inodeId: 8, path: "/mnt/archil/repo/node_modules", isPending: false, isOrphaned: true },
      { clientId: "other", inodeId: 9, path: "elsewhere", isPending: false, isOrphaned: false },
    );
    h.serverless.onStart = () => {
      throw new ProviderError(
        "conflict",
        "invalid_request: Exec failed: Delegation checkout timed out. Server details: target inode InodeId(0xffedc002) is delegated to client ClientIdV1(3420008345729305296)",
      );
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["./repo/", "unrelated"] }));
    expect(result).toMatchObject({ status: "failedToStart", startError: { code: "DELEGATION_CONFLICT" } });
    const message = (result.startError as { message: string }).message;
    expect(message).toBe(
      'Checkout path "./repo/" overlaps a checkout held by 2 other clients. Retry after the holder finishes, pass a longer checkoutWaitSeconds to queue behind it, or check out paths that avoid it. Overlapping checkouts: /mnt/archil/repo/.worktrees/feature; /mnt/archil/repo/node_modules (orphaned).',
    );
    expect(message).not.toMatch(/InodeId|ClientIdV1|elsewhere|unrelated|terminate_process/u);
    const event = h.logger.events.find((entry) => entry.name === "checkout.conflict");
    expect(event?.fields).toMatchObject({
      executionId: (result as { executionId: string }).executionId,
      requested: JSON.stringify(["/mnt/archil/repo", "/mnt/archil/unrelated"]),
      blockers: JSON.stringify(["/mnt/archil/repo/.worktrees/feature", "/mnt/archil/repo/node_modules"]),
    });
    expect(event?.fields.detail).toContain("ClientIdV1(3420008345729305296)");
  });

  it("marks a running holder started through this server and offers terminate_process for it", async () => {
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
      new RegExp(
        `^Checkout path "repo" overlaps a checkout held by ${holder.executionId} "long tests" \\(running for \\d+ s; started through this server\\)\\. `,
        "u",
      ),
    );
    expect(message).toContain(`If you no longer need ${holder.executionId}, stop it with terminate_process.`);
    expect(message).not.toContain("another client");
    expect(await h.manager.describeHolders(["/mnt/archil/repo/held/file.txt"])).toEqual({
      holders: [
        {
          executionId: holder.executionId,
          label: "long tests",
          status: "running",
          runningSeconds: expect.any(Number),
          own: true,
        },
      ],
      otherClients: 0,
    });
    holding.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("does not offer terminate_process for a holder whose outcome is unknown", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "stream reset");
    };
    const holder = (await h.manager.execCommand(execInput({ checkoutPaths: ["repo/held"] }))) as {
      executionId: string;
      status: string;
    };
    expect(holder.status).toBe("unknown");
    h.serverless.onStart = () => {
      throw new ProviderError("conflict", "delegation held by another client");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["repo"], waitSeconds: 5 }));
    const message = (result.startError as { message: string }).message;
    expect(message).toContain(
      `held by ${holder.executionId} (unknown for 0 s, outcome unknown; started through this server).`,
    );
    expect(message).toContain(`For ${holder.executionId}, wait; its cleanup is still being confirmed.`);
    expect(message).not.toContain("terminate_process");
  });

  it("says another client, with the same recovery, when the delegation listing fails", async () => {
    const h = harness();
    h.delegations.listFailure = new Error("listing unavailable");
    h.serverless.onStart = () => {
      throw new ProviderError("conflict", "delegation held by another client");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["repo"] }));
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: {
        code: "DELEGATION_CONFLICT",
        message:
          'Checkout path "repo" overlaps a checkout held by another client. Retry after the holder finishes, pass a longer checkoutWaitSeconds to queue behind it, or check out paths that avoid it.',
      },
    });
  });

  it("keeps the recovery and terminate clause within the error bound with five long-labelled holders", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    const holding: FakeProcess[] = [];
    h.serverless.onStart = () => {
      const process = new FakeProcess();
      holding.push(process);
      return process;
    };
    for (const name of ["a", "b", "c", "d", "e"])
      await h.manager.execCommand(
        execInput({ command: "sleep 60", label: `${name}${"x".repeat(127)}`, checkoutPaths: [`repo/${name}`] }),
      );
    h.serverless.onStart = () => {
      throw new ProviderError("conflict", "delegation held by another client");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["repo"], waitSeconds: 5 }));
    const message = (result.startError as { message: string }).message;
    expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(message).not.toContain("(truncated)");
    expect(message).toMatch(/ and \d+ more executions\. Retry after the holder finishes/u);
    expect(message).toContain("check out paths that avoid it.");
    expect(message).toMatch(/If you no longer need .* and the others, stop them with terminate_process\.$/u);
    for (const process of holding) process.finish({ status: "completed", exitCode: 0, reason: null });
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
    // One listing confirms the release; nothing is revoked.
    expect(h.delegations.listCalls).toBe(1);
    expect(h.delegations.revokes).toEqual([]);
    expect(result.checkout).toMatchObject({ hold: { state: "released" } });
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
        const { cleanupSentinel } = sentinels(launchText(sandbox.runs[0]));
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
        const { cleanupSentinel } = sentinels(launchText(sandbox.runs[0]));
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
    const result = await h.manager.execCommand(
      execInput({ timeoutSeconds: 600, checkoutPaths: ["first", "/mnt/archil/./missing"] }),
    );
    expect(result).toMatchObject({
      status: "failedToStart",
      startError: {
        code: "NOT_FOUND",
        message:
          "checkout /mnt/archil/missing failed: does not exist. Create it in an earlier call (for example write_file on a file inside it, or a command without that checkout), then start again.",
        missingCheckoutPath: "/mnt/archil/./missing",
      },
    });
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
      startError: {
        code: "DELEGATION_CONFLICT",
        message:
          'Checkout path "project" overlaps a checkout held by another client. Retry after the holder finishes, pass a longer checkoutWaitSeconds to queue behind it, or check out paths that avoid it.',
      },
    });
    // The holder description and the release confirmation list; host fallback revokes nothing.
    expect(h.delegations.listCalls).toBe(2);
    expect(h.delegations.revokes).toEqual([]);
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

/** Release timing that keeps inline rechecks and the timer fast in tests. */
const FAST_RELEASE = { tickMs: 20, recheckMs: 1, rechecks: 2, listingMs: 500 };

/**
 * The `checkout` object of an execution result or listing entry.
 *
 * @param result - An execution result, page or listing entry
 * @returns Its checkout paths and hold
 */
function checkoutOf(result: Record<string, unknown>): { paths: string[]; hold?: Record<string, unknown> } {
  return result.checkout as { paths: string[]; hold?: Record<string, unknown> };
}

function inherited(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    executionId: "exe-old",
    route: "serverless",
    sandboxId: null,
    checkoutPaths: ["/mnt/archil/project"],
    delegations: [],
    status: "intent",
    deadlineAt: new Date(Date.now() - 120_000).toISOString(),
    cleanupAttempts: 0,
    lastCleanupError: null,
    updatedAt: new Date().toISOString(),
    ownedClientIds: [],
    releaseReason: null,
    releaseCheckUntil: new Date(Date.now() + 600_000).toISOString(),
    ...overrides,
  };
}

describe("checkout hold per ending", () => {
  it("confirms a clean exit's release in its own result and keeps cleanup notRequired", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE });
    h.serverless.onStart = () =>
      new FakeProcess().emit("stdout", "ok\n").finishLater({ status: "completed", exitCode: 0, reason: null });
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }));
    expect(checkoutOf(result)).toEqual({ paths: ["/mnt/archil/project"], hold: { state: "released" } });
    expect(result.cleanup).toMatchObject({ status: "notRequired" });
    expect(h.ledger.entries.size).toBe(0);
    expect(h.logger.events.find((event) => event.name === "checkout.release")?.fields).toMatchObject({
      reason: "exit",
      outcome: "released",
    });
  });

  it("shows a running checkout as held and a starting one with paths only", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE, limits: { initialObservationSeconds: 0 } });
    const process = new FakeProcess();
    h.serverless.onStart = () => process;
    const started = (await h.manager.execCommand(execInput({ checkoutPaths: ["project"], verbose: false }))) as Record<
      string,
      unknown
    >;
    if (started.status === "starting") expect(checkoutOf(started)).toEqual({ paths: ["/mnt/archil/project"] });
    await until(async () => {
      const page = await h.manager.readProcess(read(started.executionId as string, { waitSeconds: 0 }));
      return page.status === "running";
    });
    const page = await h.manager.readProcess(read(started.executionId as string, { waitSeconds: 0 }));
    expect(checkoutOf(page).hold).toEqual({ state: "held" });
    process.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("ties cleanup to release after a stop and names each still-held path, its state and holder", async () => {
    const h = harness({
      releaseTiming: { ...FAST_RELEASE, tickMs: 3_600_000 },
      limits: { initialObservationSeconds: 0 },
    });
    const process = new FakeProcess();
    h.serverless.onStart = () => {
      h.delegations.delegations = [
        { clientId: "mine", inodeId: 1, path: "project", isPending: false, isOrphaned: false },
      ];
      return process;
    };
    const started = (await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }))) as Record<string, unknown>;
    await until(() => h.ledger.events.includes(`delegations:${started.executionId as string}`));
    const stopped = await h.manager.terminateProcess({
      executionId: started.executionId as string,
      waitSeconds: 2,
      maxOutputBytes: 32_768,
      raw: false,
      verbose: true,
    });
    const hold = checkoutOf(stopped).hold;
    expect(hold).toMatchObject({ state: "releasing", checkingUntil: expect.any(String) });
    expect(stopped.cleanup).toMatchObject({ status: "unverified" });
    const detail = (stopped.cleanup as { detail: string }).detail;
    expect(detail).toContain("/mnt/archil/project");
    expect(detail).toContain("active");
    expect(detail).toContain("this execution");
    expect(detail).toContain(hold?.checkingUntil as string);
    expect(h.delegations.revokes).toEqual([]);
  });

  it("confirms cleanup for an abnormal ending once the listing shows the checkout gone", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE });
    h.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "timed_out", exitCode: null, reason: "deadline" });
    const result = await h.manager.execCommand(execInput({ timeoutSeconds: 1, checkoutPaths: ["project"] }));
    expect(checkoutOf(result).hold).toEqual({ state: "released" });
    expect(result.cleanup).toMatchObject({ status: "confirmed" });
  });

  it("reports releaseUnconfirmed with the reason once checking stops", async () => {
    const h = harness({ releaseTiming: { ...FAST_RELEASE, windowMs: 100 } });
    h.delegations.listFailure = new Error("disk API down");
    h.serverless.onStart = () =>
      new FakeProcess().finishLater({ status: "timed_out", exitCode: null, reason: "deadline" });
    const result = (await h.manager.execCommand(
      execInput({ timeoutSeconds: 1, checkoutPaths: ["project"] }),
    )) as Record<string, unknown>;
    let page: Record<string, unknown> = {};
    await until(async () => {
      page = await h.manager.readProcess(read(result.executionId as string, { waitSeconds: 0 }));
      return checkoutOf(page).hold?.state === "releaseUnconfirmed";
    }, 5000);
    expect(checkoutOf(page).hold?.reason).toContain("the delegation listing was unavailable: disk API down");
    expect(page.cleanup).toMatchObject({ status: "unverified" });
    expect(h.ledger.entries.size).toBe(1);
  });
});

describe("ownership evidence", () => {
  it("records the requester a definitive conflict names and revokes its entries in any state", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE });
    h.serverless.onStart = () => {
      h.delegations.delegations = [
        { clientId: "holder", inodeId: 7, path: "project", isPending: false, isOrphaned: false },
        { clientId: "4242", inodeId: 1, path: "/", isPending: false, isOrphaned: false },
      ];
      throw new ProviderError("conflict", "invalid_request: Delegation checkout timed out", null, {
        requesterClientId: "4242",
      });
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }));
    expect(result).toMatchObject({ status: "failedToStart", startError: { code: "DELEGATION_CONFLICT" } });
    expect(h.delegations.revokes).toEqual([{ clientId: "4242", inodeId: 1 }]);
    expect(checkoutOf(result).hold).toEqual({ state: "released" });
    expect(result.cleanup).toMatchObject({ status: "confirmed" });
  });

  it("does not take a transport failure's requester as evidence", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE, limits: { initialObservationSeconds: 0 } });
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "stream reset", null, { requesterClientId: "4242" });
    };
    await h.manager.execCommand(execInput({ timeoutSeconds: 1, checkoutPaths: ["project"] }));
    const entry = [...h.ledger.entries.values()][0];
    expect(entry?.release?.ownedClientIds ?? []).not.toContain("4242");
  });

  it("records delegations observed at start only while the execution is still running", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE, limits: { initialObservationSeconds: 0 } });
    const process = new FakeProcess();
    h.serverless.onStart = () => {
      h.delegations.delegations = [
        { clientId: "mine", inodeId: 1, path: "project", isPending: false, isOrphaned: false },
        { clientId: "queued", inodeId: 2, path: "project", isPending: true, isOrphaned: false },
      ];
      return process;
    };
    const started = (await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }))) as Record<string, unknown>;
    const executionId = started.executionId as string;
    await until(() => h.ledger.events.includes(`delegations:${executionId}`));
    expect(h.ledger.entries.get(executionId)?.delegations).toEqual([{ clientId: "mine", inodeId: 1 }]);
    process.finish({ status: "completed", exitCode: 0, reason: null });

    const late = harness({ releaseTiming: FAST_RELEASE });
    let releaseListing: () => void = () => undefined;
    const listed = new Promise<void>((resolve) => {
      releaseListing = resolve;
    });
    const list = late.delegations.list.bind(late.delegations);
    let first = true;
    late.delegations.list = async () => {
      if (first) {
        first = false;
        await listed;
      }
      return list();
    };
    late.serverless.onStart = () => {
      late.delegations.delegations = [
        { clientId: "someone", inodeId: 3, path: "project", isPending: false, isOrphaned: false },
      ];
      return new FakeProcess().finishLater({ status: "completed", exitCode: 0, reason: null });
    };
    const ended = (await late.manager.execCommand(execInput({ checkoutPaths: ["project"] }))) as Record<
      string,
      unknown
    >;
    releaseListing();
    expect(late.ledger.events).not.toContain(`delegations:${ended.executionId as string}`);
  });
});

describe("release checking after an unknown outcome", () => {
  it("delays the first listing to the retry time while the command may still run", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE, limits: { initialObservationSeconds: 0 } });
    h.serverless.onStart = () => {
      throw new ProviderError("transport", "stream reset before confirmation");
    };
    const result = (await h.manager.execCommand(
      execInput({ timeoutSeconds: 1, checkoutPaths: ["project"] }),
    )) as Record<string, unknown>;
    const page = await h.manager.readProcess(read(result.executionId as string, { waitSeconds: 0 }));
    expect(page.status).toBe("unknown");
    expect(checkoutOf(page).hold).toMatchObject({ state: "releasing" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.delegations.listCalls).toBe(0);
    expect(h.ledger.events).toContain(`release:${result.executionId as string}:outcome_unknown`);
  });
});

describe("commit failure without a checkout", () => {
  it("names delegations of other clients in the durability detail and revokes nothing", async () => {
    const h = harness();
    h.delegations.delegations = [
      { clientId: "implicit", inodeId: 1, path: "logs", isPending: false, isOrphaned: false },
    ];
    h.serverless.onStart = () =>
      new FakeProcess()
        .emit("stderr", `${COMMIT_FAILURE_NOTICE}\n`)
        .finishLater({ status: "completed", exitCode: 1, reason: null });
    const result = await h.manager.execCommand(execInput());
    expect(result.durability).toMatchObject({ status: "failed" });
    const detail = (result.durability as { detail: string }).detail;
    expect(detail).toContain(
      "Archil lists write delegations on /mnt/archil/logs held by another client; list_processes includeCheckouts shows them.",
    );
    expect(h.delegations.revokes).toEqual([]);
  });

  it("adds nothing when the listing fails", async () => {
    const h = harness();
    h.delegations.listFailure = new Error("disk API down");
    h.serverless.onStart = () =>
      new FakeProcess()
        .emit("stderr", `${COMMIT_FAILURE_NOTICE}\n`)
        .finishLater({ status: "completed", exitCode: 1, reason: null });
    const result = await h.manager.execCommand(execInput());
    expect(result.durability).toMatchObject({ status: "failed" });
    expect((result.durability as { detail: string }).detail).not.toContain("write delegations");
  });

  it("enrols a checkout execution whose commit failed with reason commit_failed", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE });
    h.serverless.onStart = () =>
      new FakeProcess()
        .emit("stderr", `${COMMIT_FAILURE_NOTICE}\n`)
        .finishLater({ status: "completed", exitCode: 1, reason: null });
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }));
    expect(checkoutOf(result).hold).toEqual({ state: "released" });
    expect(h.logger.events.find((event) => event.name === "checkout.release")?.fields).toMatchObject({
      reason: "commit_failed",
    });
  });
});

describe("restart handoff", () => {
  it("monitors an inherited serverless entry with a future releaseCheckUntil instead of one pass", async () => {
    const entry = inherited();
    const h = harness({ releaseTiming: FAST_RELEASE, inheritedReleases: [entry] });
    h.delegations.delegations = [{ clientId: "old", inodeId: 1, path: "project", isPending: false, isOrphaned: true }];
    const outcome = await reconcileLedger([entry], h.ledger, h.dedicated, new SilentLogger(), h.delegations);
    expect(outcome).toEqual({ retired: 0, unresolved: 0 });
    expect(h.ledger.events).not.toContain("failure:exe-old");
    await until(() => h.delegations.revokes.length === 1 && h.delegations.delegations.length === 0, 5000);
    await until(() => h.ledger.events.includes("remove:exe-old"), 5000);
    expect(h.logger.events.find((event) => event.name === "checkout.release")?.fields).toMatchObject({
      executionId: "exe-old",
      reason: "restart",
      outcome: "released",
    });
  });

  it("attributes a hold to an inherited execution in includeCheckouts", async () => {
    const entry = inherited({ ownedClientIds: ["old"] });
    const h = harness({ releaseTiming: { ...FAST_RELEASE, tickMs: 3_600_000 }, inheritedReleases: [entry] });
    h.delegations.delegations = [{ clientId: "old", inodeId: 1, path: "project", isPending: false, isOrphaned: false }];
    const listing = await h.manager.listProcesses({
      includeCompleted: true,
      includeServerInfo: false,
      includeCheckouts: true,
      limit: 100,
      verbose: false,
    });
    expect(listing.checkouts).toEqual({
      status: "listed",
      entries: [{ path: "/mnt/archil/project", state: "active", holder: { executionId: "exe-old" } }],
      more: 0,
    });
  });

  it("gives an entry without releaseCheckUntil today's single startup attempt", async () => {
    const h = harness();
    const entry = inherited({ releaseCheckUntil: null });
    h.delegations.delegations = [{ clientId: "old", inodeId: 1, path: "project", isPending: false, isOrphaned: true }];
    const outcome = await reconcileLedger([entry], h.ledger, h.dedicated, new SilentLogger(), h.delegations);
    expect(outcome).toEqual({ retired: 0, unresolved: 0 });
    expect(h.delegations.revokes).toEqual([{ clientId: "old", inodeId: 1 }]);
  });
});

describe("holds of this server's other executions", () => {
  const listAll = { includeServerInfo: false, limit: 100, verbose: false } as const;

  it("settles a quick checkout as released when a later execution of this server takes the path", async () => {
    const h = harness({
      releaseTiming: { ...FAST_RELEASE, tickMs: 3_600_000 },
      limits: { initialObservationSeconds: 0 },
    });
    const first = new FakeProcess();
    h.serverless.onStart = () => first;
    const a = (await h.manager.execCommand(execInput({ checkoutPaths: ["project"], label: "a" }))) as Record<
      string,
      unknown
    >;
    const aId = a.executionId as string;
    await until(async () => (await h.manager.readProcess(read(aId, { waitSeconds: 0 }))).status === "running");
    expect(h.ledger.events).not.toContain(`delegations:${aId}`);
    const second = new FakeProcess();
    h.serverless.onStart = () => {
      h.delegations.delegations = [{ clientId: "b", inodeId: 4, path: "project", isPending: false, isOrphaned: false }];
      return second;
    };
    const b = (await h.manager.execCommand(execInput({ checkoutPaths: ["project"], label: "b" }))) as Record<
      string,
      unknown
    >;
    const bId = b.executionId as string;
    await until(async () => (await h.manager.readProcess(read(bId, { waitSeconds: 0 }))).status === "running");
    first.finish({ status: "completed", exitCode: 0, reason: null });
    let page: Record<string, unknown> = {};
    await until(async () => {
      page = await h.manager.readProcess(read(aId, { waitSeconds: 0 }));
      return (
        page.status === "exited" &&
        checkoutOf(page).hold?.state !== undefined &&
        checkoutOf(page).hold?.state !== "held"
      );
    });
    expect(checkoutOf(page).hold).toEqual({ state: "released" });
    expect(h.delegations.revokes).toEqual([]);
    const listing = await h.manager.listProcesses({ ...listAll, includeCompleted: true, includeCheckouts: true });
    expect(listing.checkouts).toEqual({
      status: "listed",
      entries: [{ path: "/mnt/archil/project", state: "active", holder: { executionId: bId, label: "b" } }],
      more: 0,
    });
    second.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("names the implicit root delegation as this server's while one of its executions runs, never another client", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE, limits: { initialObservationSeconds: 0 } });
    const writer = new FakeProcess();
    h.serverless.onStart = () => writer;
    const started = (await h.manager.execCommand(execInput())) as Record<string, unknown>;
    await until(
      async () =>
        (await h.manager.readProcess(read(started.executionId as string, { waitSeconds: 0 }))).status === "running",
    );
    h.delegations.delegations = [{ clientId: "w", inodeId: 1, path: "/", isPending: false, isOrphaned: false }];
    const listing = await h.manager.listProcesses({ ...listAll, includeCompleted: true, includeCheckouts: true });
    expect(listing.checkouts).toEqual({
      status: "listed",
      entries: [{ path: "/mnt/archil", state: "active", holder: "this server's running executions" }],
      more: 0,
    });
    writer.finish({ status: "completed", exitCode: 0, reason: null });
    await until(
      async () =>
        (await h.manager.readProcess(read(started.executionId as string, { waitSeconds: 0 }))).status === "exited",
    );
    const after = await h.manager.listProcesses({ ...listAll, includeCompleted: true, includeCheckouts: true });
    expect(after.checkouts).toEqual({
      status: "listed",
      entries: [{ path: "/mnt/archil", state: "active", holder: "implicit mount-root delegation" }],
      more: 0,
    });
  });

  it("leaves the root out of a commit failure's sentence while another execution of this server writes", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    const writer = new FakeProcess();
    h.serverless.onStart = () => writer;
    const running = (await h.manager.execCommand(execInput())) as Record<string, unknown>;
    await until(
      async () =>
        (await h.manager.readProcess(read(running.executionId as string, { waitSeconds: 0 }))).status === "running",
    );
    h.delegations.delegations = [
      { clientId: "w", inodeId: 1, path: "/", isPending: false, isOrphaned: false },
      { clientId: "implicit", inodeId: 9, path: "logs", isPending: false, isOrphaned: false },
    ];
    h.serverless.onStart = () =>
      new FakeProcess()
        .emit("stderr", `${COMMIT_FAILURE_NOTICE}\n`)
        .finishLater({ status: "completed", exitCode: 1, reason: null });
    const durabilityOf = async (started: Record<string, unknown>): Promise<string> => {
      let page: Record<string, unknown> = {};
      await until(async () => {
        page = await h.manager.readProcess(read(started.executionId as string, { waitSeconds: 0 }));
        const durability = page.durability as { status: string; detail: string };
        // The note follows the failure once the bounded listing answers; both forms start "Archil lists".
        return durability.status === "failed" && durability.detail.includes("Archil lists");
      });
      return (page.durability as { detail: string }).detail;
    };
    const detail = await durabilityOf(await h.manager.execCommand(execInput()));
    expect(detail).toContain(
      "Archil lists write delegations on /mnt/archil/logs held by another client; list_processes includeCheckouts shows them.",
    );
    expect(detail).not.toContain("/mnt/archil,");
    expect(detail).not.toMatch(/on \/mnt\/archil(?!\/)/u);

    h.delegations.delegations = [{ clientId: "w", inodeId: 1, path: "/", isPending: false, isOrphaned: false }];
    const rootDetail = await durabilityOf(await h.manager.execCommand(execInput()));
    expect(rootDetail).not.toContain("another client");
    expect(rootDetail).toContain(
      "Archil lists only the implicit delegation a writing mount takes on the disk root, held by this server's running executions; it does not block writes beneath it.",
    );
    writer.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("lists a finished execution whose checkout is releasing or releaseUnconfirmed without includeCompleted", async () => {
    const h = harness({ releaseTiming: { ...FAST_RELEASE, windowMs: 300 }, limits: { initialObservationSeconds: 0 } });
    const process = new FakeProcess();
    h.serverless.onStart = () => {
      h.delegations.delegations = [
        { clientId: "mine", inodeId: 1, path: "project", isPending: false, isOrphaned: false },
      ];
      return process;
    };
    const started = (await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }))) as Record<string, unknown>;
    const executionId = started.executionId as string;
    await until(() => h.ledger.events.includes(`delegations:${executionId}`));
    process.finish({ status: "completed", exitCode: 0, reason: null });
    let page: Record<string, unknown> = {};
    await until(async () => {
      page = await h.manager.readProcess(read(executionId, { waitSeconds: 0 }));
      return page.status === "exited" && checkoutOf(page).hold?.state === "releasing";
    });
    const shown = async (): Promise<string[]> => {
      const listing = await h.manager.listProcesses({ ...listAll, includeCompleted: false, includeCheckouts: false });
      return (listing.executions as { executionId: string }[]).map((entry) => entry.executionId);
    };
    expect(await shown()).toContain(executionId);
    await until(async () => {
      page = await h.manager.readProcess(read(executionId, { waitSeconds: 0 }));
      return checkoutOf(page).hold?.state === "releaseUnconfirmed";
    }, 5000);
    expect(await shown()).toContain(executionId);
  });
});

describe("path attribution needs a granted checkout at the exact path", () => {
  const listAll = { includeServerInfo: false, limit: 100, verbose: false, includeCompleted: true } as const;

  it("never credits a hold to a dedicated execution still queued for it, so a no-evidence release stays unconfirmed", async () => {
    // Up to 120 s runs serverless; B's 600 s runs on a dedicated sandbox.
    const h = harness({
      releaseTiming: { ...FAST_RELEASE, windowMs: 400 },
      limits: { initialObservationSeconds: 0, serverlessMaxSeconds: 120 },
    });
    const first = new FakeProcess();
    h.serverless.onStart = () => {
      h.delegations.listFailure = new Error("listing down at start");
      return first;
    };
    const a = (await h.manager.execCommand(execInput({ timeoutSeconds: 60, checkoutPaths: ["project"] }))) as Record<
      string,
      unknown
    >;
    const aId = a.executionId as string;
    await until(() => h.logger.events.some((event) => event.name === "checkout.observe_failed"));
    h.delegations.listFailure = null;
    h.delegations.delegations = [{ clientId: "a", inodeId: 1, path: "project", isPending: false, isOrphaned: false }];
    const queued = new FakeProcess();
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => queued;
    };
    const b = (await h.manager.execCommand(
      execInput({ timeoutSeconds: 600, checkoutPaths: ["project"], label: "queued" }),
    )) as Record<string, unknown>;
    const bId = b.executionId as string;
    await until(async () => (await h.manager.readProcess(read(bId, { waitSeconds: 0 }))).status === "running");
    first.finish({ status: "completed", exitCode: 0, reason: null });
    let page: Record<string, unknown> = {};
    await until(async () => {
      page = await h.manager.readProcess(read(aId, { waitSeconds: 0 }));
      return page.status === "exited" && checkoutOf(page).hold?.state === "releasing";
    });
    const listing = await h.manager.listProcesses({ ...listAll, includeCheckouts: true });
    expect(listing.checkouts).toEqual({
      status: "listed",
      entries: [{ path: "/mnt/archil/project", state: "active", holder: "another client" }],
      more: 0,
    });
    await until(async () => {
      page = await h.manager.readProcess(read(aId, { waitSeconds: 0 }));
      return checkoutOf(page).hold?.state !== "releasing";
    }, 5000);
    expect(checkoutOf(page).hold).toMatchObject({ state: "releaseUnconfirmed" });
    expect(h.delegations.revokes).toEqual([]);
    queued.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("does not credit an entry beneath a granted serverless checkout's path to it", async () => {
    const h = harness({ releaseTiming: FAST_RELEASE, limits: { initialObservationSeconds: 0 } });
    const holder = new FakeProcess();
    h.serverless.onStart = () => holder;
    const b = (await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }))) as Record<string, unknown>;
    await until(
      async () => (await h.manager.readProcess(read(b.executionId as string, { waitSeconds: 0 }))).status === "running",
    );
    await until(() => h.delegations.listCalls > 0);
    h.delegations.delegations = [
      { clientId: "x", inodeId: 2, path: "project/sub", isPending: false, isOrphaned: false },
    ];
    const listing = await h.manager.listProcesses({ ...listAll, includeCheckouts: true });
    expect(listing.checkouts).toEqual({
      status: "listed",
      entries: [{ path: "/mnt/archil/project/sub", state: "active", holder: "another client" }],
      more: 0,
    });
    holder.finish({ status: "completed", exitCode: 0, reason: null });
  });
});

describe("holder naming boundaries", () => {
  it("never names a holder of an unrelated path for its disk-root delegation", async () => {
    const h = harness({ limits: { initialObservationSeconds: 0 } });
    const holding = new FakeProcess();
    h.serverless.onStart = () => holding;
    const started = (await h.manager.execCommand(execInput({ command: "sleep 60", checkoutPaths: ["project"] }))) as {
      executionId: string;
    };
    await until(
      async () => (await h.manager.readProcess(read(started.executionId, { waitSeconds: 0 }))).status === "running",
    );
    h.delegations.delegations = [
      { clientId: "mine", inodeId: 2, path: "project", isPending: false, isOrphaned: false },
      { clientId: "mine", inodeId: 1, path: "/", isPending: false, isOrphaned: false },
    ];
    expect(await h.manager.describeHolders(["/mnt/archil/unrelated/notes.txt"])).toEqual({
      holders: [],
      otherClients: 0,
    });
    holding.finish({ status: "completed", exitCode: 0, reason: null });
  });

  it("counts no other client for a disk-root delegation alone", async () => {
    const h = harness();
    h.delegations.delegations = [{ clientId: "stranger", inodeId: 1, path: "/", isPending: false, isOrphaned: false }];
    expect(await h.manager.describeHolders(["/mnt/archil/unrelated/notes.txt"])).toEqual({
      holders: [],
      otherClients: 0,
    });
  });

  it("does not count the requester's own queued request as another client", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      h.delegations.delegations = [
        { clientId: "holder", inodeId: 7, path: "project", isPending: false, isOrphaned: false },
        { clientId: "4242", inodeId: 7, path: "project", isPending: true, isOrphaned: false },
      ];
      throw new ProviderError("conflict", "invalid_request: Delegation checkout timed out", null, {
        requesterClientId: "4242",
      });
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: ["project"] }));
    const message = (result.startError as { message: string }).message;
    expect(message).toMatch(/^Checkout path "project" overlaps a checkout held by another client\. /u);
    expect(message).not.toContain("other clients");
  });

  const longPaths = Array.from({ length: 6 }, (_, index) => `p${index}/${"s".repeat(189)}`);

  it("keeps the conflict recovery whole when many long paths are requested", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("conflict", "delegation held by another client");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: longPaths }));
    const message = (result.startError as { message: string }).message;
    expect(message).not.toMatch(/\(truncated\)$/u);
    expect(message).toContain("held by another client.");
    expect(message).toContain(
      "Retry after the holder finishes, pass a longer checkoutWaitSeconds to queue behind it, or check out paths that avoid it.",
    );
    expect(message).toContain(JSON.stringify(longPaths[0]));
    expect(message).toMatch(/ and \d more paths overlap/u);
  });

  it("keeps the missing-checkout recovery whole when many long paths are requested", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("invalid", "container_failed: Exec failed: initialization failed");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: longPaths }));
    const message = (result.startError as { message: string }).message;
    expect(message).not.toMatch(/\(truncated\)$/u);
    expect(message).toContain(
      "check with stat_file, and if one is missing, create it in an earlier call (for example write_file on a file inside it, or a command without that checkout), then start again.",
    );
    expect(message).toMatch(/Archil said: container_failed: Exec failed: initialization failed$/u);
  });

  const cjkPath = "漢".repeat(200);

  it("keeps the missing-checkout recovery whole within the bound for a long multibyte path", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("invalid", "container_failed: Exec failed: initialization failed");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: [cjkPath] }));
    const message = (result.startError as { message: string }).message;
    expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(message).not.toContain("(truncated)");
    expect(message).toContain(
      "check with stat_file, and if one is missing, create it in an earlier call (for example write_file on a file inside it, or a command without that checkout), then start again.",
    );
    expect(message).toMatch(/Archil said: container_failed: Exec failed: initialization failed$/u);
  });

  it("keeps the conflict recovery whole within the bound for a long multibyte path", async () => {
    const h = harness();
    h.serverless.onStart = () => {
      throw new ProviderError("conflict", "delegation held by another client");
    };
    const result = await h.manager.execCommand(execInput({ checkoutPaths: [cjkPath] }));
    const message = (result.startError as { message: string }).message;
    expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(message).not.toContain("(truncated)");
    expect(message).toMatch(
      /held by another client\. Retry after the holder finishes, pass a longer checkoutWaitSeconds to queue behind it, or check out paths that avoid it\.$/u,
    );
  });

  it("does not count a dedicated requester's own queued request as another client", async () => {
    const h = dedicatedHarness();
    h.dedicated.onCreate = (sandbox) => {
      sandbox.pendingRefreshes = 0;
      sandbox.onRun = () => {
        h.delegations.delegations = [
          { clientId: "holder", inodeId: 7, path: "project", isPending: false, isOrphaned: false },
          { clientId: "4242", inodeId: 7, path: "project", isPending: true, isOrphaned: false },
        ];
        const process = new FakeProcess();
        const { sentinel } = sentinels(launchText(sandbox.runs[0]));
        process
          .emit(
            "stderr",
            `${sentinel} [DELEGATION_CONFLICT] checkout /mnt/archil/project timed out waiting for the current holder: Delegation checkout timed out. Server details: checkout of inode InodeId(0x7) by client ClientIdV1(4242) timed out after 5000 ms in the delegation queue; last observed blocker: target inode InodeId(0x7) is delegated to client ClientIdV1(99)\n`,
          )
          .finish({ status: "completed", exitCode: 125, reason: null });
        return process;
      };
    };
    const result = await h.manager.execCommand(execInput({ timeoutSeconds: 600, checkoutPaths: ["project"] }));
    const message = (result.startError as { message: string }).message;
    expect(message).toMatch(/^Checkout path "project" overlaps a checkout held by another client\. /u);
    expect(message).not.toContain("other clients");
  });
});

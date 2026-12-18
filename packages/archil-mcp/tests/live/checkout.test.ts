/**
 * Live gates for `exec_command` checkoutPaths: serverless mount acquisition,
 * contention, missing-path cleanup, exclusive lock behavior across executions
 * and file tools, dedicated guest CLI checkout and check-in, and the root
 * bootstrap under commandUser file-owner. Also release confirmation after a
 * stop, the disk-wide holder listing, and write_file waiting out a holder.
 *
 * @summary Live verification of checkout acquisition, locking and cleanup
 */

import type { Archil, Disk } from "disk";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  archilClient,
  type Credentials,
  createDisk,
  errorCode,
  LiveServer,
  loadCredentials,
  sleep,
  teardown,
  textOf,
} from "./harness.js";
import { responseText, type ToolResponse } from "./plain-text.js";

let credentials: Credentials;
let archil: Archil;
let disk: Disk;
let server: LiveServer;
let ownerServer: LiveServer;
const owners: string[] = [];

beforeAll(async () => {
  credentials = loadCredentials();
  archil = archilClient(credentials);
  disk = await createDisk(archil, "checkout");
  server = await LiveServer.start(credentials, disk.id);
  ownerServer = await LiveServer.start(credentials, disk.id, [
    "--file-uid=1000",
    "--file-gid=1001",
    "--command-user=file-owner",
  ]);
  owners.push(server.ownerId, ownerServer.ownerId);
});

afterAll(async () => {
  await ownerServer?.close();
  await server?.close();
  await teardown(archil, owners, disk);
});

async function waitForDelegations(
  check: (delegations: Awaited<ReturnType<Disk["listDelegations"]>>) => boolean,
  description: string,
  timeoutMs = 30_000,
): Promise<Awaited<ReturnType<Disk["listDelegations"]>>> {
  const deadline = Date.now() + timeoutMs;
  let delegations = await disk.listDelegations();
  while (!check(delegations)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}: ${JSON.stringify(delegations)}`);
    await sleep(500);
    delegations = await disk.listDelegations();
  }
  return delegations;
}

async function waitNoDelegations(): Promise<void> {
  await waitForDelegations((delegations) => delegations.length === 0, "no delegations");
}

async function createDirectory(path: string): Promise<void> {
  const created = await server.call("write_file", { path: `${path}/seed.txt`, content: "seed\n" });
  if (created.isError) throw new Error(`could not seed ${path}: ${JSON.stringify(created)}`);
}

describe("serverless checkout gates", () => {
  it("locks the checked-out subtree for other executions and file tools, then releases", async ({ expect }) => {
    await createDirectory("lock-serverless");
    const holder = await server.call("exec_command", {
      command: "echo ready; sleep 25",
      stdin: true,
      timeoutSeconds: 40,
      checkoutPaths: ["lock-serverless"],
    });
    expect(holder.isError).toBe(false);
    await waitForDelegations(
      (delegations) => delegations.some((entry) => entry.path?.includes("lock-serverless")),
      "the checkout delegation",
    );

    const other = await server.call("exec_command", {
      command: "echo blocked > /mnt/archil/lock-serverless/other.txt",
      timeoutSeconds: 30,
    });
    const completed = await server.complete(other);
    expect(completed.last.exitCode).not.toBe(0);
    expect(completed.output).toMatch(/Read-only file system|EROFS/u);

    const write = await server.call("write_file", {
      path: "lock-serverless/new.txt",
      content: "no\n",
    });
    expect(write.isError).toBe(true);
    expect(errorCode(write)).toBe("DELEGATION_CONFLICT");

    const edit = await server.call("edit_file", {
      path: "lock-serverless/seed.txt",
      edits: [{ oldText: "seed", newText: "changed" }],
    });
    expect(edit.isError).toBe(true);
    expect(errorCode(edit)).toBe("DELEGATION_CONFLICT");

    const stopped = await server.call("terminate_process", {
      executionId: holder.executionId,
      waitSeconds: 20,
    });
    expect(stopped.status).toBe("exited");
    await waitNoDelegations();
  });

  it("releases serverless checkout delegations on normal completion", async ({ expect }) => {
    await createDirectory("complete-serverless");
    const started = await server.call("exec_command", {
      command: "printf ok > /mnt/archil/complete-serverless/out.txt; echo completed",
      timeoutSeconds: 60,
      checkoutPaths: ["complete-serverless"],
    });
    const { last, output } = await server.complete(started);
    expect(last).toMatchObject({
      status: "exited",
      exitCode: 0,
      cleanup: { status: "notRequired" },
      completionConfirmed: true,
    });
    expect(output).toBe("completed\n");
    const read = await server.call("read_file", { path: "complete-serverless/out.txt" });
    expect(read.content).toBe("ok");
    await waitNoDelegations();
  });

  it("fails closed with DELEGATION_CONFLICT when another execution holds the path past queueMs", async ({ expect }) => {
    await createDirectory("contention-serverless");
    const holder = await server.call("exec_command", {
      command: "echo ready; sleep 20",
      stdin: true,
      timeoutSeconds: 40,
      checkoutPaths: ["contention-serverless"],
    });
    await waitForDelegations(
      (delegations) => delegations.some((entry) => entry.path?.includes("contention-serverless")),
      "the contention holder delegation",
    );
    const blocked = await server.call("exec_command", {
      command: "touch /mnt/archil/contention-ran",
      timeoutSeconds: 30,
      checkoutPaths: ["contention-serverless"],
    });
    const { last } = await server.complete(blocked);
    expect(last).toMatchObject({
      status: "failedToStart",
      startError: { code: "DELEGATION_CONFLICT" },
    });
    const marker = await server.call("stat_file", { path: "contention-ran" });
    expect(marker.isError).toBe(true);
    expect(errorCode(marker)).toBe("NOT_FOUND");
    await server.call("terminate_process", { executionId: holder.executionId, waitSeconds: 20 });
    await waitNoDelegations();
  });

  it("fails closed on a missing serverless checkout path and clears its orphaned root delegation", async ({
    expect,
  }) => {
    const missing = `missing-${Date.now()}`;
    const started = await server.call("exec_command", {
      command: "touch /mnt/archil/missing-ran",
      timeoutSeconds: 30,
      checkoutPaths: [missing],
    });
    const { last } = await server.complete(started);
    expect(last).toMatchObject({
      status: "failedToStart",
      startError: { code: "INVALID_ARGUMENT" },
    });
    expect(String((last.startError as { message?: string }).message)).toContain("initialization failed");
    const marker = await server.call("stat_file", { path: "missing-ran" });
    expect(errorCode(marker)).toBe("NOT_FOUND");
    // The provider leaves an orphaned root delegation when mount setup fails; fallback revokes it.
    await waitNoDelegations();

    const root = await server.call("exec_command", { command: "true", checkoutPaths: ["/mnt/archil"] });
    expect(root.isError).toBe(true);
    expect(errorCode(root)).toBe("INVALID_ARGUMENT");
    const reserved = await server.call("exec_command", { command: "true", checkoutPaths: [".archil"] });
    expect(reserved.isError).toBe(true);
    expect(errorCode(reserved)).toBe("INVALID_ARGUMENT");
  });
});

/**
 * Call a tool and return the plain text the model receives.
 *
 * @param name - Tool to call
 * @param args - Tool arguments
 * @returns The text and whether the call was an error
 */
async function plain(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const response = (await server.client.callTool({ name, arguments: args }, { timeout: 120_000 })) as ToolResponse;
  return { text: responseText(response), isError: response.isError === true };
}

describe("release confirmation and holders", () => {
  it("reports released in terminate_process's result and in list_processes", async ({ expect }) => {
    await createDirectory("release-confirm");
    const holder = await server.call("exec_command", {
      command: "echo ready; sleep 60",
      stdin: true,
      timeoutSeconds: 120,
      checkoutPaths: ["release-confirm"],
    });
    await waitForDelegations(
      (delegations) => delegations.some((entry) => entry.path?.includes("release-confirm")),
      "the release-confirm checkout",
    );
    const stopped = await plain("terminate_process", { executionId: holder.executionId, waitSeconds: 20 });
    expect(stopped.text).toMatch(/Checkout: \S*release-confirm — released/u);
    const listing = await plain("list_processes", { includeCompleted: true });
    const entry = listing.text.split("\n- ").find((block) => block.includes(String(holder.executionId)));
    expect(entry).toMatch(/Checkout: \S*release-confirm — released/u);
    await waitNoDelegations();
  });

  it("names the running holder by execution ID and label with includeCheckouts", async ({ expect }) => {
    await createDirectory("holder-view");
    const holder = await server.call("exec_command", {
      command: "echo ready; sleep 60",
      stdin: true,
      label: "holder probe",
      timeoutSeconds: 120,
      checkoutPaths: ["holder-view"],
    });
    await waitForDelegations(
      (delegations) => delegations.some((entry) => entry.path?.includes("holder-view")),
      "the holder-view checkout",
    );
    const listing = await plain("list_processes", { includeCheckouts: true });
    expect(listing.isError).toBe(false);
    const line = listing.text.split("\n").find((text) => /^- \S*holder-view \(/u.test(text));
    expect(line, listing.text).toContain(`held by ${String(holder.executionId)} "holder probe")`);
    expect(listing.text).not.toContain("Checkouts: none");
    expect(listing.text).not.toContain("listing unavailable");
    await server.call("terminate_process", { executionId: holder.executionId, waitSeconds: 20 });
    await waitNoDelegations();
    const after = await plain("list_processes", { includeCheckouts: true });
    expect(after.text).not.toMatch(/^- \S*holder-view \(/mu);
  });

  it("lets write_file wait out a holder that ends, while the default fails at once", async ({ expect }) => {
    await createDirectory("wait-write");
    const holder = await server.call("exec_command", {
      command: "sleep 10",
      timeoutSeconds: 60,
      waitSeconds: 0,
      checkoutPaths: ["wait-write"],
    });
    await waitForDelegations(
      (delegations) => delegations.some((entry) => entry.path?.includes("wait-write")),
      "the wait-write checkout",
    );
    const quickStart = Date.now();
    const quick = await plain("write_file", { path: "wait-write/out.txt", content: "now\n" });
    expect(quick.isError).toBe(true);
    expect(quick.text).toContain("DELEGATION_CONFLICT");
    expect(Date.now() - quickStart).toBeLessThan(5_000);

    const waitedStart = Date.now();
    const waited = await plain("write_file", {
      path: "wait-write/out.txt",
      content: "after\n",
      checkoutWaitSeconds: 30,
    });
    const waitedMs = Date.now() - waitedStart;
    expect(waited.isError, waited.text).toBe(false);
    expect(waitedMs).toBeGreaterThan(1_000);
    expect(waitedMs).toBeLessThan(40_000);
    const read = await server.call("read_file", { path: "wait-write/out.txt" });
    expect(read.content).toBe("after\n");
    await server.complete(holder);
    await waitNoDelegations();
  });
});

describe("dedicated checkout gates", () => {
  it("checks out and checks in a path through the guest CLI and reports the working CLI", async ({ expect }) => {
    await createDirectory("dedicated-lock");
    const started = await server.call("exec_command", {
      command: [
        "printf 'uid:%s\\n' \"$(id -u)\"",
        "command -v archil || echo archil-missing",
        "archil --version 2>&1 | head -1 || true",
        "printf ok > /mnt/archil/dedicated-lock/out.txt",
        "echo dedicated-ok",
      ].join("; "),
      timeoutSeconds: 1801,
      checkoutPaths: ["dedicated-lock"],
    });
    const { last, output } = await server.complete(started);
    expect(last).toMatchObject({
      status: "exited",
      exitCode: 0,
      cleanup: { status: "confirmed" },
      durability: { status: "confirmed" },
      completionConfirmed: true,
    });
    expect(output).toContain("uid:0\n");
    expect(output).toContain("dedicated-ok");
    expect(output).not.toContain("archil-missing");
    const read = await server.call("read_file", { path: "dedicated-lock/out.txt" });
    expect(read.content).toBe("ok");
    await waitNoDelegations();
  });

  it("checks in after a non-zero exit and preserves the exit status", async ({ expect }) => {
    await createDirectory("dedicated-nonzero");
    const started = await server.call("exec_command", {
      command: "echo before-exit; exit 5",
      timeoutSeconds: 1801,
      checkoutPaths: ["dedicated-nonzero"],
    });
    const { last, output } = await server.complete(started);
    expect(last).toMatchObject({
      status: "exited",
      exitCode: 5,
      cleanup: { status: "confirmed" },
      completionConfirmed: true,
    });
    expect(output).toBe("before-exit\n");
    expect(textOf(last)).not.toContain("__ARCHIL_MCP_CLEANUP");
    await waitNoDelegations();
  });

  it("fails closed with NOT_FOUND for a missing dedicated checkout path", async ({ expect }) => {
    const missing = `dedicated-missing-${Date.now()}`;
    const started = await server.call("exec_command", {
      command: "touch /mnt/archil/dedicated-missing-ran",
      timeoutSeconds: 1801,
      checkoutPaths: [missing],
    });
    const { last } = await server.complete(started);
    expect(last).toMatchObject({
      status: "failedToStart",
      startError: { code: "NOT_FOUND" },
    });
    const marker = await server.call("stat_file", { path: "dedicated-missing-ran" });
    expect(errorCode(marker)).toBe("NOT_FOUND");
    await waitNoDelegations();
  });

  it("fails closed with DELEGATION_CONFLICT when the guest checkout contends with another client", async ({
    expect,
  }) => {
    await createDirectory("dedicated-contention");
    const holder = await server.call("exec_command", {
      command: "echo ready; sleep 20",
      stdin: true,
      timeoutSeconds: 40,
      checkoutPaths: ["dedicated-contention"],
    });
    await waitForDelegations(
      (delegations) => delegations.some((entry) => entry.path?.includes("dedicated-contention")),
      "the serverless holder delegation",
    );
    const blocked = await server.call("exec_command", {
      command: "touch /mnt/archil/dedicated-contention-ran",
      timeoutSeconds: 1801,
      checkoutPaths: ["dedicated-contention"],
    });
    const { last } = await server.complete(blocked);
    expect(last).toMatchObject({
      status: "failedToStart",
      startError: { code: "DELEGATION_CONFLICT" },
    });
    expect(String((last.startError as { message?: string }).message)).toMatch(
      /^Checkout path "dedicated-contention" overlaps a checkout held by /u,
    );
    const marker = await server.call("stat_file", { path: "dedicated-contention-ran" });
    expect(errorCode(marker)).toBe("NOT_FOUND");
    await server.call("terminate_process", { executionId: holder.executionId, waitSeconds: 20 });
    await waitNoDelegations();
  });

  it("terminates a running dedicated checkout and leaves no delegation behind", async ({ expect }) => {
    await createDirectory("dedicated-terminate");
    const started = await server.call("exec_command", {
      command: "echo ready; sleep 60",
      stdin: true,
      timeoutSeconds: 1801,
      checkoutPaths: ["dedicated-terminate"],
    });
    await waitForDelegations(
      (delegations) => delegations.some((entry) => entry.path?.includes("dedicated-terminate")),
      "the dedicated checkout delegation",
    );
    const stopped = await server.call("terminate_process", {
      executionId: started.executionId,
      waitSeconds: 30,
    });
    expect(stopped).toMatchObject({
      status: "exited",
      cleanup: { status: "confirmed" },
      durability: { status: "unverified" },
      completionConfirmed: true,
    });
    await waitNoDelegations();
  });

  it("installs the official CLI in the default image and operates it on the managed mount", async ({ expect }) => {
    await createDirectory("installer-serverless-probe");
    const started = await server.call("exec_command", {
      command: [
        "curl -s https://archil.com/install | sh > /tmp/archil-install.log 2>&1; echo install:$?",
        "archil --quiet checkout /mnt/archil/installer-serverless-probe; echo checkout:$?",
        "printf ok > /mnt/archil/installer-serverless-probe/out.txt",
        "archil --quiet checkin /mnt/archil/installer-serverless-probe; echo checkin:$?",
      ].join("; "),
      timeoutSeconds: 1801,
    });
    const { last, output } = await server.complete(started);
    expect(last).toMatchObject({ status: "exited", exitCode: 0, cleanup: { status: "confirmed" } });
    expect(output).toContain("install:0");
    expect(output).toContain("checkout:0");
    expect(output).toContain("checkin:0");
    const read = await server.call("read_file", { path: "installer-serverless-probe/out.txt" });
    expect(read.content).toBe("ok");
    await waitNoDelegations();
  });

  it("acquires checkout paths as root before dropping to commandUser file-owner", async ({ expect }) => {
    const seed = await ownerServer.call("write_file", { path: "owned-checkout/seed.txt", content: "owned\n" });
    expect(seed.isError).toBe(false);
    const started = await ownerServer.call("exec_command", {
      command: 'printf \'%s:%s %s\\n\' "$(id -u)" "$(id -g)" "$(cat /mnt/archil/owned-checkout/seed.txt)"',
      timeoutSeconds: 1801,
      checkoutPaths: ["owned-checkout"],
    });
    const { last, output } = await ownerServer.complete(started);
    expect(last).toMatchObject({
      status: "exited",
      exitCode: 0,
      cleanup: { status: "confirmed" },
      completionConfirmed: true,
    });
    expect(output).toBe("1000:1001 owned\n");
    await waitNoDelegations();
  });
});

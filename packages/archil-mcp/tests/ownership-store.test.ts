import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LedgerTargetMismatchError, OwnershipStore } from "../src/ownership-store.js";

/**
 * Covers the shared state directory: one owner ID and cleanup target for every
 * server, a private ledger per live server, adoption of the ledger a server
 * left behind when it exited, atomic ledger writes and refusal of a directory
 * bound to a different target.
 *
 * @summary Unit tests for the OwnershipStore owner ID, per-server ledgers and their adoption
 */

const TARGET = { controlBaseUrl: "https://control.example.test", region: "aws-us-east-1", diskId: "dsk-1" };

let root: string;
let state: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archil-state-"));
  state = join(root, "state");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(child.stdout);
}

function ledgers(): string[] {
  return existsSync(join(state, "ledgers")) ? readdirSync(join(state, "ledgers")).sort() : [];
}

function ledgerOf(pid: number, instanceId: string): string {
  return join(state, "ledgers", `${pid}-${instanceId}.json`);
}

function entry(executionId: string, sandboxId: string | null = null): Record<string, unknown> {
  return {
    executionId,
    route: "dedicated",
    sandboxId,
    checkoutPaths: [],
    delegations: [],
    status: sandboxId === null ? "intent" : "created",
    deadlineAt: "2026-12-09T00:00:00.000Z",
    cleanupAttempts: 0,
    lastCleanupError: null,
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
}

/**
 * Leave a ledger as a server with `pid` would: in the ledgers directory, under its PID and instance ID.
 *
 * @param pid - Process ID the ledger is named by
 * @param instanceId - Instance ID the ledger is named by
 * @param entries - Ledger entries to store
 * @returns Path of the ledger file
 */
function leaveLedger(pid: number, instanceId: string, entries: Record<string, unknown>[]): string {
  mkdirSync(join(state, "ledgers"), { recursive: true });
  const file = ledgerOf(pid, instanceId);
  writeFileSync(file, JSON.stringify({ instanceId, pid, entries }));
  return file;
}

describe("OwnershipStore", () => {
  it("creates a private directory with a stable owner ID", () => {
    const first = OwnershipStore.open(state, "srv-1", TARGET);
    expect(first.ownerId).toMatch(/^own-[0-9a-f]{24}$/u);
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(statSync(join(state, "owner.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(state, "target.json")).mode & 0o777).toBe(0o600);
    expect(statSync(ledgerOf(process.pid, "srv-1")).mode & 0o777).toBe(0o600);
    first.release();
    const second = OwnershipStore.open(state, "srv-2", TARGET);
    expect(second.ownerId).toBe(first.ownerId);
    second.release();
  });

  it("lets several live servers share the directory, each with its own ledger", () => {
    const first = OwnershipStore.open(state, "srv-1", TARGET);
    const second = OwnershipStore.open(state, "srv-2", TARGET);
    expect(second.ownerId).toBe(first.ownerId);
    first.recordIntent("exe-1", "2026-12-09T00:00:00.000Z");
    second.recordIntent("exe-2", "2026-12-09T00:00:00.000Z");
    expect(ledgers()).toEqual([`${process.pid}-srv-1.json`, `${process.pid}-srv-2.json`]);
    // A third server leaves both live ledgers alone.
    const third = OwnershipStore.open(state, "srv-3", TARGET);
    expect(third.entries()).toEqual([]);
    expect(JSON.parse(readFileSync(ledgerOf(process.pid, "srv-1"), "utf8")).entries).toEqual([
      expect.objectContaining({ executionId: "exe-1" }),
    ]);
    expect(JSON.parse(readFileSync(ledgerOf(process.pid, "srv-2"), "utf8")).entries).toEqual([
      expect.objectContaining({ executionId: "exe-2" }),
    ]);
    first.release();
    second.release();
    third.release();
  });

  it("adopts the ledger of a server that exited, once", () => {
    const dead = deadPid();
    leaveLedger(dead, "srv-dead", [entry("exe-a", "sbx-a"), entry("exe-b")]);
    const store = OwnershipStore.open(state, "srv-2", TARGET);
    expect(store.entries().map((adopted) => adopted.executionId)).toEqual(["exe-a", "exe-b"]);
    // The adopted entries now live in this server's ledger; the dead one's file is gone.
    expect(ledgers()).toEqual([`${process.pid}-srv-2.json`]);
    expect(JSON.parse(readFileSync(ledgerOf(process.pid, "srv-2"), "utf8")).entries).toHaveLength(2);
    const later = OwnershipStore.open(state, "srv-3", TARGET);
    expect(later.entries()).toEqual([]);
    store.release();
    later.release();
  });

  it("adopts a ledger left by an earlier process that had the same PID", () => {
    // A restarted container often gives its server the same PID as before.
    leaveLedger(process.pid, "srv-before-restart", [entry("exe-a", "sbx-a")]);
    const store = OwnershipStore.open(state, "srv-after-restart", TARGET);
    expect(store.entries().map((adopted) => adopted.executionId)).toEqual(["exe-a"]);
    expect(ledgers()).toEqual([`${process.pid}-srv-after-restart.json`]);
    store.release();
  });

  it("removes an empty ledger on release and keeps one with entries for the next start", () => {
    const empty = OwnershipStore.open(state, "srv-1", TARGET);
    empty.release();
    expect(ledgers()).toEqual([]);
    const pending = OwnershipStore.open(state, "srv-2", TARGET);
    pending.recordIntent("exe-1", "2026-12-09T00:00:00.000Z");
    pending.release();
    expect(ledgers()).toEqual([`${process.pid}-srv-2.json`]);
  });

  it("persists ledger transitions atomically and without payloads", () => {
    const store = OwnershipStore.open(state, "srv-1", TARGET);
    store.recordIntent("exe-1", "2026-12-09T00:00:00.000Z", {
      route: "serverless",
      checkoutPaths: ["/mnt/archil/src"],
    });
    store.recordDelegations("exe-1", [{ clientId: "client-1", inodeId: 42 }]);
    store.recordIntent("exe-2", "2026-12-09T00:00:00.000Z");
    store.recordSandbox("exe-1", "sbx-1");
    store.recordRetiring("exe-1");
    store.recordCleanupFailure("exe-1", "stop failed");
    store.recordCleanupFailure("exe-1", "delete failed");
    store.recordSandbox("exe-unknown", "sbx-x");
    store.remove("exe-2");
    store.release();
    const saved = JSON.parse(readFileSync(ledgerOf(process.pid, "srv-1"), "utf8")) as { entries: unknown[] };
    expect(saved.entries).toEqual([
      expect.objectContaining({
        executionId: "exe-1",
        route: "serverless",
        sandboxId: "sbx-1",
        checkoutPaths: ["/mnt/archil/src"],
        delegations: [{ clientId: "client-1", inodeId: 42 }],
        status: "retiring",
        deadlineAt: "2026-12-09T00:00:00.000Z",
        cleanupAttempts: 2,
        lastCleanupError: "delete failed",
      }),
    ]);
    expect(Object.keys((saved.entries[0] ?? {}) as object).sort()).toEqual(
      [
        "checkoutPaths",
        "cleanupAttempts",
        "deadlineAt",
        "delegations",
        "executionId",
        "lastCleanupError",
        "route",
        "sandboxId",
        "status",
        "updatedAt",
      ].sort(),
    );
    expect(readdirSync(join(state, "ledgers")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("round-trips release evidence and deadline through an adopted ledger", () => {
    const store = OwnershipStore.open(state, "srv-1", TARGET);
    store.recordIntent("exe-1", "2026-12-09T00:00:00.000Z", {
      route: "serverless",
      checkoutPaths: ["/mnt/archil/src"],
      releaseCheckUntil: "2026-12-09T00:21:00.000Z",
    });
    expect(store.entries()[0]).toMatchObject({ releaseCheckUntil: "2026-12-09T00:21:00.000Z" });
    store.recordRelease("exe-1", {
      ownedClientIds: ["6466630794557318848"],
      releaseReason: "start_failure",
      releaseCheckUntil: "2026-12-09T00:20:00.000Z",
    });
    store.release();
    // Released, the ledger is no longer open in this process, so the next store adopts it.
    const next = OwnershipStore.open(state, "srv-2", TARGET);
    expect(next.entries()).toEqual([
      expect.objectContaining({
        executionId: "exe-1",
        ownedClientIds: ["6466630794557318848"],
        releaseReason: "start_failure",
        releaseCheckUntil: "2026-12-09T00:20:00.000Z",
      }),
    ]);
    next.release();
  });

  it.each([
    ["ownedClientIds", { ownedClientIds: [42] }],
    ["releaseReason", { releaseReason: 7 }],
    ["releaseCheckUntil", { releaseCheckUntil: ["2026-12-09"] }],
    ["releaseCheckUntil", { releaseCheckUntil: "soon" }],
  ])("rejects a leftover ledger whose %s is malformed", (_field, patch) => {
    const file = leaveLedger(deadPid(), "srv-old", [{ ...entry("exe-1"), ...patch }]);
    expect(() => OwnershipStore.open(state, "srv-1", TARGET)).toThrow(/invalid ledger entry/u);
    expect(existsSync(file)).toBe(true);
  });

  it("reads an entry without the release fields as no evidence and no deadline", () => {
    leaveLedger(deadPid(), "srv-old", [entry("exe-1")]);
    const store = OwnershipStore.open(state, "srv-1", TARGET);
    const [adopted] = store.entries();
    expect(adopted?.ownedClientIds ?? []).toEqual([]);
    expect(adopted?.releaseReason ?? null).toBeNull();
    expect(adopted?.releaseCheckUntil ?? null).toBeNull();
    store.release();
  });

  it("rejects a corrupt leftover ledger or owner file and changes nothing", () => {
    OwnershipStore.open(state, "srv-1", TARGET).release();
    const dead = deadPid();
    const file = leaveLedger(dead, "srv-dead", [{ executionId: 1 }]);
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow("invalid ledger entry");
    writeFileSync(file, "{}");
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow("not a valid cleanup ledger");
    writeFileSync(file, "not json");
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow("not a valid cleanup ledger");
    // The leftover is kept for inspection and no ledger was opened for the refused server.
    expect(ledgers()).toEqual([`${dead}-srv-dead.json`]);
    rmSync(file);
    writeFileSync(join(state, "owner.json"), JSON.stringify({ ownerId: "nope" }));
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow("valid owner ID");
    expect(ledgers()).toEqual([]);
  });

  it("binds a fresh directory to its cleanup target", () => {
    OwnershipStore.open(state, "srv-1", TARGET).release();
    expect(JSON.parse(readFileSync(join(state, "target.json"), "utf8"))).toEqual(TARGET);
  });

  it.each([
    [{ ...TARGET, diskId: "dsk-2" }, "disk"],
    [{ ...TARGET, region: "aws-eu-west-1" }, "region"],
    [{ ...TARGET, controlBaseUrl: "https://other.example.test" }, "control endpoint"],
  ] as const)("fails on a different %j without touching the directory", (other, field) => {
    const store = OwnershipStore.open(state, "srv-1", TARGET);
    store.recordIntent("exe-1", "2026-12-09T00:00:00.000Z");
    store.release();
    const before = ledgers();
    const ledger = readFileSync(ledgerOf(process.pid, "srv-1"), "utf8");
    const owner = readFileSync(join(state, "owner.json"), "utf8");
    let thrown: unknown;
    try {
      OwnershipStore.open(state, "srv-2", other);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LedgerTargetMismatchError);
    expect((thrown as LedgerTargetMismatchError).field).toBe(field);
    expect((thrown as Error).message).toBe(
      `the requested ${field} differs from this state directory's cleanup target. Its ledgers were preserved. Use a separate --state-dir for this ${field}.`,
    );
    expect(ledgers()).toEqual(before);
    expect(readFileSync(ledgerOf(process.pid, "srv-1"), "utf8")).toBe(ledger);
    expect(readFileSync(join(state, "owner.json"), "utf8")).toBe(owner);
    expect(OwnershipStore.open(join(root, "fresh"), "srv-3", other).target).toEqual(other);
  });

  it("refuses a state path that is not a directory", () => {
    writeFileSync(state, "file");
    expect(() => OwnershipStore.open(state, "srv-1", TARGET)).toThrow();
  });
});

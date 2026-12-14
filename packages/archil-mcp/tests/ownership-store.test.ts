import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LedgerTargetMismatchError, OwnershipStore, StateLockedError } from "../src/ownership-store.js";

/**
 * Covers the state lock, owner identity and the orphan ledger: exclusive
 * locking, recovery from a dead holder, atomic ledger writes and refusal of a
 * ledger recorded for a different target.
 *
 * @summary Unit tests for the OwnershipStore state lock, owner ID and orphan ledger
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

describe("OwnershipStore", () => {
  it("creates a private directory with a stable owner ID", () => {
    const first = OwnershipStore.open(state, "srv-1", TARGET);
    expect(first.ownerId).toMatch(/^own-[0-9a-f]{24}$/u);
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(statSync(join(state, "owner.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(state, "lock")).mode & 0o777).toBe(0o600);
    first.release();
    const second = OwnershipStore.open(state, "srv-2", TARGET);
    expect(second.ownerId).toBe(first.ownerId);
    second.release();
  });

  it("locks the directory exclusively while held", () => {
    const held = OwnershipStore.open(state, "srv-1", TARGET);
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow(StateLockedError);
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow("is locked by another live server");
    held.release();
    expect(existsSync(join(state, "lock"))).toBe(false);
    OwnershipStore.open(state, "srv-3", TARGET).release();
  });

  it("takes over a lock left by a process that exited", () => {
    OwnershipStore.open(state, "srv-1", TARGET).release();
    writeFileSync(join(state, "lock"), JSON.stringify({ pid: deadPid(), instanceId: "srv-dead" }));
    const store = OwnershipStore.open(state, "srv-2", TARGET);
    expect(JSON.parse(readFileSync(join(state, "lock"), "utf8"))).toMatchObject({
      pid: process.pid,
      instanceId: "srv-2",
    });
    // The stale lock is moved aside to be checked before it is discarded; nothing of that remains.
    expect(readdirSync(state).filter((name) => name.startsWith("lock."))).toEqual([]);
    store.release();
  });

  it("persists ledger transitions atomically and without payloads", () => {
    const store = OwnershipStore.open(state, "srv-1", TARGET);
    store.recordIntent("exe-1", "2026-12-09T00:00:00.000Z");
    store.recordIntent("exe-2", "2026-12-09T00:00:00.000Z");
    store.recordSandbox("exe-1", "sbx-1");
    store.recordRetiring("exe-1");
    store.recordCleanupFailure("exe-1", "stop failed");
    store.recordCleanupFailure("exe-1", "delete failed");
    store.recordSandbox("exe-unknown", "sbx-x");
    store.remove("exe-2");
    store.release();
    expect(statSync(join(state, "ledger.json")).mode & 0o777).toBe(0o600);
    const reopened = OwnershipStore.open(state, "srv-2", TARGET);
    expect(reopened.entries()).toEqual([
      expect.objectContaining({
        executionId: "exe-1",
        sandboxId: "sbx-1",
        status: "retiring",
        deadlineAt: "2026-12-09T00:00:00.000Z",
        cleanupAttempts: 2,
        lastCleanupError: "delete failed",
      }),
    ]);
    expect(Object.keys(reopened.entries()[0] ?? {}).sort()).toEqual(
      ["cleanupAttempts", "deadlineAt", "executionId", "lastCleanupError", "sandboxId", "status", "updatedAt"].sort(),
    );
    reopened.release();
  });

  it("rejects a corrupt ledger or owner file and releases the lock", () => {
    OwnershipStore.open(state, "srv-1", TARGET).release();
    writeFileSync(join(state, "ledger.json"), JSON.stringify({ target: TARGET, entries: [{ executionId: 1 }] }));
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow("invalid ledger entry");
    expect(existsSync(join(state, "lock"))).toBe(false);
    writeFileSync(join(state, "ledger.json"), "{}");
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow("not a valid cleanup ledger");
    writeFileSync(join(state, "ledger.json"), JSON.stringify({ entries: [] }));
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow("not a valid cleanup ledger");
    writeFileSync(join(state, "ledger.json"), JSON.stringify({ target: TARGET, entries: [] }));
    writeFileSync(join(state, "owner.json"), JSON.stringify({ ownerId: "nope" }));
    expect(() => OwnershipStore.open(state, "srv-2", TARGET)).toThrow("valid owner ID");
    expect(existsSync(join(state, "lock"))).toBe(false);
  });

  it("binds a fresh ledger to its cleanup target", () => {
    OwnershipStore.open(state, "srv-1", TARGET).release();
    expect(JSON.parse(readFileSync(join(state, "ledger.json"), "utf8"))).toEqual({ target: TARGET, entries: [] });
  });

  it.each([
    [{ ...TARGET, diskId: "dsk-2" }, "disk"],
    [{ ...TARGET, region: "aws-eu-west-1" }, "region"],
    [{ ...TARGET, controlBaseUrl: "https://other.example.test" }, "control endpoint"],
  ] as const)("fails on a different %j without touching the ledger", (other, field) => {
    const store = OwnershipStore.open(state, "srv-1", TARGET);
    store.recordIntent("exe-1", "2026-12-09T00:00:00.000Z");
    store.release();
    const ledger = readFileSync(join(state, "ledger.json"), "utf8");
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
      `the requested ${field} differs from this ledger's cleanup target. The ledger was preserved. Use a separate --state-dir for this ${field}.`,
    );
    expect(readFileSync(join(state, "ledger.json"), "utf8")).toBe(ledger);
    expect(readFileSync(join(state, "owner.json"), "utf8")).toBe(owner);
    expect(existsSync(join(state, "lock"))).toBe(false);
    expect(OwnershipStore.open(join(root, "fresh"), "srv-3", other).target).toEqual(other);
  });

  it("refuses a state path that is not a directory", () => {
    writeFileSync(state, "file");
    expect(() => OwnershipStore.open(state, "srv-1", TARGET)).toThrow();
  });
});

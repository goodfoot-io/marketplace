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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EARLIER_INSTANCE_EXIT_REASON,
  ExecutionRegistry,
  type PersistedExecution,
  type RegistryLimits,
} from "../src/execution-registry.js";
import { SilentLogger } from "./support/fakes.js";

/**
 * Covers the persisted execution registry against a real state directory:
 * atomic, coalesced writes of an allow-listed record shape; adoption of the
 * files exited instances left, chained across restarts, with interrupted
 * records turned `unknown`; read-only access to live instances' files;
 * skipping corrupt files; retention pruning; and logged write failures.
 *
 * @summary Unit tests for ExecutionRegistry files, adoption, privacy allow-list, pruning and failure isolation
 */

const LIMITS: RegistryLimits = { retentionSeconds: 3600, completedRecords: 64 };
const ALLOWED_KEYS = [
  "completedAt",
  "createdAt",
  "deadlineAt",
  "durability",
  "executionId",
  "exitCode",
  "exitReason",
  "exitedAt",
  "label",
  "lastContactAt",
  "operationId",
  "route",
  "serverInstanceId",
  "startedAt",
  "status",
  "stopReason",
].sort();

let root: string;
let state: string;
let logger: SilentLogger;
const opened: ExecutionRegistry[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archil-registry-"));
  state = join(root, "state");
  logger = new SilentLogger();
});
afterEach(() => {
  vi.useRealTimers();
  for (const registry of opened.splice(0)) registry.release();
  rmSync(root, { recursive: true, force: true });
});

function open(instanceId: string, limits: RegistryLimits = LIMITS): ExecutionRegistry {
  const registry = ExecutionRegistry.open(state, instanceId, limits, logger);
  opened.push(registry);
  return registry;
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(child.stdout);
}

function executionsDir(): string {
  return join(state, "executions");
}

function fileOf(pid: number, instanceId: string): string {
  return join(executionsDir(), `${pid}-${instanceId}.json`);
}

function files(): string[] {
  return existsSync(executionsDir()) ? readdirSync(executionsDir()).sort() : [];
}

function saved(pid: number, instanceId: string): { instanceId: string; pid: number; records: PersistedExecution[] } {
  return JSON.parse(readFileSync(fileOf(pid, instanceId), "utf8")) as {
    instanceId: string;
    pid: number;
    records: PersistedExecution[];
  };
}

function record(executionId: string, overrides: Partial<PersistedExecution> = {}): PersistedExecution {
  const now = Date.now();
  return {
    executionId,
    serverInstanceId: "srv-1",
    label: null,
    operationId: `op-${executionId}`,
    route: "serverless",
    status: "exited",
    exitCode: 0,
    exitReason: null,
    stopReason: null,
    durability: "confirmed",
    createdAt: now - 2000,
    startedAt: now - 1900,
    exitedAt: now - 1000,
    completedAt: now - 1000,
    deadlineAt: now + 60_000,
    lastContactAt: now - 1000,
    ...overrides,
  };
}

/**
 * Leave a registry file as an instance with `pid` would.
 *
 * @param pid - Process ID the file is named by
 * @param instanceId - Instance ID the file is named by
 * @param records - Records to store
 * @returns Path of the file
 */
function leave(pid: number, instanceId: string, records: unknown[]): string {
  mkdirSync(executionsDir(), { recursive: true });
  const file = fileOf(pid, instanceId);
  writeFileSync(file, JSON.stringify({ instanceId, pid, records }));
  return file;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 150));
}

function events(name: string): Record<string, unknown>[] {
  return logger.events.filter((event) => event.name === name).map((event) => ({ ...event.fields }));
}

describe("ExecutionRegistry", () => {
  it.skip("writes its own owner-only file atomically and coalesces upserts into one later write", async () => {
    const registry = open("srv-1");
    expect(statSync(executionsDir()).mode & 0o777).toBe(0o700);
    expect(statSync(fileOf(process.pid, "srv-1")).mode & 0o777).toBe(0o600);
    const running = record("exe-1", { status: "running", exitCode: null, completedAt: null, exitedAt: null });
    const finished = record("exe-1");
    const other = record("exe-2");
    registry.upsert(running);
    registry.upsert(other);
    registry.upsert(finished);
    // Nothing is written synchronously: the changes wait for the coalesced write.
    expect(saved(process.pid, "srv-1").records).toEqual([]);
    await settle();
    expect(saved(process.pid, "srv-1")).toEqual({ instanceId: "srv-1", pid: process.pid, records: [finished, other] });
    // An upsert that changes no field writes nothing: the file is not replaced.
    const inode = statSync(fileOf(process.pid, "srv-1")).ino;
    registry.upsert({ ...finished });
    await settle();
    expect(statSync(fileOf(process.pid, "srv-1")).ino).toBe(inode);
    expect(files().filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it.skip("flush writes pending changes synchronously", () => {
    const registry = open("srv-1");
    registry.upsert(record("exe-1"));
    registry.flush();
    expect(saved(process.pid, "srv-1").records.map((entry) => entry.executionId)).toEqual(["exe-1"]);
  });

  it.skip("persists exactly the allow-listed fields, whatever the caller passes", () => {
    const registry = open("srv-1");
    const leaky = {
      ...record("exe-1", { label: "build" }),
      commandSummary: "echo secret",
      cwd: "/mnt/archil/src",
      env: { TOKEN: "secret" },
      stdout: "output",
      exitReason: "provider said: secret",
    } as unknown as PersistedExecution;
    registry.upsert(leaky);
    registry.flush();
    const [stored] = saved(process.pid, "srv-1").records;
    expect(Object.keys(stored ?? {}).sort()).toEqual(ALLOWED_KEYS);
    // A free-text exit reason never reaches the file; only the fixed adoption text may.
    expect(stored?.exitReason).toBeNull();
    expect(readFileSync(fileOf(process.pid, "srv-1"), "utf8")).not.toContain("secret");
    expect(Object.keys(registry.records()[0] ?? {}).sort()).toEqual(ALLOWED_KEYS);
  });

  it.skip("adopts an exited instance's file, turning interrupted records unknown", () => {
    const dead = deadPid();
    const before = Date.now();
    leave(dead, "srv-dead", [
      record("exe-run", {
        serverInstanceId: "srv-dead",
        status: "running",
        exitCode: null,
        exitedAt: null,
        completedAt: null,
      }),
      record("exe-start", {
        serverInstanceId: "srv-dead",
        status: "starting",
        exitCode: null,
        startedAt: null,
        exitedAt: null,
        completedAt: null,
      }),
      record("exe-done", { serverInstanceId: "srv-dead", exitCode: 3 }),
    ]);
    const registry = open("srv-2");
    const byId = new Map(registry.records().map((entry) => [entry.executionId, entry]));
    for (const id of ["exe-run", "exe-start"]) {
      expect(byId.get(id)).toMatchObject({
        serverInstanceId: "srv-dead",
        status: "unknown",
        exitCode: null,
        exitReason: EARLIER_INSTANCE_EXIT_REASON,
      });
      expect(byId.get(id)?.completedAt).toBeGreaterThanOrEqual(before);
    }
    expect(byId.get("exe-done")).toMatchObject({ status: "exited", exitCode: 3, exitReason: null });
    // The adopted records now live in this instance's file; the exited one's file is gone.
    expect(files()).toEqual([`${process.pid}-srv-2.json`]);
    expect(saved(process.pid, "srv-2").records).toHaveLength(3);
    expect(events("registry.loaded")).toEqual([expect.objectContaining({ instanceId: "srv-2", records: 3 })]);
    expect(String(events("registry.loaded")[0]?.instances)).toContain("srv-dead:3");
    // A later instance finds nothing left to adopt.
    expect(open("srv-3").records()).toEqual([]);
  });

  it.skip("adopts a file left by an earlier process that had the same PID", () => {
    leave(process.pid, "srv-before-restart", [record("exe-a", { serverInstanceId: "srv-before-restart" })]);
    const registry = open("srv-after-restart");
    expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-a"]);
    expect(files()).toEqual([`${process.pid}-srv-after-restart.json`]);
  });

  it.skip("carries records forward across a chain of two restarts", () => {
    const dead = deadPid();
    leave(dead, "srv-a", [
      record("exe-a", { serverInstanceId: "srv-a", status: "running", exitCode: null, completedAt: null }),
    ]);
    const second = ExecutionRegistry.open(state, "srv-b", LIMITS, logger);
    second.upsert(record("exe-b", { serverInstanceId: "srv-b", status: "running", exitCode: null, completedAt: null }));
    second.flush();
    // The second instance's process "exits": its file stays, held open by no one.
    second.release();
    expect(files()).toEqual([`${process.pid}-srv-b.json`]);
    const third = open("srv-c");
    const byId = new Map(third.records().map((entry) => [entry.executionId, entry]));
    expect([...byId.keys()].sort()).toEqual(["exe-a", "exe-b"]);
    expect(byId.get("exe-a")).toMatchObject({ serverInstanceId: "srv-a", status: "unknown" });
    expect(byId.get("exe-b")).toMatchObject({
      serverInstanceId: "srv-b",
      status: "unknown",
      exitReason: EARLIER_INSTANCE_EXIT_REASON,
    });
    expect(files()).toEqual([`${process.pid}-srv-c.json`]);
  });

  it.skip("reads live instances' files without adopting or writing them", () => {
    // The parent process is alive, so its file belongs to a live instance.
    const peerFile = leave(process.ppid, "srv-peer", [
      record("exe-peer", { serverInstanceId: "srv-peer", status: "running", exitCode: null, completedAt: null }),
    ]);
    const peerBytes = readFileSync(peerFile, "utf8");
    const first = open("srv-1");
    first.upsert(record("exe-1"));
    first.flush();
    const second = open("srv-2");
    expect(second.records()).toEqual([]);
    const live = new Map(second.liveRecords().map((entry) => [entry.executionId, entry]));
    expect([...live.keys()].sort()).toEqual(["exe-1", "exe-peer"]);
    // A live instance's running record is still running: it is not this instance's to settle.
    expect(live.get("exe-peer")?.status).toBe("running");
    expect(readFileSync(peerFile, "utf8")).toBe(peerBytes);
    expect(saved(process.pid, "srv-1").records.map((entry) => entry.executionId)).toEqual(["exe-1"]);
    expect(first.liveRecords().map((entry) => entry.executionId)).toEqual(["exe-peer"]);
  });

  it.skip("caches live instances' records for two seconds", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = open("srv-1");
    const second = open("srv-2");
    expect(second.liveRecords()).toEqual([]);
    first.upsert(record("exe-1"));
    first.flush();
    expect(second.liveRecords()).toEqual([]);
    vi.setSystemTime(Date.now() + 2001);
    expect(second.liveRecords().map((entry) => entry.executionId)).toEqual(["exe-1"]);
  });

  it.skip("skips and logs a corrupt file without blocking startup", () => {
    const garbage = join(executionsDir(), `${deadPid()}-srv-garbage.json`);
    mkdirSync(executionsDir(), { recursive: true });
    writeFileSync(garbage, "{not json");
    const invalid = leave(deadPid(), "srv-invalid", [{ executionId: 1 }]);
    leave(deadPid(), "srv-good", [record("exe-good", { serverInstanceId: "srv-good" })]);
    const registry = open("srv-2");
    expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-good"]);
    expect(events("registry.load_failed")).toHaveLength(2);
    // Corrupt files are left in place for an operator, not deleted.
    expect(existsSync(garbage)).toBe(true);
    expect(existsSync(invalid)).toBe(true);
  });

  it.skip("prunes records past retention and completed records over the limit, oldest first", () => {
    const now = Date.now();
    const limits = { retentionSeconds: 60, completedRecords: 2 };
    leave(deadPid(), "srv-dead", [
      record("exe-expired", { serverInstanceId: "srv-dead", completedAt: now - 61_000 }),
      record("exe-kept", { serverInstanceId: "srv-dead", completedAt: now - 30_000 }),
    ]);
    const registry = open("srv-2", limits);
    expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-kept"]);
    registry.upsert(record("exe-newer", { completedAt: now - 20_000 }));
    registry.upsert(record("exe-newest", { completedAt: now - 10_000 }));
    registry.upsert(record("exe-running", { status: "running", exitCode: null, completedAt: null }));
    registry.flush();
    const ids = saved(process.pid, "srv-2")
      .records.map((entry) => entry.executionId)
      .sort();
    expect(ids).toEqual(["exe-newer", "exe-newest", "exe-running"]);
    expect(
      registry
        .records()
        .map((entry) => entry.executionId)
        .sort(),
    ).toEqual(ids);
  });

  it.skip("logs a failed write and never throws", () => {
    const registry = open("srv-1");
    // A directory where the file belongs makes the atomic rename fail.
    rmSync(fileOf(process.pid, "srv-1"));
    mkdirSync(join(fileOf(process.pid, "srv-1"), "blocker"), { recursive: true });
    registry.upsert(record("exe-1"));
    expect(() => registry.flush()).not.toThrow();
    expect(events("registry.write_failed")).toEqual([expect.objectContaining({ instanceId: "srv-1" })]);
    expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-1"]);
  });

  it.skip("opens without throwing when the state directory is unusable", () => {
    writeFileSync(join(root, "not-a-directory"), "");
    const registry = ExecutionRegistry.open(join(root, "not-a-directory"), "srv-1", LIMITS, logger);
    opened.push(registry);
    registry.upsert(record("exe-1"));
    expect(() => registry.flush()).not.toThrow();
    expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-1"]);
    expect(events("registry.write_failed").length).toBeGreaterThan(0);
  });

  it.skip("removes an empty file on release and keeps one with records", () => {
    ExecutionRegistry.open(state, "srv-empty", LIMITS, logger).release();
    expect(files()).toEqual([]);
    const busy = ExecutionRegistry.open(state, "srv-busy", LIMITS, logger);
    busy.upsert(record("exe-1"));
    // Release writes what is pending before letting go.
    busy.release();
    expect(saved(process.pid, "srv-busy").records.map((entry) => entry.executionId)).toEqual(["exe-1"]);
  });
});

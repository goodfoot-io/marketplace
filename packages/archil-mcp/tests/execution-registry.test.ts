import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename as basenameOf, join } from "node:path";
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

function open(instanceId: string, limits: RegistryLimits = LIMITS, procRoot?: string): ExecutionRegistry {
  const registry = ExecutionRegistry.open(state, instanceId, limits, logger, procRoot);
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

/**
 * A process start time as `/proc` reports it, field 22 of its stat line.
 *
 * @param pid - Process to ask about
 * @returns The start time in clock ticks since boot
 */
function startOf(pid: number): string {
  return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[19] ?? "";
}

/**
 * Build a procfs stand-in whose `self` names `selfPid` and whose stat lines give each listed process a start time.
 *
 * @param selfPid - The PID `self` points at
 * @param starts - Start time to report per PID
 * @returns Path of the stand-in root
 */
function fakeProc(selfPid: number, starts: Record<number, string>): string {
  const proc = join(root, `proc-${selfPid}`);
  mkdirSync(proc, { recursive: true });
  symlinkSync(String(selfPid), join(proc, "self"));
  for (const [pid, start] of Object.entries(starts)) {
    mkdirSync(join(proc, pid));
    // Field 22 is the start time; fields 3 onward follow the parenthesized name.
    const fields = Array.from({ length: 50 }, (_, index) => (index === 19 ? start : index === 0 ? "S" : "0"));
    writeFileSync(join(proc, pid, "stat"), `${pid} (sleep) ${fields.join(" ")}\n`);
  }
  return proc;
}

/**
 * Leave a registry file that records the start time of the process that wrote it.
 *
 * @param name - File name inside the registry directory
 * @param pid - Owner PID the content records
 * @param processStart - Start time the content records
 * @param records - Records to store
 * @returns Path of the file
 */
function leaveStarted(name: string, pid: number, processStart: string, records: unknown[]): string {
  mkdirSync(executionsDir(), { recursive: true });
  const file = join(executionsDir(), name);
  writeFileSync(file, JSON.stringify({ instanceId: name, pid, processStart, records }));
  return file;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 150));
}

function events(name: string): Record<string, unknown>[] {
  return logger.events.filter((event) => event.name === name).map((event) => ({ ...event.fields }));
}

describe("ExecutionRegistry", () => {
  it("writes its own owner-only file atomically and coalesces upserts into one later write", async () => {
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
    expect(saved(process.pid, "srv-1")).toEqual({
      instanceId: "srv-1",
      pid: process.pid,
      processStart: expect.any(String),
      records: [finished, other],
    });
    // An upsert that changes no field writes nothing: the file is not replaced.
    const inode = statSync(fileOf(process.pid, "srv-1")).ino;
    registry.upsert({ ...finished });
    await settle();
    expect(statSync(fileOf(process.pid, "srv-1")).ino).toBe(inode);
    expect(files().filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("flush writes pending changes synchronously", () => {
    const registry = open("srv-1");
    registry.upsert(record("exe-1"));
    registry.flush();
    expect(saved(process.pid, "srv-1").records.map((entry) => entry.executionId)).toEqual(["exe-1"]);
  });

  it("persists exactly the allow-listed fields, whatever the caller passes", () => {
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

  it("adopts an exited instance's file, turning interrupted records unknown", () => {
    const dead = deadPid();
    const before = Date.now();
    leave(dead, "srv-dead", [
      record("exe-run", {
        serverInstanceId: "srv-dead",
        status: "running",
        exitCode: null,
        exitedAt: null,
        completedAt: null,
        durability: "pending",
      }),
      record("exe-start", {
        serverInstanceId: "srv-dead",
        status: "starting",
        durability: "pending",
        exitCode: null,
        startedAt: null,
        exitedAt: null,
        completedAt: null,
      }),
      record("exe-done", { serverInstanceId: "srv-dead", exitCode: 3 }),
      // Exited, but its cleanup and durability were still pending when its instance ended.
      record("exe-pending", { serverInstanceId: "srv-dead", durability: "pending", completedAt: null }),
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
    // Nothing will confirm what an ended instance left pending, and every adopted record can be pruned.
    for (const id of ["exe-run", "exe-start", "exe-pending"]) expect(byId.get(id)?.durability).toBe("unverified");
    expect(byId.get("exe-pending")).toMatchObject({ status: "exited", completedAt: expect.any(Number) });
    expect(byId.get("exe-pending")?.completedAt).toBeGreaterThanOrEqual(before);
    // The adopted records now live in this instance's file; the exited one's file is gone.
    expect(files()).toEqual([`${process.pid}-srv-2.json`]);
    expect(saved(process.pid, "srv-2").records).toHaveLength(4);
    expect(events("registry.loaded")).toEqual([expect.objectContaining({ instanceId: "srv-2", records: 4 })]);
    expect(String(events("registry.loaded")[0]?.instances)).toContain("srv-dead:4");
    // A later instance finds nothing left to adopt.
    expect(open("srv-3").records()).toEqual([]);
  });

  it("adopts a file left by an earlier process that had the same PID", () => {
    leave(process.pid, "srv-before-restart", [record("exe-a", { serverInstanceId: "srv-before-restart" })]);
    const registry = open("srv-after-restart");
    expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-a"]);
    expect(files()).toEqual([`${process.pid}-srv-after-restart.json`]);
  });

  it("carries records forward across a chain of two restarts", () => {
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

  it("reads live instances' files without adopting or writing them", () => {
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

  it("adopts an instance that exits while this one runs, on its next read of other instances' files", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = ExecutionRegistry.open(state, "srv-1", LIMITS, logger);
    first.upsert(record("exe-1", { serverInstanceId: "srv-1", label: "job" }));
    first.flush();
    const second = open("srv-2");
    expect(second.liveRecords().map((entry) => entry.executionId)).toEqual(["exe-1"]);
    // The first instance shuts down after the second has started, as on a reconnect.
    first.release();
    vi.setSystemTime(Date.now() + 2001);
    expect(second.liveRecords()).toEqual([]);
    expect(second.records()).toEqual([expect.objectContaining({ executionId: "exe-1", label: "job" })]);
    expect(files()).toEqual([`${process.pid}-srv-2.json`]);
    expect(events("registry.adopted")).toEqual([{ instanceId: "srv-2", files: 1, records: 1 }]);
  });

  it("adopts the file of an instance whose PID another process now has, and keeps one whose process is its own", async () => {
    const stranger = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const strangerPid = stranger.pid ?? 0;
      mkdirSync(executionsDir(), { recursive: true });
      // The stranger started after the instance that wrote this file: its start time differs.
      writeFileSync(
        fileOf(strangerPid, "srv-gone"),
        JSON.stringify({
          instanceId: "srv-gone",
          pid: strangerPid,
          processStart: "1",
          records: [record("exe-gone", { serverInstanceId: "srv-gone" })],
        }),
      );
      const parentStart = readFileSync(`/proc/${process.ppid}/stat`, "utf8").split(") ")[1]?.split(" ")[19];
      writeFileSync(
        fileOf(process.ppid, "srv-peer"),
        JSON.stringify({
          instanceId: "srv-peer",
          pid: process.ppid,
          processStart: parentStart,
          records: [record("exe-peer", { serverInstanceId: "srv-peer" })],
        }),
      );
      const registry = open("srv-2");
      expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-gone"]);
      expect(registry.liveRecords().map((entry) => entry.executionId)).toEqual(["exe-peer"]);
      // Its own file records this process's start, for the instances that come after it.
      expect(saved(process.pid, "srv-2")).toMatchObject({
        processStart: readFileSync("/proc/self/stat", "utf8").split(") ")[1]?.split(" ")[19],
      });
    } finally {
      stranger.kill();
    }
  });

  it("keeps a live instance's file when /proc belongs to another PID namespace, whatever start time it shows", () => {
    const stranger = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const strangerPid = stranger.pid ?? 0;
      leaveStarted(`${strangerPid}-srv-peer.json`, strangerPid, "1", [
        record("exe-peer", { serverInstanceId: "srv-peer" }),
      ]);
      // This procfs is not this process's: its `self` is another PID, so its start times describe other processes.
      const foreign = fakeProc(process.pid + 100_000, { [strangerPid]: "999" });
      const registry = open("srv-2", LIMITS, foreign);
      expect(registry.records()).toEqual([]);
      expect(registry.liveRecords().map((entry) => entry.executionId)).toEqual(["exe-peer"]);
      expect(existsSync(fileOf(strangerPid, "srv-peer"))).toBe(true);
      // Nor does it record a start time read from such a procfs.
      expect(saved(process.pid, "srv-2")).toMatchObject({ processStart: null });
    } finally {
      stranger.kill();
    }
  });

  it("trusts a procfs whose self is this process, wherever it is mounted", () => {
    const stranger = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const strangerPid = stranger.pid ?? 0;
      leaveStarted(`${strangerPid}-srv-gone.json`, strangerPid, "1", [
        record("exe-gone", { serverInstanceId: "srv-gone" }),
      ]);
      const own = fakeProc(process.pid, { [process.pid]: "555", [strangerPid]: "999" });
      const registry = open("srv-2", LIMITS, own);
      expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-gone"]);
      expect(saved(process.pid, "srv-2")).toMatchObject({ processStart: "555" });
    } finally {
      stranger.kill();
    }
  });

  it("leaves a live claimer's claim alone, and takes over one whose claimer's PID was reused", () => {
    const stranger = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const strangerPid = stranger.pid ?? 0;
      const dead = deadPid();
      // A claim keeps the original owner's content, start time included; the claimer's start is in its name.
      const held = leaveStarted(
        `${process.ppid}-srv-claimer.from-${startOf(process.ppid)}.${dead}-srv-old.json`,
        dead,
        "1",
        [record("exe-held", { serverInstanceId: "srv-old" })],
      );
      leaveStarted(`${strangerPid}-srv-crashed.from-1.${dead}-srv-older.json`, dead, "1", [
        record("exe-orphan", { serverInstanceId: "srv-older" }),
      ]);
      const registry = open("srv-2");
      expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-orphan"]);
      expect(existsSync(held)).toBe(true);
      expect(files()).toEqual([basenameOf(held), `${process.pid}-srv-2.json`].sort());
    } finally {
      stranger.kill();
    }
  });

  it("names its claim with its own start time, so the claim stays live while it holds it", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const registry = open("srv-2");
    // A directory where its own file belongs makes the write after the claim fail, leaving the claim on disk.
    rmSync(fileOf(process.pid, "srv-2"));
    mkdirSync(join(fileOf(process.pid, "srv-2"), "blocker"), { recursive: true });
    const dead = deadPid();
    leave(dead, "srv-dead", [record("exe-a", { serverInstanceId: "srv-dead" })]);
    vi.setSystemTime(Date.now() + 2001);
    registry.liveRecords();
    expect(files()).toContain(`${process.pid}-srv-2.from-${startOf(process.pid)}.${dead}-srv-dead.json`);
  });

  it("retries a file it could not read for a passing reason, and logs it once", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const blocked = leave(deadPid(), "srv-blocked", [record("exe-blocked", { serverInstanceId: "srv-blocked" })]);
    chmodSync(blocked, 0o000);
    const registry = open("srv-2");
    expect(registry.records()).toEqual([]);
    vi.setSystemTime(Date.now() + 2001);
    registry.liveRecords();
    expect(events("registry.load_failed")).toHaveLength(1);
    chmodSync(blocked, 0o600);
    vi.setSystemTime(Date.now() + 2001);
    registry.liveRecords();
    expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-blocked"]);
    expect(existsSync(blocked)).toBe(false);
  });

  it("never retries a corrupt file", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const garbage = join(executionsDir(), `${deadPid()}-srv-garbage.json`);
    mkdirSync(executionsDir(), { recursive: true });
    writeFileSync(garbage, "{not json");
    const registry = open("srv-2");
    vi.setSystemTime(Date.now() + 2001);
    registry.liveRecords();
    expect(events("registry.load_failed")).toHaveLength(1);
    expect(existsSync(garbage)).toBe(true);
  });

  it("caches live instances' records for two seconds", () => {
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

  it("skips and logs a corrupt file without blocking startup", () => {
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

  it("prunes records past retention and completed records over the limit, oldest first", () => {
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

  it("logs a failed write and never throws", () => {
    const registry = open("srv-1");
    // A directory where the file belongs makes the atomic rename fail.
    rmSync(fileOf(process.pid, "srv-1"));
    mkdirSync(join(fileOf(process.pid, "srv-1"), "blocker"), { recursive: true });
    registry.upsert(record("exe-1"));
    expect(() => registry.flush()).not.toThrow();
    expect(events("registry.write_failed")).toEqual([expect.objectContaining({ instanceId: "srv-1" })]);
    expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-1"]);
  });

  it("opens without throwing when the state directory is unusable", () => {
    writeFileSync(join(root, "not-a-directory"), "");
    const registry = ExecutionRegistry.open(join(root, "not-a-directory"), "srv-1", LIMITS, logger);
    opened.push(registry);
    registry.upsert(record("exe-1"));
    expect(() => registry.flush()).not.toThrow();
    expect(registry.records().map((entry) => entry.executionId)).toEqual(["exe-1"]);
    expect(events("registry.write_failed").length).toBeGreaterThan(0);
  });

  it("removes an empty file on release and keeps one with records", () => {
    ExecutionRegistry.open(state, "srv-empty", LIMITS, logger).release();
    expect(files()).toEqual([]);
    const busy = ExecutionRegistry.open(state, "srv-busy", LIMITS, logger);
    busy.upsert(record("exe-1"));
    // Release writes what is pending before letting go.
    busy.release();
    expect(saved(process.pid, "srv-busy").records.map((entry) => entry.executionId)).toEqual(["exe-1"]);
  });
});

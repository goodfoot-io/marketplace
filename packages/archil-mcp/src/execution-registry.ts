/**
 * Persisted execution registry (plan: execution handles, section 5).
 *
 * Each server instance keeps one registry file in the state directory,
 * `executions/<pid>-<instanceId>.json`, replaced atomically whenever a record
 * changes. A record carries only identities, the label, statuses, the exit
 * code and timestamps — never command text, a command summary, the working
 * directory, environment values, input or output. A starting instance adopts
 * the files of instances whose process has exited, claiming each with an
 * atomic rename as the ownership store claims ledgers, so records carry
 * forward across any chain of restarts; a record such a file still shows as
 * starting or running becomes `unknown`. It adopts again whenever it reads
 * other instances' files, so an instance that exits while this one runs, as
 * on a reconnect during the old server's shutdown grace, is adopted too.
 * Files of other live instances are only ever read. An instance counts as
 * live while its process runs and, where `/proc` tells, still has the start
 * time its file records, so a PID reused by another process does not keep a
 * file live. Every registry failure is logged and swallowed: the registry
 * never changes a live execution's outcome.
 *
 * @summary Per-instance atomic execution registry with adopt-by-rename across restarts and read-only peer files
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "./errors.js";
import type { ExecutionStatus, StopReason } from "./execution-manager.js";
import type { Logger } from "./logging.js";

/** The only exit reason a persisted record may carry: the one adoption sets. */
export const EARLIER_INSTANCE_EXIT_REASON = "The server instance ended while it was running.";

/** Durability of an execution's output commit, without its free-text detail. */
export type PersistedDurability = "pending" | "confirmed" | "notApplicable" | "unverified" | "failed";

/**
 * One execution as the registry persists it. The field set is an allow-list:
 * `upsert()` copies exactly these keys, so nothing else an execution holds can
 * reach the state directory. Timestamps are epoch milliseconds, as on the
 * in-memory execution record.
 */
export interface PersistedExecution {
  executionId: string;
  serverInstanceId: string;
  label: string | null;
  operationId: string;
  route: "serverless" | "dedicated";
  status: ExecutionStatus;
  exitCode: number | null;
  /** Only the fixed adoption text is ever persisted; live exit reasons may hold provider text. */
  exitReason: typeof EARLIER_INSTANCE_EXIT_REASON | null;
  stopReason: StopReason | null;
  durability: PersistedDurability;
  createdAt: number;
  startedAt: number | null;
  exitedAt: number | null;
  completedAt: number | null;
  deadlineAt: number;
  lastContactAt: number | null;
}

/** The retention limits the registry prunes by, as configured for in-memory records. */
export interface RegistryLimits {
  retentionSeconds: number;
  completedRecords: number;
}

const DIRECTORY = "executions";
/** A registry file: `<pid>-<instanceId>.json`, or `<pid>-<instanceId>.from-….json` while it adopts another. */
const FILE_NAME = /^(\d+)-[^/]+\.json$/u;
const CLAIM_MARK = ".from-";
/** Upserts within this window after a write share the next one. */
const WRITE_INTERVAL_MS = 100;
/** How long another live instance's records are served from the last read. */
const LIVE_CACHE_MS = 2000;
const STATUSES: ReadonlySet<unknown> = new Set<ExecutionStatus>([
  "starting",
  "running",
  "exited",
  "failedToStart",
  "unknown",
]);
const STOP_REASONS: ReadonlySet<unknown> = new Set<StopReason>(["user", "timeout", "shutdown", "interrupted"]);
const DURABILITIES: ReadonlySet<unknown> = new Set<PersistedDurability>([
  "pending",
  "confirmed",
  "notApplicable",
  "unverified",
  "failed",
]);
/**
 * File names of the registries open in this process. A file named by this
 * process's PID but missing here was left by an earlier process that had the
 * same PID, as happens when a container restarts its server — the rule
 * `abandonedLedgers()` applies to ownership ledgers.
 */
const OPEN_IN_THIS_PROCESS = new Set<string>();
/** This process's start time as `/proc` reports it, recorded in its files; null where there is no `/proc`. */
const OWN_START = processStart(process.pid);

export class ExecutionRegistry {
  private readonly entries = new Map<string, PersistedExecution>();
  private dirty = false;
  private released = false;
  private lastWriteAt = 0;
  private cancelPending: (() => void) | undefined;
  private liveCache: { readAt: number; records: PersistedExecution[] } | undefined;
  /** Leftover files already found unreadable, so each is logged once. */
  private readonly unreadable = new Set<string>();

  private constructor(
    private readonly directory: string,
    private readonly file: string,
    private readonly instanceId: string,
    private readonly limits: RegistryLimits,
    private readonly logger: Logger,
  ) {}

  /**
   * Open this instance's registry file, adopting the files of instances that
   * have exited. Never throws: failures are logged and the registry keeps
   * working in memory.
   *
   * @param stateDir - State directory; the registry lives in its `executions` subdirectory
   * @param instanceId - This server instance's ID, used with its PID to name its file
   * @param limits - Retention by age and by count of completed records
   * @param logger - Receives `registry.loaded`, `registry.load_failed` and `registry.write_failed`
   * @returns The registry holding this instance's and every adopted record
   */
  static open(stateDir: string, instanceId: string, limits: RegistryLimits, logger: Logger): ExecutionRegistry {
    const directory = join(stateDir, DIRECTORY);
    const ownName = `${process.pid}-${instanceId}`;
    const registry = new ExecutionRegistry(directory, join(directory, `${ownName}.json`), instanceId, limits, logger);
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      registry.dirty = true;
      registry.writeFailed(error);
      return registry;
    }
    // Held open even if the first write fails, so a later successful write is never mistaken for a leftover.
    OPEN_IN_THIS_PROCESS.add(registry.file);
    // Without its own file the registry could not keep what it adopts, so it adopts nothing.
    if (!registry.write()) return registry;
    const adoptedFiles = registry.adoptAbandoned();
    const counts = new Map<string, number>();
    for (const entry of registry.entries.values())
      counts.set(entry.serverInstanceId, (counts.get(entry.serverInstanceId) ?? 0) + 1);
    logger.event("registry.loaded", {
      instanceId,
      files: adoptedFiles,
      records: registry.entries.size,
      instances: [...counts].map(([owner, count]) => `${owner}:${count}`).join(","),
    });
    return registry;
  }

  /**
   * Record an execution's current state. Only allow-listed fields are kept;
   * an unchanged record schedules nothing, and changes are coalesced into one
   * write per tick, at most one per 100 ms.
   *
   * @param record - The execution's state; extra properties are ignored
   */
  upsert(record: PersistedExecution): void {
    if (this.released) return;
    const next = allowListed(record);
    const previous = this.entries.get(next.executionId);
    if (previous !== undefined && sameRecord(previous, next)) return;
    this.entries.set(next.executionId, next);
    this.schedule();
  }

  /** Write any pending change now, synchronously. */
  flush(): void {
    this.cancelPending?.();
    this.cancelPending = undefined;
    if (!this.dirty) return;
    this.prune(Date.now());
    this.write();
  }

  /**
   * Flush and stop using the file. An empty registry file is removed; one with
   * records stays for the next instance to adopt once this process exits.
   */
  release(): void {
    if (this.released) return;
    this.flush();
    this.released = true;
    OPEN_IN_THIS_PROCESS.delete(this.file);
    if (this.entries.size > 0) return;
    try {
      rmSync(this.file, { force: true });
    } catch (error) {
      this.writeFailed(error);
    }
  }

  /**
   * This instance's records, including adopted ones, after retention pruning.
   *
   * @returns Copies of the records
   */
  records(): PersistedExecution[] {
    if (this.prune(Date.now())) this.schedule();
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }

  /**
   * Records in the files of other live instances, read-only and cached for two seconds.
   *
   * @returns Copies of the records; unreadable files are skipped
   */
  liveRecords(): PersistedExecution[] {
    const now = Date.now();
    if (this.liveCache === undefined || now - this.liveCache.readAt >= LIVE_CACHE_MS) {
      // An instance that has exited since the last read is adopted now, before the live files are read.
      if (!this.released && this.lastWriteAt > 0) {
        const before = this.entries.size;
        const files = this.adoptAbandoned();
        if (files > 0)
          this.logger.event("registry.adopted", {
            instanceId: this.instanceId,
            files,
            records: this.entries.size - before,
          });
      }
      const records: PersistedExecution[] = [];
      for (const name of this.fileNames()) {
        const path = join(this.directory, name);
        // A claim file's records are about to land in its claimant's own file.
        if (path === this.file || name.includes(CLAIM_MARK) || !fileLive(this.directory, name)) continue;
        try {
          records.push(...loadRecords(path));
        } catch (error) {
          if (!isCode(error, "ENOENT")) this.loadFailed(name, error);
        }
      }
      this.liveCache = { readAt: now, records };
    }
    return this.liveCache.records.map((entry) => ({ ...entry }));
  }

  /**
   * Adopt every readable file left by an exited instance; an unreadable one is logged once and left in place.
   *
   * @returns How many files were adopted
   */
  private adoptAbandoned(): number {
    const ownName = `${process.pid}-${this.instanceId}`;
    let count = 0;
    for (const name of this.abandonedFiles()) {
      if (this.unreadable.has(name)) continue;
      // Read before it is claimed, so a corrupt file is skipped untouched.
      if (!this.readable(name)) {
        this.unreadable.add(name);
        continue;
      }
      if (this.adopt(name, join(this.directory, `${ownName}${CLAIM_MARK}${name}`))) count++;
    }
    return count;
  }

  /**
   * Claim an exited instance's file by renaming it, merge its records with
   * interrupted ones turned `unknown`, and remove the claim once this
   * instance's own file holds them.
   *
   * @param name - File name of the leftover
   * @param claimed - Path to rename it to
   * @returns True when its records were merged
   */
  private adopt(name: string, claimed: string): boolean {
    try {
      // Renaming claims the leftover: an instance starting at the same moment finds it gone and skips it.
      renameSync(join(this.directory, name), claimed);
    } catch (error) {
      if (!isCode(error, "ENOENT")) this.loadFailed(name, error);
      return false;
    }
    let adopted: PersistedExecution[];
    try {
      adopted = loadRecords(claimed);
    } catch (error) {
      // The claim stays on disk under this PID, for an instance that starts after this one exits.
      this.loadFailed(name, error);
      return false;
    }
    const now = Date.now();
    for (const entry of adopted)
      if (!this.entries.has(entry.executionId)) this.entries.set(entry.executionId, asAdopted(entry, now));
    this.prune(now);
    if (!this.write()) return true;
    try {
      rmSync(claimed, { force: true });
    } catch (error) {
      // Its records are in this instance's file; a later adopter merges the duplicate claim by ID.
      this.writeFailed(error);
    }
    return true;
  }

  /**
   * Whether a leftover can be adopted, logging it when it is corrupt.
   *
   * @param name - File name of the leftover
   * @returns True when the file holds a valid registry
   */
  private readable(name: string): boolean {
    try {
      loadRecords(join(this.directory, name));
      return true;
    } catch (error) {
      // Another starting instance claimed it a moment ago.
      if (!isCode(error, "ENOENT")) this.loadFailed(name, error);
      return false;
    }
  }

  private abandonedFiles(): string[] {
    return this.fileNames()
      .filter((name) => join(this.directory, name) !== this.file && !fileLive(this.directory, name))
      .sort();
  }

  private fileNames(): string[] {
    try {
      return readdirSync(this.directory).filter((name) => FILE_NAME.test(name));
    } catch (error) {
      this.loadFailed(DIRECTORY, error);
      return [];
    }
  }

  /**
   * Drop completed records past retention, then the oldest completed records over the count limit.
   *
   * @param now - Current time in epoch milliseconds
   * @returns True when any record was dropped
   */
  private prune(now: number): boolean {
    const before = this.entries.size;
    const cutoff = now - this.limits.retentionSeconds * 1000;
    for (const [id, entry] of this.entries)
      if (entry.completedAt !== null && entry.completedAt < cutoff) this.entries.delete(id);
    const completed = [...this.entries.values()]
      .filter((entry) => entry.completedAt !== null)
      .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0));
    for (const entry of completed.slice(0, Math.max(0, completed.length - this.limits.completedRecords)))
      this.entries.delete(entry.executionId);
    if (this.entries.size === before) return false;
    this.dirty = true;
    return true;
  }

  private schedule(): void {
    this.dirty = true;
    if (this.released || this.cancelPending !== undefined) return;
    const run = (): void => {
      this.cancelPending = undefined;
      this.flush();
    };
    const wait = this.lastWriteAt + WRITE_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      const immediate = setImmediate(run).unref();
      this.cancelPending = () => clearImmediate(immediate);
    } else {
      const timer = setTimeout(run, wait).unref();
      this.cancelPending = () => clearTimeout(timer);
    }
  }

  /**
   * Replace this instance's file with the current records, atomically.
   *
   * @returns True when the file now holds them; a failure is logged and the change stays pending
   */
  private write(): boolean {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      writeFileSync(
        temporary,
        `${JSON.stringify({ instanceId: this.instanceId, pid: process.pid, processStart: OWN_START, records: [...this.entries.values()] }, null, 2)}\n`,
        { mode: 0o600 },
      );
      renameSync(temporary, this.file);
    } catch (error) {
      this.dirty = true;
      this.writeFailed(error);
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The write failure above is already logged; a stray temporary file changes nothing it reports.
      }
      return false;
    }
    this.dirty = false;
    this.lastWriteAt = Date.now();
    return true;
  }

  private writeFailed(error: unknown): void {
    this.logger.event("registry.write_failed", { instanceId: this.instanceId, error: errorMessage(error) });
  }

  private loadFailed(name: string, error: unknown): void {
    this.logger.event("registry.load_failed", { instanceId: this.instanceId, file: name, error: errorMessage(error) });
  }
}

/**
 * Whether the instance that owns a registry file is still running. A file
 * carrying this process's PID is live only while a registry in this process
 * holds it open. Another PID counts while a process has it, unless the file
 * records a start time that `/proc` shows the process with that PID now does
 * not have: then the PID was reused, by a server or anything else, after the
 * owner exited. Without `/proc` (or without a recorded start) a reused PID
 * keeps the file live until that process exits too.
 *
 * @param directory - The registry directory
 * @param name - File name, starting with the owner's PID
 * @returns True while the owning process runs
 */
function fileLive(directory: string, name: string): boolean {
  const pid = Number(FILE_NAME.exec(name)?.[1]);
  if (pid === process.pid) return OPEN_IN_THIS_PROCESS.has(join(directory, name));
  if (!processAlive(pid)) return false;
  const recorded = recordedStart(join(directory, name));
  const current = recorded === null ? null : processStart(pid);
  return recorded === null || current === null || recorded === current;
}

/**
 * The process start time a registry file records.
 *
 * @param file - Registry file
 * @returns The recorded start, or null when the file records none or cannot be read
 */
function recordedStart(file: string): string | null {
  try {
    const parsed = parseJson(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || !("processStart" in parsed)) return null;
    return typeof parsed.processStart === "string" ? parsed.processStart : null;
  } catch {
    // Unreadable now: whoever reads it next reports why.
    return null;
  }
}

/**
 * A process's start time in clock ticks since boot, field 22 of `/proc/<pid>/stat`.
 *
 * @param pid - Process to ask about
 * @returns The start time as the kernel prints it, or null without `/proc` or such a process
 */
function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) is parenthesized and may hold spaces; fields from 3 on follow the last ')'.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isCode(error, "EPERM");
  }
}

/**
 * The records of a registry file, reduced to the allow-list.
 *
 * @param file - Registry file to read
 * @returns The file's records
 * @throws {Error} When the file cannot be read or parsed, or is not a valid registry or holds an invalid record
 */
function loadRecords(file: string): PersistedExecution[] {
  const parsed = parseJson(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("records" in parsed) || !Array.isArray(parsed.records))
    throw new Error(`${file} is not a valid execution registry.`);
  return (parsed.records as unknown[]).map((value) => {
    if (!isPersistedExecution(value)) throw new Error(`${file} contains an invalid execution record.`);
    return allowListed(value);
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Copy exactly the persisted fields, whatever else the value carries.
 *
 * @param record - An execution's state, possibly with more properties than the allow-list
 * @returns A record holding only allow-listed fields, with any other exit reason cleared
 */
function allowListed(record: PersistedExecution): PersistedExecution {
  return {
    executionId: record.executionId,
    serverInstanceId: record.serverInstanceId,
    label: record.label,
    operationId: record.operationId,
    route: record.route,
    status: record.status,
    exitCode: record.exitCode,
    exitReason: record.exitReason === EARLIER_INSTANCE_EXIT_REASON ? EARLIER_INSTANCE_EXIT_REASON : null,
    stopReason: record.stopReason,
    durability: record.durability,
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    exitedAt: record.exitedAt,
    completedAt: record.completedAt,
    deadlineAt: record.deadlineAt,
    lastContactAt: record.lastContactAt,
  };
}

function sameRecord(a: PersistedExecution, b: PersistedExecution): boolean {
  return (Object.keys(a) as (keyof PersistedExecution)[]).every((key) => a[key] === b[key]);
}

/**
 * An adopted record as this instance keeps it. Nothing will change it any
 * more except its exit-status file: one its instance left starting or running
 * ended with that instance, its outcome unknown; a durability still pending
 * will never be confirmed, so it is unverified; and every record gets a
 * completion time, so retention prunes it.
 *
 * @param record - Record read from an exited instance's file
 * @param now - Adoption time, recorded as completion for retention when the record has none
 * @returns The record as adopted
 */
function asAdopted(record: PersistedExecution, now: number): PersistedExecution {
  const inFlight = record.status === "starting" || record.status === "running";
  return {
    ...record,
    ...(inFlight ? { status: "unknown" as const, exitReason: EARLIER_INSTANCE_EXIT_REASON } : {}),
    durability: record.durability === "pending" ? "unverified" : record.durability,
    completedAt: record.completedAt ?? now,
  };
}

function isPersistedExecution(value: unknown): value is PersistedExecution {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.executionId === "string" &&
    typeof record.serverInstanceId === "string" &&
    (record.label === null || typeof record.label === "string") &&
    typeof record.operationId === "string" &&
    (record.route === "serverless" || record.route === "dedicated") &&
    STATUSES.has(record.status) &&
    nullableNumber(record.exitCode) &&
    (record.exitReason === null || record.exitReason === EARLIER_INSTANCE_EXIT_REASON) &&
    (record.stopReason === null || STOP_REASONS.has(record.stopReason)) &&
    DURABILITIES.has(record.durability) &&
    typeof record.createdAt === "number" &&
    nullableNumber(record.startedAt) &&
    nullableNumber(record.exitedAt) &&
    nullableNumber(record.completedAt) &&
    typeof record.deadlineAt === "number" &&
    nullableNumber(record.lastContactAt)
  );
}

function nullableNumber(value: unknown): boolean {
  return value === null || typeof value === "number";
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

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
 * starting or running becomes `unknown`. Files of other live instances are
 * only ever read. Every registry failure is logged and swallowed: the
 * registry never changes a live execution's outcome.
 *
 * @summary Per-instance atomic execution registry with adopt-by-rename across restarts and read-only peer files
 */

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

export class ExecutionRegistry {
  private constructor() {}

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
   * @throws {Error} Until implemented
   */
  static open(stateDir: string, instanceId: string, limits: RegistryLimits, logger: Logger): ExecutionRegistry {
    void stateDir;
    void instanceId;
    void limits;
    void logger;
    throw new Error("Not Implemented");
  }

  /**
   * Record an execution's current state. Only allow-listed fields are kept;
   * an unchanged record schedules nothing, and changes are coalesced into one
   * write per tick, at most one per 100 ms.
   *
   * @param record - The execution's state; extra properties are ignored
   * @throws {Error} Until implemented
   */
  upsert(record: PersistedExecution): void {
    void record;
    throw new Error("Not Implemented");
  }

  /**
   * Write any pending change now, synchronously.
   *
   * @throws {Error} Until implemented
   */
  flush(): void {
    throw new Error("Not Implemented");
  }

  /**
   * Flush and stop using the file. An empty registry file is removed; one with
   * records stays for the next instance to adopt once this process exits.
   *
   * @throws {Error} Until implemented
   */
  release(): void {
    throw new Error("Not Implemented");
  }

  /**
   * This instance's records, including adopted ones, after retention pruning.
   *
   * @returns Copies of the records
   * @throws {Error} Until implemented
   */
  records(): PersistedExecution[] {
    throw new Error("Not Implemented");
  }

  /**
   * Records in the files of other live instances, read-only and cached for two seconds.
   *
   * @returns Copies of the records; unreadable files are skipped
   * @throws {Error} Until implemented
   */
  liveRecords(): PersistedExecution[] {
    throw new Error("Not Implemented");
  }
}

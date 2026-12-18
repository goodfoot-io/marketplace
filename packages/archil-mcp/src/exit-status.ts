/**
 * Exit-status files: the only evidence that settles an `unknown` execution.
 *
 * After the user's command finishes, the guest bootstrap writes
 * `"<exitCode> <endEpochSeconds>\n"` (or `"<exitCode>\n"` when the guest has
 * no clock source) to `<toolsDir>/.archil-mcp/exit/<instanceId>/<executionId>`
 * through a temporary name and a rename, so a reader sees a whole file or
 * none. The server reads it over the disk's object API without compute, so a
 * record whose stream was lost can learn how its command ended.
 *
 * @summary Exit-status file path, parser and object-API store used to settle unknown executions
 */

import { type ObjectClient, OperationBudget } from "./object-client.js";

/** Largest exit-status file accepted; a valid one is at most 17 bytes. */
export const EXIT_STATUS_MAX_BYTES = 64;

/** Default budget for one {@link ObjectExitStatusStore.read} or {@link ObjectExitStatusStore.remove}, in milliseconds. */
export const EXIT_STATUS_READ_BUDGET_MS = 2_000;

/** An exit-status file's contents as written by the bootstrap. */
export interface ParsedExitStatus {
  /** The command's exit status, 0 to 255. */
  exitCode: number;
  /** When the command ended, in epoch seconds; null when the guest had no clock source. */
  endEpochSeconds: number | null;
}

/** Evidence of how one execution ended. */
export interface ExitStatus {
  exitCode: number;
  /** When the command ended, in epoch milliseconds: the file's end time, else the object's last-modified time. */
  exitedAt: number;
}

/** Reads and removes exit-status files for one disk. */
export interface ExitStatusStore {
  /**
   * The evidence for one execution, or null when there is none: no file, or a file that is not a whole, valid record.
   * Failures to reach the disk reject.
   */
  read(instanceId: string, executionId: string): Promise<ExitStatus | null>;
  /** Delete one execution's file; succeeds when it is already gone. */
  remove(instanceId: string, executionId: string): Promise<void>;
  /** Delete every exit-status file, of any instance, last modified more than `olderThanMs` ago; resolves to the number deleted. */
  sweep(olderThanMs: number): Promise<number>;
}

/**
 * The guest path of one execution's exit-status file.
 *
 * @param toolsDir - Guest path of the tools directory
 * @param instanceId - Server instance that started the execution; names the directory
 * @param executionId - Execution whose status the file holds; names the file
 * @returns `<toolsDir>/.archil-mcp/exit/<instanceId>/<executionId>`
 * @throws {Error} When an ID is empty, `.`, `..`, or contains `/` or NUL
 */
export function exitStatusPath(toolsDir: string, instanceId: string, executionId: string): string {
  void toolsDir;
  void instanceId;
  void executionId;
  throw new Error("Not Implemented");
}

/**
 * Parse an exit-status file. Anything other than a whole record (a code of
 * 0 to 255, optionally a space and an end time, then one newline) is not
 * evidence.
 *
 * @param text - The file's contents
 * @returns The exit code and end time, or null for a truncated or malformed file
 * @throws {Error} Not Implemented (stub)
 */
export function parseExitStatus(text: string): ParsedExitStatus | null {
  void text;
  throw new Error("Not Implemented");
}

/** Options for {@link ObjectExitStatusStore}. */
export interface ObjectExitStatusStoreOptions {
  /** Budget for one read or remove, in milliseconds; defaults to {@link EXIT_STATUS_READ_BUDGET_MS}. */
  budgetMs?: number;
  /** Clock for {@link ExitStatusStore.sweep}; defaults to `Date.now`. */
  now?: () => number;
}

/** {@link ExitStatusStore} over the disk's object API. */
export class ObjectExitStatusStore implements ExitStatusStore {
  constructor(
    private readonly objects: ObjectClient,
    private readonly toolsDir: string,
    private readonly options: ObjectExitStatusStoreOptions = {},
  ) {}

  /**
   * Read one execution's file.
   *
   * @param instanceId - Server instance that started the execution; names the directory
   * @param executionId - Execution whose status the file holds; names the file
   * @returns The evidence, or null when the file is missing, too large or malformed
   * @throws {DomainError} When the disk cannot be read within the budget
   */
  async read(instanceId: string, executionId: string): Promise<ExitStatus | null> {
    void instanceId;
    void executionId;
    void this.objects;
    void this.toolsDir;
    void this.options;
    void OperationBudget;
    throw new Error("Not Implemented");
  }

  /**
   * Delete one execution's file.
   *
   * @param instanceId - Server instance that started the execution; names the directory
   * @param executionId - Execution whose status the file holds; names the file
   * @throws {DomainError} When the disk refuses the delete or the budget runs out
   */
  async remove(instanceId: string, executionId: string): Promise<void> {
    void instanceId;
    void executionId;
    throw new Error("Not Implemented");
  }

  /**
   * Delete stale files of every instance.
   *
   * @param olderThanMs - Minimum age, by last-modified time, of a deleted file
   * @returns How many files were deleted
   * @throws {DomainError} When listing or deleting fails
   */
  async sweep(olderThanMs: number): Promise<number> {
    void olderThanMs;
    throw new Error("Not Implemented");
  }
}

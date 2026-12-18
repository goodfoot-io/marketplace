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
import { resolveWorkspacePath } from "./paths.js";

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
  /**
   * Delete one execution's file; succeeds when it is already gone. Resolves to whether the disk showed a file just
   * before the delete, for the diagnostic log; the delete is sent either way, though it cannot reach a file whose
   * upload from the guest lands after it, which is left to {@link sweep}.
   */
  remove(instanceId: string, executionId: string): Promise<boolean>;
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
  return `${exitStatusRoot(toolsDir)}/${segment(instanceId)}/${segment(executionId)}`;
}

/**
 * Parse an exit-status file. Anything other than a whole record (a code of
 * 0 to 255, optionally a space and an end time, then one newline) is not
 * evidence.
 *
 * @param text - The file's contents
 * @returns The exit code and end time, or null for a truncated or malformed file
 */
export function parseExitStatus(text: string): ParsedExitStatus | null {
  const match = /^(0|[1-9][0-9]{0,2})(?: (0|[1-9][0-9]{0,11}))?\n$/u.exec(text);
  if (match === null) return null;
  const exitCode = Number(match[1]);
  if (exitCode > 255) return null;
  return { exitCode, endEpochSeconds: match[2] === undefined ? null : Number(match[2]) };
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
   * @returns The evidence, or null when the file is missing, too large or malformed, or holds no end time and the object no last-modified time
   * @throws {DomainError} When the disk cannot be read within the budget
   */
  async read(instanceId: string, executionId: string): Promise<ExitStatus | null> {
    const read = await this.objects.getBounded(this.key(instanceId, executionId), EXIT_STATUS_MAX_BYTES, this.budget());
    if (read.kind !== "ok") return null;
    const parsed = parseExitStatus(new TextDecoder("utf-8", { fatal: false }).decode(read.bytes));
    if (parsed === null) return null;
    const exitedAt =
      parsed.endEpochSeconds === null ? Date.parse(read.metadata.lastModified ?? "") : parsed.endEpochSeconds * 1000;
    return Number.isFinite(exitedAt) ? { exitCode: parsed.exitCode, exitedAt } : null;
  }

  /**
   * Delete one execution's file.
   *
   * @param instanceId - Server instance that started the execution; names the directory
   * @param executionId - Execution whose status the file holds; names the file
   * @returns False when the disk showed no file just before the delete
   * @throws {DomainError} When the disk refuses the HEAD or the delete, or the budget runs out
   */
  async remove(instanceId: string, executionId: string): Promise<boolean> {
    const key = this.key(instanceId, executionId);
    const budget = this.budget();
    // The object service answers a delete of a missing object as a success, so whether there was a file is asked
    // first. The answer only feeds the log, and the delete is sent regardless, so a HEAD that answers from a stale
    // view does not keep a file the service holds. A file the guest's upload has not yet landed is beyond any
    // delete sent now; the sweep removes it once it is old enough.
    const existed = (await this.objects.head(key, budget)) !== null;
    await this.objects.delete(key, budget);
    return existed;
  }

  /**
   * Delete stale files of every instance, abandoned temporaries included.
   * Directory markers are left alone.
   *
   * @param olderThanMs - Minimum age, by last-modified time, of a deleted file
   * @returns How many files were deleted
   * @throws {DomainError} When listing or deleting fails
   */
  async sweep(olderThanMs: number): Promise<number> {
    const cutoff = (this.options.now ?? Date.now)() - olderThanMs;
    const budget = this.objects.budget();
    const prefix = `${resolveWorkspacePath(exitStatusRoot(this.toolsDir)).key}/`;
    const stale: string[] = [];
    let continuationToken: string | null = null;
    do {
      const page = await this.objects.list({ prefix, delimiter: false, continuationToken, budget });
      for (const object of page.objects) {
        if (object.key.endsWith("/")) continue;
        const modified = Date.parse(object.lastModified ?? "");
        if (Number.isFinite(modified) && modified < cutoff) stale.push(object.key);
      }
      continuationToken = page.isTruncated ? page.nextContinuationToken : null;
    } while (continuationToken !== null);
    for (const key of stale) await this.objects.delete(key, budget);
    return stale.length;
  }

  private key(instanceId: string, executionId: string): string {
    return resolveWorkspacePath(exitStatusPath(this.toolsDir, instanceId, executionId)).key;
  }

  private budget(): OperationBudget {
    return new OperationBudget(this.options.budgetMs ?? EXIT_STATUS_READ_BUDGET_MS);
  }
}

/**
 * The directory that holds every instance's exit-status directory.
 *
 * @param toolsDir - Guest path of the tools directory
 * @returns `<toolsDir>/.archil-mcp/exit`
 */
function exitStatusRoot(toolsDir: string): string {
  return `${toolsDir.replace(/\/+$/u, "")}/.archil-mcp/exit`;
}

/**
 * An ID checked to be exactly one path segment.
 *
 * @param id - Instance or execution ID
 * @returns The ID unchanged
 * @throws {Error} When the ID is empty, `.`, `..`, or contains `/` or NUL
 */
function segment(id: string): string {
  if (id === "" || id === "." || id === ".." || id.includes("/") || id.includes("\0"))
    throw new Error(`${JSON.stringify(id)} is not a single path segment.`);
  return id;
}

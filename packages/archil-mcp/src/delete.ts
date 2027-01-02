/**
 * The bulk delete behind `delete_files`: list, delete in parallel batches,
 * then list again.
 *
 * Archil's DeleteObjects answers `Deleted` for keys it left alone (a
 * directory that still has contents, a path through a symbolic link), so its
 * answer is never taken as proof. Only a listing that no longer shows a key
 * counts it as gone. A file whose name is not valid UTF-8 never appears in a
 * listing, but the directory holding it stays listed, so it still shows up as
 * something left behind.
 *
 * Files and links go first, in small parallel batches, which Archil finishes
 * many times faster than full ones; directories follow, deepest level first.
 * Once a batch was sent, no failure is thrown away: the outcome says what is
 * gone, what is left and why the deletion stopped. Repeating a stopped call
 * continues it, because the listing then shows only what is left.
 *
 * @summary Budgeted, listing-verified bulk deletion over the object API
 */

import { DomainError, errorMessage } from "./errors.js";
import type { ObjectClient, OperationBudget } from "./object-client.js";
import type { WorkspacePath } from "./paths.js";

/** Keys per DeleteObjects request; batches this small finish far sooner in parallel than full 1,000-key ones. */
export const DELETE_BATCH_KEYS = 100;
/** DeleteObjects requests in flight at once. */
const DELETE_CONCURRENCY = 16;
/** Most list-and-delete rounds; a later one only takes keys that appeared since the earlier listing. */
const MAX_PASSES = 3;
/** Budget kept back for the listing that confirms the result, capped to a quarter of a small budget. */
const VERIFY_RESERVE_MS = 5_000;

/** One path to delete and what was found there; `kind` is null when nothing was. */
export interface DeletionTarget {
  path: WorkspacePath;
  kind: "directory" | "file" | "special" | null;
}

/** What is known about one path afterwards; `found` is a dry run's answer. */
export type TargetState = "deleted" | "absent" | "remaining" | "unverified" | "found";

/** Why a deletion ended before it had tried everything. */
export type DeletionStop = "budget" | "cancelled" | "error";

export interface DeletionOutcome {
  /** Files, symbolic links and special files gone, or found by a dry run. */
  files: number;
  /** Directories gone, or found by a dry run. */
  directories: number;
  targets: { path: string; kind: DeletionTarget["kind"]; state: TargetState }[];
  /** Keys still listed afterwards; only the first page per path once stopped. */
  remaining: string[];
  /** Keys whose delete failed, with the reason. */
  failures: Map<string, DomainError>;
  stoppedBy: DeletionStop | null;
  /** The failure behind a stop for `error`. */
  stopError: DomainError | null;
}

/** One deletion, run once. */
export class Deletion {
  private readonly attempted = new Set<string>();
  private readonly failures = new Map<string, DomainError>();
  private readonly inFlight = new Set<Promise<void>>();
  private stoppedBy: DeletionStop | null = null;
  private stopError: DomainError | null = null;
  /** Archil refused a whole request, so none of its keys can have been deleted. */
  private refused = false;

  constructor(
    private readonly objects: ObjectClient,
    private readonly budget: OperationBudget,
    private readonly signal: AbortSignal | undefined,
  ) {}

  /**
   * Count what a deletion would remove, without deleting anything.
   *
   * @param targets - Paths with what was found at each
   * @returns Counts of everything listed; partial when `stoppedBy` is set
   * @throws {DomainError} When a listing fails for another reason than the budget
   */
  async preview(targets: readonly DeletionTarget[]): Promise<DeletionOutcome> {
    let files = 0;
    let directories = 0;
    for (const target of targets) {
      if (target.kind === null) continue;
      if (target.kind !== "directory") {
        files++;
        continue;
      }
      await this.eachPage(target, (keys) => {
        const nested = keys.filter(isDirectoryKey).length;
        directories += nested;
        files += keys.length - nested;
        return Promise.resolve();
      });
    }
    return {
      files,
      directories,
      targets: targets.map(({ path, kind }) => ({
        path: path.absolute,
        kind,
        state: kind === null ? "absent" : "found",
      })),
      remaining: [],
      failures: this.failures,
      stoppedBy: this.stoppedBy,
      stopError: this.stopError,
    };
  }

  /**
   * Delete the targets and confirm the result with a fresh listing.
   *
   * @param targets - Paths with what was found at each
   * @returns What is gone, what is left and why it stopped early, if it did
   * @throws {DomainError} Only when it failed before any delete was sent, or Archil refused the very first ones outright
   */
  async run(targets: readonly DeletionTarget[]): Promise<DeletionOutcome> {
    const present = targets.filter((target) => target.kind !== null);
    let left: Verification = { keys: new Map(), unverified: new Set(), complete: true };
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      await this.pass(present);
      if (this.refused && this.stopError !== null && this.failures.size === this.attempted.size) throw this.stopError;
      left = await this.verify(present);
      // Sending a key again that Archil already took or refused changes nothing; only new arrivals are worth a pass.
      const arrived = [...left.keys.values()].some((keys) => keys.some((key) => !this.attempted.has(key)));
      if (this.stoppedBy !== null || !arrived) break;
    }
    const remaining = new Set([...left.keys.values()].flat());
    // A listing read to its end settles deletes whose own answer was lost.
    if (left.complete) for (const key of [...this.failures.keys()]) if (!remaining.has(key)) this.failures.delete(key);
    const gone = [...this.attempted].filter((key) => !remaining.has(key) && !this.failures.has(key));
    const directories = gone.filter(isDirectoryKey).length;
    return {
      files: gone.length - directories,
      directories,
      targets: targets.map((target) => ({
        path: target.path.absolute,
        kind: target.kind,
        state: stateOf(target, left),
      })),
      remaining: [...remaining],
      failures: this.failures,
      stoppedBy: this.stoppedBy,
      stopError: this.stopError,
    };
  }

  /**
   * One round: delete every listed file while the listing proceeds, then the directories level by level.
   *
   * @param targets - Paths that existed when the call began
   */
  private async pass(targets: readonly DeletionTarget[]): Promise<void> {
    const directories: string[] = [];
    let batch: string[] = [];
    const add = async (key: string): Promise<void> => {
      batch.push(key);
      if (batch.length < DELETE_BATCH_KEYS) return;
      const full = batch;
      batch = [];
      await this.send(full);
    };
    for (const target of targets) {
      if (target.kind !== "directory") {
        await add(target.path.key);
        continue;
      }
      await this.eachPage(target, async (keys) => {
        for (const key of keys) {
          if (isDirectoryKey(key)) directories.push(key);
          else await add(key);
        }
      });
    }
    await this.send(batch);
    await this.settle();
    const levels = new Map<number, string[]>();
    for (const key of directories) {
      const depth = key.split("/").length;
      const level = levels.get(depth);
      if (level === undefined) levels.set(depth, [key]);
      else level.push(key);
    }
    for (const depth of [...levels.keys()].sort((a, b) => b - a)) {
      const keys = levels.get(depth) ?? [];
      for (let start = 0; start < keys.length; start += DELETE_BATCH_KEYS)
        await this.send(keys.slice(start, start + DELETE_BATCH_KEYS));
      await this.settle();
    }
  }

  /**
   * Start one batch once a request slot is free, unless the deletion has stopped.
   *
   * @param keys - Keys to delete; none sends nothing
   */
  private async send(keys: readonly string[]): Promise<void> {
    while (this.inFlight.size >= DELETE_CONCURRENCY) await Promise.race(this.inFlight);
    if (keys.length === 0 || this.halted()) return;
    for (const key of keys) this.attempted.add(key);
    const request = this.objects
      .deleteObjects(keys, this.budget)
      .then((failures) => {
        for (const key of keys) this.failures.delete(key);
        for (const { key, error } of failures) this.failures.set(key, error);
        const unanswered = failures.find(({ error }) => error.code === "RESOURCE_UNAVAILABLE");
        // The client already resent these; more batches would only meet the same outage.
        if (unanswered !== undefined) this.stop("error", unanswered.error);
      })
      .catch((error: unknown) => {
        const refusal = asDomainError(error);
        for (const key of keys) this.failures.set(key, refusal);
        this.refused = true;
        this.stop("error", refusal);
      })
      .finally(() => this.inFlight.delete(request));
    this.inFlight.add(request);
  }

  private async settle(): Promise<void> {
    await Promise.all(this.inFlight);
  }

  /**
   * Hand every listed page of a directory to `take`, ending early once the deletion stops.
   *
   * @param target - Directory to list
   * @param take - Receives each page's keys, the directory's own marker included
   * @throws {DomainError} A listing failure, as long as no delete was sent
   */
  private async eachPage(target: DeletionTarget, take: (keys: string[]) => Promise<void>): Promise<void> {
    let continuationToken: string | null = null;
    do {
      if (this.halted()) return;
      let page: Awaited<ReturnType<ObjectClient["list"]>>;
      try {
        page = await this.objects.list({
          prefix: `${target.path.key}/`,
          delimiter: false,
          continuationToken,
          budget: this.budget,
        });
      } catch (error) {
        if (this.attempted.size === 0) throw error;
        this.stopFor(error);
        return;
      }
      await take(page.objects.map((object) => object.key));
      continuationToken = page.nextContinuationToken;
    } while (continuationToken !== null);
  }

  /**
   * List what is left of each target. After a stop only one page per target is read.
   *
   * @param targets - Paths that existed when the call began
   * @returns The keys still listed per target, and the targets no listing could answer for
   */
  private async verify(targets: readonly DeletionTarget[]): Promise<Verification> {
    const result: Verification = { keys: new Map(), unverified: new Set(), complete: this.stoppedBy === null };
    const pending = [...targets];
    const worker = async (): Promise<void> => {
      for (let target = pending.shift(); target !== undefined; target = pending.shift()) {
        const { key, absolute } = target.path;
        const directory = target.kind === "directory";
        const keys: string[] = [];
        let continuationToken: string | null = null;
        try {
          do {
            const page: Awaited<ReturnType<ObjectClient["list"]>> = await this.objects.list({
              prefix: directory ? `${key}/` : key,
              delimiter: false,
              continuationToken,
              budget: this.budget,
              // The exact key sorts before every longer one, so one entry answers for a file.
              ...(directory ? {} : { maxKeys: 1 }),
            });
            for (const object of page.objects) if (directory || object.key === key) keys.push(object.key);
            continuationToken = directory && result.complete ? page.nextContinuationToken : null;
          } while (continuationToken !== null);
        } catch (error) {
          result.complete = false;
          result.unverified.add(absolute);
          this.stopFor(error);
        }
        result.keys.set(absolute, keys);
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, targets.length) }, worker));
    return result;
  }

  /**
   * Whether nothing more may be sent, noting a cancellation or a spent budget as the reason.
   *
   * @returns True once the deletion has stopped
   */
  private halted(): boolean {
    if (this.stoppedBy !== null) return true;
    if (this.signal?.aborted === true) this.stop("cancelled");
    else if (this.budget.remainingMs() <= Math.min(VERIFY_RESERVE_MS, this.budget.totalMs / 4)) this.stop("budget");
    return this.stoppedBy !== null;
  }

  private stop(reason: DeletionStop, error: DomainError | null = null): void {
    if (this.stoppedBy !== null) return;
    this.stoppedBy = reason;
    this.stopError = error;
  }

  private stopFor(error: unknown): void {
    const failure = asDomainError(error);
    if (failure.code === "FILE_OPERATION_TIMEOUT") this.stop("budget");
    else this.stop("error", failure);
  }
}

interface Verification {
  /** Keys still listed, by the target's absolute path. */
  keys: Map<string, string[]>;
  /** Absolute paths whose listing failed. */
  unverified: Set<string>;
  /** Whether every listing was read to its end. */
  complete: boolean;
}

function stateOf(target: DeletionTarget, left: Verification): TargetState {
  if (target.kind === null) return "absent";
  if ((left.keys.get(target.path.absolute) ?? []).length > 0) return "remaining";
  return left.unverified.has(target.path.absolute) ? "unverified" : "deleted";
}

function isDirectoryKey(key: string): boolean {
  return key.endsWith("/");
}

function asDomainError(error: unknown): DomainError {
  return error instanceof DomainError ? error : new DomainError("RESOURCE_UNAVAILABLE", errorMessage(error));
}

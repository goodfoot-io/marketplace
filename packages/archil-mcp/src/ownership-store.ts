/**
 * Private local state for orphan cleanup (docs/configuration.md).
 *
 * The state directory holds a stable owner ID, used to label every sandbox
 * this server creates, and a small ledger of sandboxes it may still own. The
 * directory is locked exclusively: a second live server using it fails at
 * startup. The ledger records only identities, deadlines, lifecycle status and
 * cleanup attempts — never commands, environment values, input, output or
 * credentials — and is replaced atomically on every change.
 *
 * The ledger is bound to one cleanup target: the canonical control endpoint,
 * region and disk ID. A server started against a different target fails before
 * anything in the directory changes, because a 404 from another endpoint is
 * not evidence that a recorded sandbox was deleted.
 *
 * @summary Exclusive state directory with owner ID and atomic orphan-sandbox ledger
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export interface LedgerEntry {
  executionId: string;
  /** Provider sandbox ID once creation was accepted. */
  sandboxId: string | null;
  status: "intent" | "created" | "retiring";
  deadlineAt: string;
  cleanupAttempts: number;
  lastCleanupError: string | null;
  updatedAt: string;
}

/** The control endpoint, region and disk whose sandboxes the ledger describes. */
export interface CleanupTarget {
  controlBaseUrl: string;
  region: string;
  diskId: string;
}

export class StateLockedError extends Error {
  override readonly name = "StateLockedError";
}

/** The state directory's ledger belongs to a different cleanup target; nothing was changed. */
export class LedgerTargetMismatchError extends Error {
  override readonly name = "LedgerTargetMismatchError";

  constructor(readonly field: "disk" | "region" | "control endpoint") {
    super(
      `the requested ${field} differs from this ledger's cleanup target. The ledger was preserved. Use a separate --state-dir for this ${field}.`,
    );
  }
}

const LOCK_FILE = "lock";
const OWNER_FILE = "owner.json";
const LEDGER_FILE = "ledger.json";

export class OwnershipStore {
  private readonly ledger = new Map<string, LedgerEntry>();
  private released = false;

  private constructor(
    readonly directory: string,
    readonly ownerId: string,
    readonly target: Readonly<CleanupTarget>,
    entries: readonly LedgerEntry[],
  ) {
    for (const entry of entries) this.ledger.set(entry.executionId, entry);
  }

  /**
   * Create or open the state directory, lock it for this process and check that
   * its ledger belongs to `target`. On a mismatch the lock is released, nothing
   * is written and `LedgerTargetMismatchError` is thrown.
   *
   * @param directory - State directory, created with owner-only permissions when absent
   * @param instanceId - Identifier written into the lock file to name the holding process
   * @param target - Control endpoint, region and disk the ledger must be bound to
   * @returns A locked store with the owner ID and any persisted ledger entries loaded
   * @throws {LedgerTargetMismatchError} When the stored ledger belongs to a different cleanup target
   * @throws {Error} When the path is not a directory, the lock is held, or owner or ledger files are unreadable or invalid
   */
  static open(directory: string, instanceId: string, target: CleanupTarget): OwnershipStore {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error(`${directory} is not a directory.`);
    acquireLock(directory, instanceId);
    try {
      const ledger = loadLedger(directory);
      if (ledger !== undefined) {
        const mismatch = targetMismatch(ledger.target, target);
        if (mismatch !== undefined) throw new LedgerTargetMismatchError(mismatch);
      }
      const ownerId = loadOwner(directory);
      const bound = { controlBaseUrl: target.controlBaseUrl, region: target.region, diskId: target.diskId };
      const store = new OwnershipStore(directory, ownerId, bound, ledger?.entries ?? []);
      // A fresh directory is bound to its first target immediately, even before any entry exists.
      if (ledger === undefined) store.persist();
      return store;
    } catch (error) {
      rmSync(join(directory, LOCK_FILE), { force: true });
      throw error;
    }
  }

  entries(): LedgerEntry[] {
    return [...this.ledger.values()].map((entry) => ({ ...entry }));
  }

  recordIntent(executionId: string, deadlineAt: string): void {
    this.ledger.set(executionId, {
      executionId,
      sandboxId: null,
      status: "intent",
      deadlineAt,
      cleanupAttempts: 0,
      lastCleanupError: null,
      updatedAt: new Date().toISOString(),
    });
    this.persist();
  }

  recordSandbox(executionId: string, sandboxId: string): void {
    this.update(executionId, { sandboxId, status: "created" });
  }

  recordRetiring(executionId: string): void {
    this.update(executionId, { status: "retiring" });
  }

  recordCleanupFailure(executionId: string, reason: string): void {
    const entry = this.ledger.get(executionId);
    if (entry === undefined) return;
    this.update(executionId, { cleanupAttempts: entry.cleanupAttempts + 1, lastCleanupError: reason });
  }

  remove(executionId: string): void {
    if (this.ledger.delete(executionId)) this.persist();
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    rmSync(join(this.directory, LOCK_FILE), { force: true });
  }

  private update(executionId: string, patch: Partial<LedgerEntry>): void {
    const entry = this.ledger.get(executionId);
    if (entry === undefined) return;
    this.ledger.set(executionId, { ...entry, ...patch, updatedAt: new Date().toISOString() });
    this.persist();
  }

  private persist(): void {
    writeAtomic(
      join(this.directory, LEDGER_FILE),
      `${JSON.stringify({ target: this.target, entries: [...this.ledger.values()] }, null, 2)}\n`,
    );
  }
}

function acquireLock(directory: string, instanceId: string): void {
  const lock = join(directory, LOCK_FILE);
  const candidate = join(directory, `${LOCK_FILE}.${process.pid}.${randomBytes(4).toString("hex")}`);
  const fd = openSync(candidate, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ pid: process.pid, instanceId, lockedAt: new Date().toISOString() })}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(candidate, lock);
        return;
      } catch (error) {
        if (!isCode(error, "EEXIST")) throw error;
      }
      const holder = readLockHolder(lock);
      if (holder !== undefined && processAlive(holder))
        throw new StateLockedError(
          `${directory} is locked by another live server. Use a different --state-dir to start a second instance.`,
        );
      // The holder exited without releasing the lock: take it over. Another starting
      // server may have done the same a moment ago, so the lock is moved aside and
      // read again; a live holder found there gets its lock back.
      const aside = `${candidate}.stale`;
      try {
        renameSync(lock, aside);
      } catch (error) {
        if (isCode(error, "ENOENT")) continue;
        throw error;
      }
      const moved = readLockHolder(aside);
      if (moved !== undefined && processAlive(moved)) {
        try {
          linkSync(aside, lock);
        } catch (error) {
          if (!isCode(error, "EEXIST")) throw error;
        } finally {
          rmSync(aside, { force: true });
        }
        throw new StateLockedError(
          `${directory} is locked by another live server. Use a different --state-dir to start a second instance.`,
        );
      }
      rmSync(aside, { force: true });
    }
    throw new StateLockedError(`${directory} could not be locked.`);
  } finally {
    unlinkSync(candidate);
  }
}

function readLockHolder(lock: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lock, "utf8"));
    if (typeof parsed === "object" && parsed !== null && "pid" in parsed && typeof parsed.pid === "number")
      return parsed.pid;
    return undefined;
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function processAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isCode(error, "EPERM");
  }
}

function loadOwner(directory: string): string {
  const file = join(directory, OWNER_FILE);
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "ownerId" in parsed &&
      typeof parsed.ownerId === "string" &&
      /^own-[0-9a-f]{24}$/u.test(parsed.ownerId)
    )
      return parsed.ownerId;
    throw new Error(`${file} does not contain a valid owner ID.`);
  } catch (error) {
    if (!isCode(error, "ENOENT")) throw error;
  }
  const ownerId = `own-${randomBytes(12).toString("hex")}`;
  writeAtomic(file, `${JSON.stringify({ ownerId, createdAt: new Date().toISOString() }, null, 2)}\n`);
  return ownerId;
}

/**
 * The stored ledger, or undefined when the directory has none yet.
 *
 * @param directory - State directory containing the ledger file
 * @returns The bound cleanup target and ledger entries, or undefined when no ledger file exists
 * @throws {Error} When the file cannot be read or parsed, or is not a valid ledger or contains an invalid entry
 */
function loadLedger(directory: string): { target: CleanupTarget; entries: LedgerEntry[] } | undefined {
  const file = join(directory, LEDGER_FILE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("entries" in parsed) ||
    !Array.isArray(parsed.entries) ||
    !("target" in parsed) ||
    !isCleanupTarget(parsed.target)
  )
    throw new Error(`${file} is not a valid cleanup ledger.`);
  const entries: LedgerEntry[] = [];
  for (const value of parsed.entries as unknown[]) {
    if (!isLedgerEntry(value)) throw new Error(`${file} contains an invalid ledger entry.`);
    entries.push(value);
  }
  return { target: parsed.target, entries };
}

function isCleanupTarget(value: unknown): value is CleanupTarget {
  if (typeof value !== "object" || value === null) return false;
  const target = value as Record<string, unknown>;
  return (
    typeof target.controlBaseUrl === "string" && typeof target.region === "string" && typeof target.diskId === "string"
  );
}

function targetMismatch(
  stored: CleanupTarget,
  requested: CleanupTarget,
): LedgerTargetMismatchError["field"] | undefined {
  if (stored.diskId !== requested.diskId) return "disk";
  if (stored.region !== requested.region) return "region";
  if (stored.controlBaseUrl !== requested.controlBaseUrl) return "control endpoint";
  return undefined;
}

function isLedgerEntry(value: unknown): value is LedgerEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.executionId === "string" &&
    (entry.sandboxId === null || typeof entry.sandboxId === "string") &&
    (entry.status === "intent" || entry.status === "created" || entry.status === "retiring") &&
    typeof entry.deadlineAt === "string" &&
    typeof entry.cleanupAttempts === "number" &&
    (entry.lastCleanupError === null || typeof entry.lastCleanupError === "string") &&
    typeof entry.updatedAt === "string"
  );
}

function writeAtomic(file: string, contents: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, contents, { mode: 0o600 });
  renameSync(temporary, file);
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

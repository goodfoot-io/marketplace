/**
 * Private local state for orphan cleanup (docs/configuration.md).
 *
 * The state directory holds a stable owner ID, used to label every sandbox a
 * server using it creates, and one small ledger per running server of the
 * sandboxes it may still own. Any number of servers can share the directory:
 * each writes only its own ledger, named by its PID and instance ID, and a
 * starting server adopts the ledgers of servers that have exited, claiming
 * each with an atomic rename so only one server retries it. A ledger records
 * only identities, deadlines, lifecycle status and cleanup attempts — never
 * commands, environment values, input, output or credentials — and is replaced
 * atomically on every change.
 *
 * The directory is bound to one cleanup target: the canonical control
 * endpoint, region and disk ID. A server started against a different target
 * fails before anything in the directory changes, because a 404 from another
 * endpoint is not evidence that a recorded sandbox was deleted.
 *
 * @summary Shared state directory with owner ID, cleanup target and per-server atomic orphan-sandbox ledgers
 */

import { randomBytes } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export interface LedgerDelegation {
  clientId: string;
  inodeId: number;
}

export interface LedgerIntentOptions {
  route?: "serverless" | "dedicated";
  /** Canonical workspace paths this execution checked out. */
  checkoutPaths?: readonly string[];
  /** When release checking would stop if this server died mid-run: `deadlineAt + 60 s + 20 min`, ISO 8601. */
  releaseCheckUntil?: string;
}

/** What the release monitor persists for one execution, so a later start keeps checking it. */
export interface LedgerRelease {
  /** Client IDs evidence ties to the execution: observed delegation clients and a failed start's requester. */
  ownedClientIds: readonly string[];
  /** The ending that enrolled the execution, such as `exit` or `start_failure`. */
  releaseReason: string;
  /** When release checking stops, ISO 8601. */
  releaseCheckUntil: string;
}

export interface LedgerEntry {
  executionId: string;
  route: "serverless" | "dedicated";
  /** Provider sandbox ID once creation was accepted. */
  sandboxId: string | null;
  checkoutPaths: string[];
  /** Delegation identities recorded from the provider when available. */
  delegations: LedgerDelegation[];
  status: "intent" | "created" | "retiring";
  deadlineAt: string;
  cleanupAttempts: number;
  lastCleanupError: string | null;
  updatedAt: string;
  /** Client IDs evidence ties to the execution; absent means no evidence. */
  ownedClientIds?: string[];
  /** The ending that enrolled the execution for release checking; absent or null before one. */
  releaseReason?: string | null;
  /**
   * When release checking stops, ISO 8601. Absent or null means no deadline: a
   * later start makes a single cleanup attempt, as for a ledger written before
   * release checking existed.
   */
  releaseCheckUntil?: string | null;
}

/** The control endpoint, region and disk whose sandboxes the ledger describes. */
export interface CleanupTarget {
  controlBaseUrl: string;
  region: string;
  diskId: string;
}

/** The state directory belongs to a different cleanup target; nothing was changed. */
export class LedgerTargetMismatchError extends Error {
  override readonly name = "LedgerTargetMismatchError";

  constructor(readonly field: "disk" | "region" | "control endpoint") {
    super(
      `the requested ${field} differs from this state directory's cleanup target. Its ledgers were preserved. Use a separate --state-dir for this ${field}.`,
    );
  }
}

const OWNER_FILE = "owner.json";
const TARGET_FILE = "target.json";
const LEDGERS_DIRECTORY = "ledgers";
/** A ledger file: `<pid>-<instanceId>.json`, or `<pid>-<instanceId>.from-….json` while it adopts another. */
const LEDGER_NAME = /^(\d+)-[^/]+\.json$/u;
/**
 * File names of the ledgers stores in this process hold open. A ledger named by
 * this process's PID but missing here was left by an earlier process that had
 * the same PID, as happens when a container restarts its server.
 */
const OPEN_IN_THIS_PROCESS = new Set<string>();

export class OwnershipStore {
  private readonly ledger = new Map<string, LedgerEntry>();
  private released = false;

  private constructor(
    readonly directory: string,
    readonly ownerId: string,
    readonly target: Readonly<CleanupTarget>,
    private readonly instanceId: string,
    private readonly file: string,
  ) {}

  /**
   * Create or open the state directory, check that it is bound to `target` and
   * start this server's ledger, adopting every ledger left by a server that has
   * exited. Ledgers of live servers are left alone. On a mismatch or an
   * invalid file nothing is written and the error is thrown.
   *
   * @param directory - State directory, created with owner-only permissions when absent
   * @param instanceId - Identifier of this server, used with its PID to name its ledger
   * @param target - Control endpoint, region and disk the directory must be bound to
   * @returns A store with the owner ID and any adopted ledger entries loaded
   * @throws {LedgerTargetMismatchError} When the directory is bound to a different cleanup target
   * @throws {Error} When the path is not a directory, or owner, target or leftover ledger files are unreadable or invalid
   */
  static open(directory: string, instanceId: string, target: CleanupTarget): OwnershipStore {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error(`${directory} is not a directory.`);
    const bound = { controlBaseUrl: target.controlBaseUrl, region: target.region, diskId: target.diskId };
    const stored = loadTarget(directory) ?? bindTarget(directory, bound);
    const mismatch = targetMismatch(stored, bound);
    if (mismatch !== undefined) throw new LedgerTargetMismatchError(mismatch);
    const ownerId = loadOwner(directory);
    const ledgers = join(directory, LEDGERS_DIRECTORY);
    mkdirSync(ledgers, { recursive: true, mode: 0o700 });
    // Every leftover is read and checked before anything is claimed, so an invalid one changes nothing.
    const leftovers = abandonedLedgers(ledgers).filter((name) => {
      try {
        loadLedger(join(ledgers, name));
        return true;
      } catch (error) {
        // Another starting server claimed it a moment ago.
        if (isCode(error, "ENOENT")) return false;
        throw error;
      }
    });
    const ownName = `${process.pid}-${instanceId}`;
    const store = new OwnershipStore(directory, ownerId, bound, instanceId, join(ledgers, `${ownName}.json`));
    store.persist();
    OPEN_IN_THIS_PROCESS.add(store.file);
    for (const name of leftovers) {
      // Renaming claims the leftover: a server starting at the same moment finds it gone and skips it.
      const claimed = join(ledgers, `${ownName}.from-${name}`);
      try {
        renameSync(join(ledgers, name), claimed);
      } catch (error) {
        if (isCode(error, "ENOENT")) continue;
        throw error;
      }
      for (const entry of loadLedger(claimed)) store.ledger.set(entry.executionId, entry);
      store.persist();
      rmSync(claimed, { force: true });
    }
    return store;
  }

  entries(): LedgerEntry[] {
    return [...this.ledger.values()].map((entry) => ({ ...entry }));
  }

  recordIntent(executionId: string, deadlineAt: string, options: LedgerIntentOptions = {}): void {
    this.ledger.set(executionId, {
      executionId,
      route: options.route ?? "dedicated",
      sandboxId: null,
      checkoutPaths: [...(options.checkoutPaths ?? [])],
      delegations: [],
      status: "intent",
      deadlineAt,
      cleanupAttempts: 0,
      lastCleanupError: null,
      updatedAt: new Date().toISOString(),
      ...(options.releaseCheckUntil === undefined ? {} : { releaseCheckUntil: options.releaseCheckUntil }),
    });
    this.persist();
  }

  recordSandbox(executionId: string, sandboxId: string): void {
    this.update(executionId, { sandboxId, status: "created" });
  }

  recordDelegations(executionId: string, delegations: readonly LedgerDelegation[]): void {
    this.update(executionId, {
      delegations: delegations.map((delegation) => ({ clientId: delegation.clientId, inodeId: delegation.inodeId })),
    });
  }

  /**
   * Persist the release monitor's evidence and deadline for an execution.
   *
   * @param executionId - Execution whose entry is updated; an unknown ID is ignored
   * @param release - Owned client IDs, the enrolling ending and the checking deadline
   */
  recordRelease(executionId: string, release: LedgerRelease): void {
    this.update(executionId, {
      ownedClientIds: [...release.ownedClientIds],
      releaseReason: release.releaseReason,
      releaseCheckUntil: release.releaseCheckUntil,
    });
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

  /**
   * Stop using the ledger. An empty ledger is removed; one with entries stays,
   * so the next server to start after this process exits adopts and retries it.
   */
  release(): void {
    if (this.released) return;
    this.released = true;
    OPEN_IN_THIS_PROCESS.delete(this.file);
    if (this.ledger.size === 0) rmSync(this.file, { force: true });
  }

  private update(executionId: string, patch: Partial<LedgerEntry>): void {
    const entry = this.ledger.get(executionId);
    if (entry === undefined) return;
    this.ledger.set(executionId, { ...entry, ...patch, updatedAt: new Date().toISOString() });
    this.persist();
  }

  private persist(): void {
    writeAtomic(
      this.file,
      `${JSON.stringify({ instanceId: this.instanceId, pid: process.pid, entries: [...this.ledger.values()] }, null, 2)}\n`,
    );
  }
}

/**
 * Ledger files whose server has exited, named by the PID they start with. A
 * ledger carrying this process's PID is abandoned unless a store in this
 * process holds it open: an earlier process with the same PID left it.
 *
 * @param ledgers - The state directory's ledgers directory
 * @returns File names, sorted, of ledgers whose process is no longer running
 */
function abandonedLedgers(ledgers: string): string[] {
  return readdirSync(ledgers)
    .filter((name) => {
      const pid = LEDGER_NAME.exec(name)?.[1];
      if (pid === undefined) return false;
      if (Number(pid) === process.pid) return !OPEN_IN_THIS_PROCESS.has(join(ledgers, name));
      return !processAlive(Number(pid));
    })
    .sort();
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
 * The cleanup target the directory is bound to, or undefined when it is not bound yet.
 *
 * @param directory - State directory
 * @returns The stored target, or undefined when `target.json` does not exist
 * @throws {Error} When the file cannot be read or does not hold a valid target
 */
function loadTarget(directory: string): CleanupTarget | undefined {
  const file = join(directory, TARGET_FILE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
  const parsed = parseJson(text);
  if (!isCleanupTarget(parsed)) throw new Error(`${file} is not a valid cleanup target.`);
  return parsed;
}

/**
 * Bind a fresh directory to `target`. When another server bound it a moment
 * earlier, its binding stands and is returned.
 *
 * @param directory - State directory without a `target.json`
 * @param target - Cleanup target to bind
 * @returns The target the directory is now bound to
 * @throws {Error} When the file can be neither created nor read back
 */
function bindTarget(directory: string, target: CleanupTarget): CleanupTarget {
  if (createExclusive(join(directory, TARGET_FILE), `${JSON.stringify(target, null, 2)}\n`)) return target;
  const stored = loadTarget(directory);
  if (stored === undefined) throw new Error(`${join(directory, TARGET_FILE)} could not be created.`);
  return stored;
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
  // A server starting at the same moment may have created it first; then its ID is the directory's.
  if (createExclusive(file, `${JSON.stringify({ ownerId, createdAt: new Date().toISOString() }, null, 2)}\n`))
    return ownerId;
  return loadOwner(directory);
}

/**
 * The entries of a ledger file.
 *
 * @param file - Ledger file to read
 * @returns The ledger's entries
 * @throws {Error} When the file cannot be read or parsed, or is not a valid ledger or contains an invalid entry
 */
function loadLedger(file: string): LedgerEntry[] {
  const parsed = parseJson(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("entries" in parsed) || !Array.isArray(parsed.entries))
    throw new Error(`${file} is not a valid cleanup ledger.`);
  const entries: LedgerEntry[] = [];
  for (const value of parsed.entries as unknown[]) {
    if (!isLedgerEntry(value)) throw new Error(`${file} contains an invalid ledger entry.`);
    entries.push(value);
  }
  return entries;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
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
    (entry.route === "serverless" || entry.route === "dedicated") &&
    (entry.sandboxId === null || typeof entry.sandboxId === "string") &&
    Array.isArray(entry.checkoutPaths) &&
    entry.checkoutPaths.every((path) => typeof path === "string") &&
    Array.isArray(entry.delegations) &&
    entry.delegations.every(isLedgerDelegation) &&
    (entry.status === "intent" || entry.status === "created" || entry.status === "retiring") &&
    typeof entry.deadlineAt === "string" &&
    typeof entry.cleanupAttempts === "number" &&
    (entry.lastCleanupError === null || typeof entry.lastCleanupError === "string") &&
    typeof entry.updatedAt === "string" &&
    (entry.ownedClientIds === undefined ||
      (Array.isArray(entry.ownedClientIds) && entry.ownedClientIds.every((id) => typeof id === "string"))) &&
    optionalText(entry.releaseReason) &&
    optionalText(entry.releaseCheckUntil) &&
    (typeof entry.releaseCheckUntil !== "string" || Number.isFinite(Date.parse(entry.releaseCheckUntil)))
  );
}

/**
 * Whether an optional ledger field holds what it may: nothing, null or a string.
 *
 * @param value - The field's value as read
 * @returns True when absent, null or a string
 */
function optionalText(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isLedgerDelegation(value: unknown): value is LedgerDelegation {
  if (typeof value !== "object" || value === null) return false;
  const delegation = value as Record<string, unknown>;
  return typeof delegation.clientId === "string" && typeof delegation.inodeId === "number";
}

/**
 * Create `file` with `contents` only if it does not exist, never exposing a partly written file.
 *
 * @param file - Path to create
 * @param contents - Complete contents
 * @returns True when this call created the file, false when it already existed
 * @throws {Error} When the temporary file cannot be written or linking fails for a reason other than an existing file
 */
function createExclusive(file: string, contents: string): boolean {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
  try {
    linkSync(temporary, file);
    return true;
  } catch (error) {
    if (isCode(error, "EEXIST")) return false;
    throw error;
  } finally {
    unlinkSync(temporary);
  }
}

function writeAtomic(file: string, contents: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, contents, { mode: 0o600 });
  renameSync(temporary, file);
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/**
 * Release confirmation for checkouts, shared by every execution of one manager.
 *
 * Every execution that requested `checkoutPaths` enrols here when it ends,
 * whatever the ending. The first check runs inline, so the expected case
 * (Archil releases within milliseconds of the end) reports `released` in the
 * ending's own result; an entry the listing still shows is checked again a
 * few times 250 ms apart before it is handed to one shared timer. Each timer
 * tick takes a single delegation listing for every pending entry, revokes only
 * what {@link selectOrphanedDelegations} proves is the execution's, and lets
 * the next listing confirm. Checking stops at a fixed deadline, after which
 * the hold is `releaseUnconfirmed` with the last thing seen as its reason.
 *
 * The monitor keeps its own descriptor per execution, so record eviction does
 * not drop a pending check, and persists evidence and deadline in the
 * ownership ledger, so a restarted server keeps checking. A ledger entry is
 * removed only once the hold is `released`.
 *
 * @summary One shared, bounded, restart-safe checker that confirms checkout release from Archil's listing
 */

import type { DelegationBackend } from "./adapters/types.js";
import type { CheckoutHold } from "./contracts.js";
import type { DelegationIdentifier, HeldDelegation } from "./delegation-cleanup.js";
import type { Logger } from "./logging.js";
import type { LedgerEntry, LedgerRelease } from "./ownership-store.js";

/** How often the shared timer lists delegations while any check is pending. */
export const RELEASE_TICK_MS = 5_000;
/** Longest wait for one delegation listing, the same bound as the conflict listing. */
export const RELEASE_LISTING_MS = 3_000;
/** How long after enrolment checking stops; covers the 17-minute hold seen in d5-03. */
export const RELEASE_WINDOW_MS = 20 * 60_000;
/** Inline rechecks after a first listing that still shows the execution's entries. */
export const INLINE_RECHECKS = 2;
/** The pause between inline rechecks. */
export const INLINE_RECHECK_MS = 250;
/** How long past its deadline a command with an unknown outcome may still be running. */
export const OUTCOME_RETRY_MS = 60_000;

/** The endings that enrol an execution, as `checkout.release` events and the ledger name them. */
export const RELEASE_REASONS = [
  "exit",
  "start_failure",
  "stopped",
  "abnormal_exit",
  "commit_failed",
  "outcome_unknown",
  "abandoned",
  "restart",
] as const;
export type ReleaseReason = (typeof RELEASE_REASONS)[number];

/** What the monitor knows about one execution, independent of its record. */
export interface ReleaseDescriptor {
  executionId: string;
  label: string | null;
  route: "serverless" | "dedicated";
  /** Canonical workspace paths the execution checked out. */
  checkoutPaths: readonly string[];
  /** Delegation IDs observed while the execution held its checkout. */
  recordedIds: readonly DelegationIdentifier[];
  /** Clients evidence ties to the execution, including {@link requesterClientId}. */
  ownedClientIds: readonly string[];
  /** The requester a definitive start failure named; its entries are revoked in any state. */
  requesterClientId: string | null;
  reason: ReleaseReason;
  /** When the ending was observed, in epoch milliseconds. */
  endedAt: number;
  /** No listing is taken before this time: later than `endedAt` when the command may still be running. */
  checkFrom: number;
  /** When checking stops and the hold becomes `releaseUnconfirmed`. */
  checkUntil: number;
}

/** The final outcome of one execution's check, as the `checkout.release` event reports it. */
export interface ReleaseSettlement {
  executionId: string;
  reason: ReleaseReason;
  paths: readonly string[];
  /** Delegations this monitor revoked for the execution. */
  revoked: number;
  outcome: "released" | "held" | "unconfirmed";
  /** From the ending to the confirmation or the deadline. */
  heldMs: number;
  hold: CheckoutHold;
}

/** The ledger operations the monitor needs; a subset of the manager's ownership ledger. */
export interface ReleaseLedger {
  recordRelease?(executionId: string, release: LedgerRelease): void;
  remove(executionId: string): void;
}

export interface ReleaseTiming {
  tickMs: number;
  listingMs: number;
  windowMs: number;
  recheckMs: number;
  rechecks: number;
}

export interface ReleaseMonitorOptions {
  delegations: DelegationBackend;
  ledger: ReleaseLedger;
  logger: Logger;
  /** Clock in epoch milliseconds; defaults to `Date.now`. */
  now?: () => number;
  timing?: Partial<ReleaseTiming>;
  /** Called on every hold change of an enrolled execution, with the settlement once it is final. */
  onChange?: (executionId: string, hold: CheckoutHold, settlement: ReleaseSettlement | null) => void;
}

export class CheckoutReleaseMonitor {
  /**
   * Create a monitor with no pending checks; the timer starts at the first enrolment.
   *
   * @param options - Delegation backend, ledger, logger, clock, timing and change callback
   */
  constructor(readonly options: ReleaseMonitorOptions) {}

  /**
   * Enrol an ended execution and run its inline check: one listing, then up
   * to {@link INLINE_RECHECKS} more while its entries remain. An entry whose
   * `checkFrom` is in the future is handed to the timer without a listing.
   *
   * @param descriptor - The execution's paths, evidence, ending and deadline
   * @returns The hold after the inline check: `released`, or `releasing` until `checkUntil`
   * @throws {Error} Always, until the monitor is implemented
   */
  async enrol(descriptor: ReleaseDescriptor): Promise<CheckoutHold> {
    throw new Error(`Not implemented: enrol(${descriptor.executionId})`);
  }

  /**
   * Take over a check a previous server left in the ledger, without an inline listing.
   *
   * @param descriptor - The inherited execution, with reason `restart`
   * @throws {Error} Always, until the monitor is implemented
   */
  adopt(descriptor: ReleaseDescriptor): void {
    throw new Error(`Not implemented: adopt(${descriptor.executionId})`);
  }

  /**
   * The current hold of an enrolled or recently settled execution.
   *
   * @param executionId - Execution to look up
   * @returns Its hold, or undefined when the monitor never saw it
   * @throws {Error} Always, until the monitor is implemented
   */
  hold(executionId: string): CheckoutHold | undefined {
    throw new Error(`Not implemented: hold(${executionId})`);
  }

  /**
   * Descriptors of every pending check, for holder attribution after a record is evicted.
   *
   * @returns The pending descriptors
   * @throws {Error} Always, until the monitor is implemented
   */
  descriptors(): readonly ReleaseDescriptor[] {
    throw new Error("Not implemented: descriptors()");
  }

  /**
   * Checks not yet settled.
   *
   * @returns The number of pending checks
   * @throws {Error} Always, until the monitor is implemented
   */
  get pending(): number {
    throw new Error("Not implemented: pending");
  }

  /**
   * One timer tick: a single listing for every due entry, then selection,
   * revocation and settlement. A failed or slow listing leaves entries
   * `releasing` until their deadline.
   *
   * @throws {Error} Always, until the monitor is implemented
   */
  async tick(): Promise<void> {
    throw new Error("Not implemented: tick()");
  }

  /**
   * Stop the timer. Pending entries stay in the ledger for the next start.
   *
   * @throws {Error} Always, until the monitor is implemented
   */
  stop(): void {
    throw new Error("Not implemented: stop()");
  }
}

/**
 * The `releaseCheckUntil` written at intent, so a server that dies mid-run
 * leaves an entry the next start keeps checking: `deadlineAt + 60 s + 20 min`.
 *
 * @param deadlineAt - The execution's deadline, in epoch milliseconds
 * @returns The checking deadline, in epoch milliseconds
 * @throws {Error} Always, until the monitor is implemented
 */
export function intentReleaseCheckUntil(deadlineAt: number): number {
  throw new Error(`Not implemented: intentReleaseCheckUntil(${deadlineAt})`);
}

/**
 * The descriptor a restarted server monitors for an inherited ledger entry:
 * a serverless entry whose `releaseCheckUntil` is still in the future, checked
 * from `deadlineAt + 60 s` with reason `restart`. Any other entry gets today's
 * single startup attempt instead.
 *
 * @param entry - A ledger entry left by an earlier server
 * @param now - Current time, in epoch milliseconds
 * @returns The descriptor to adopt, or null when the entry is not monitored
 * @throws {Error} Always, until the monitor is implemented
 */
export function inheritedDescriptor(entry: LedgerEntry, now: number): ReleaseDescriptor | null {
  throw new Error(`Not implemented: inheritedDescriptor(${entry.executionId}, ${now})`);
}

/**
 * The `releaseUnconfirmed` reason and `cleanup` detail for entries still
 * listed: `still held: <path> (<state>, <holder>)` for each.
 *
 * @param held - The entries that keep the checkout from being released
 * @returns One line naming every entry
 * @throws {Error} Always, until the monitor is implemented
 */
export function heldReason(held: readonly HeldDelegation[]): string {
  throw new Error(`Not implemented: heldReason(${held.length})`);
}

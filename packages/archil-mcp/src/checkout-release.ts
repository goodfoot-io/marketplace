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

import type { Delegation, DelegationBackend } from "./adapters/types.js";
import type { CheckoutHold } from "./contracts.js";
import {
  type DelegationIdentifier,
  delegationDisplayPath,
  delegationState,
  type HeldDelegation,
  selectOrphanedDelegations,
} from "./delegation-cleanup.js";
import { boundErrorDetail, errorMessage } from "./errors.js";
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
/** The most holds `list_processes includeCheckouts` returns; `more` counts the rest. */
export const CHECKOUTS_SHOWN = 50;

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
  /**
   * Called when an execution is enrolled, after each check that leaves it
   * pending (with what that check saw), and once it settles (with the settlement).
   */
  onChange?: (
    executionId: string,
    hold: CheckoutHold,
    settlement: ReleaseSettlement | null,
    seen: string | null,
  ) => void;
}

/** Most settled holds kept for lookup after their check ends. */
const SETTLED_KEPT = 1024;

/** A check in progress. */
interface PendingCheck {
  descriptor: ReleaseDescriptor;
  hold: CheckoutHold;
  /** Delegations this monitor revoked for the execution. */
  revoked: number;
  /** What the last check saw, quoted as the reason if the deadline passes now. */
  lastSeen: string;
  /** Whether the last check saw the listing, so a deadline now means `held` rather than `unconfirmed`. */
  listed: boolean;
  /** The last revoke failure logged for this execution, so a repeat is not logged again. */
  loggedRevokeFailure: string | null;
  /** The inline check owns the entry; ticks leave it alone. */
  inline: boolean;
}

type Listing = { ok: true; delegations: Delegation[] } | { ok: false; reason: string };

export class CheckoutReleaseMonitor {
  private readonly checks = new Map<string, PendingCheck>();
  private readonly settled = new Map<string, CheckoutHold>();
  private readonly timing: ReleaseTiming;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  /** The listing failure last logged; cleared by a successful listing, so each new failure is logged once. */
  private loggedListingFailure: string | null = null;

  /**
   * Create a monitor with no pending checks; the timer starts at the first enrolment.
   *
   * @param options - Delegation backend, ledger, logger, clock, timing and change callback
   */
  constructor(private readonly options: ReleaseMonitorOptions) {
    this.timing = {
      tickMs: RELEASE_TICK_MS,
      listingMs: RELEASE_LISTING_MS,
      windowMs: RELEASE_WINDOW_MS,
      recheckMs: INLINE_RECHECK_MS,
      rechecks: INLINE_RECHECKS,
      ...options.timing,
    };
    this.now = options.now ?? Date.now;
  }

  /**
   * Enrol an ended execution and run its inline check: one listing, then up
   * to {@link INLINE_RECHECKS} more while its entries remain. An entry whose
   * `checkFrom` is in the future is handed to the timer without a listing.
   *
   * @param descriptor - The execution's paths, evidence, ending and deadline
   * @returns The hold after the inline check: `released`, or `releasing` until `checkUntil`
   */
  async enrol(descriptor: ReleaseDescriptor): Promise<CheckoutHold> {
    const check = this.track(descriptor);
    if (this.now() < descriptor.checkFrom) {
      this.schedule();
      return check.hold;
    }
    check.inline = true;
    try {
      for (let attempt = 0; attempt <= this.timing.rechecks; attempt++) {
        if (attempt > 0) await delay(this.timing.recheckMs);
        if (!this.checks.has(descriptor.executionId)) break;
        await this.check(check, await this.list());
        if (!this.checks.has(descriptor.executionId)) break;
      }
    } finally {
      check.inline = false;
    }
    this.schedule();
    return this.hold(descriptor.executionId) ?? check.hold;
  }

  /**
   * Take over a check a previous server left in the ledger, without an inline listing.
   *
   * @param descriptor - The inherited execution, with reason `restart`
   */
  adopt(descriptor: ReleaseDescriptor): void {
    this.track(descriptor);
    this.schedule();
  }

  /**
   * The current hold of an enrolled or recently settled execution.
   *
   * @param executionId - Execution to look up
   * @returns Its hold, or undefined when the monitor never saw it
   */
  hold(executionId: string): CheckoutHold | undefined {
    return this.checks.get(executionId)?.hold ?? this.settled.get(executionId);
  }

  /**
   * Descriptors of every pending check, for holder attribution after a record is evicted.
   *
   * @returns The pending descriptors
   */
  descriptors(): readonly ReleaseDescriptor[] {
    return [...this.checks.values()].map((check) => check.descriptor);
  }

  /**
   * Checks not yet settled.
   *
   * @returns The number of pending checks
   */
  get pending(): number {
    return this.checks.size;
  }

  /**
   * One timer tick: a single listing for every due entry, then selection,
   * revocation and settlement. A failed or slow listing leaves entries
   * `releasing` until their deadline.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      const due = [...this.checks.values()].filter((check) => !check.inline && now >= check.descriptor.checkFrom);
      if (due.length === 0) return;
      const listing = await this.list();
      for (const check of due) {
        if (this.checks.get(check.descriptor.executionId) !== check || check.inline) continue;
        await this.check(check, listing);
      }
    } finally {
      this.ticking = false;
      this.schedule();
    }
  }

  /** Stop the timer. Pending entries stay in the ledger for the next start. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private track(descriptor: ReleaseDescriptor): PendingCheck {
    const check: PendingCheck = {
      descriptor,
      hold: { state: "releasing", checkingUntil: new Date(descriptor.checkUntil).toISOString() },
      revoked: 0,
      lastSeen: "no delegation listing was taken before checking stopped",
      listed: false,
      loggedRevokeFailure: null,
      inline: false,
    };
    this.checks.set(descriptor.executionId, check);
    this.settled.delete(descriptor.executionId);
    this.options.ledger.recordRelease?.(descriptor.executionId, {
      ownedClientIds: descriptor.ownedClientIds,
      releaseReason: descriptor.reason,
      releaseCheckUntil: new Date(descriptor.checkUntil).toISOString(),
    });
    this.options.onChange?.(descriptor.executionId, check.hold, null, null);
    return check;
  }

  /**
   * Apply one listing to one check: settle it as released when the listing
   * shows none of its entries, otherwise revoke what selection proves is its
   * own and wait for a later listing; settle it unconfirmed past its deadline.
   *
   * @param check - The pending check
   * @param listing - A listing taken after any earlier revoke, or why it failed
   */
  private async check(check: PendingCheck, listing: Listing): Promise<void> {
    const { descriptor } = check;
    if (!listing.ok) {
      check.lastSeen = `the delegation listing was unavailable: ${listing.reason}`;
      check.listed = false;
    } else {
      const selection = selectOrphanedDelegations({
        route: descriptor.route,
        checkoutPaths: descriptor.checkoutPaths,
        delegations: listing.delegations,
        recordedIds: descriptor.recordedIds,
        ownedClientIds: descriptor.ownedClientIds,
        // A start that failed definitively never held its paths: an active entry there is the holder that blocked it.
        ...(descriptor.reason === "start_failure" ? { ignoreActive: true } : {}),
        ...(descriptor.requesterClientId === null ? {} : { requesterClientId: descriptor.requesterClientId }),
      });
      if (selection.targets.length === 0 && selection.held.length === 0) {
        this.settle(check, { state: "released" }, "released");
        return;
      }
      const blocking: HeldDelegation[] = [...selection.held];
      const byKey = new Map(listing.delegations.map((entry) => [`${entry.clientId}/${String(entry.inodeId)}`, entry]));
      for (const target of selection.targets) {
        const entry = byKey.get(`${target.clientId}/${String(target.inodeId)}`);
        if (entry !== undefined)
          blocking.push({ path: delegationDisplayPath(entry), state: delegationState(entry), holder: "execution" });
        try {
          await this.options.delegations.revoke(target);
          check.revoked++;
        } catch (error) {
          const reason = boundErrorDetail(errorMessage(error));
          if (check.loggedRevokeFailure !== reason) {
            check.loggedRevokeFailure = reason;
            this.options.logger.event("checkout.release_revoke_failed", {
              executionId: descriptor.executionId,
              clientId: target.clientId,
              inodeId: target.inodeId,
              reason,
            });
          }
        }
      }
      check.lastSeen = heldReason(blocking);
      check.listed = true;
    }
    if (this.now() >= descriptor.checkUntil)
      this.settle(
        check,
        { state: "releaseUnconfirmed", reason: check.lastSeen },
        check.listed ? "held" : "unconfirmed",
      );
    else this.options.onChange?.(descriptor.executionId, check.hold, null, check.lastSeen);
  }

  private settle(check: PendingCheck, hold: CheckoutHold, outcome: ReleaseSettlement["outcome"]): void {
    const { descriptor } = check;
    if (this.checks.get(descriptor.executionId) !== check) return;
    this.checks.delete(descriptor.executionId);
    this.settled.set(descriptor.executionId, hold);
    if (this.settled.size > SETTLED_KEPT) {
      const oldest = this.settled.keys().next().value;
      if (oldest !== undefined) this.settled.delete(oldest);
    }
    check.hold = hold;
    if (hold.state === "released") this.options.ledger.remove(descriptor.executionId);
    const settlement: ReleaseSettlement = {
      executionId: descriptor.executionId,
      reason: descriptor.reason,
      paths: descriptor.checkoutPaths,
      revoked: check.revoked,
      outcome,
      heldMs: Math.max(0, this.now() - descriptor.endedAt),
      hold,
    };
    this.options.logger.event("checkout.release", {
      executionId: settlement.executionId,
      reason: settlement.reason,
      paths: settlement.paths.join(", "),
      revoked: settlement.revoked,
      outcome: settlement.outcome,
      heldMs: settlement.heldMs,
    });
    this.options.onChange?.(descriptor.executionId, hold, settlement, null);
  }

  /**
   * One delegation listing, bounded by the listing timeout. A failure is
   * logged once until a listing succeeds again.
   *
   * @returns The delegations, or why the listing failed
   */
  private async list(): Promise<Listing> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const delegations = await Promise.race([
        this.options.delegations.list(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no answer within ${String(this.timing.listingMs / 1000)} s`)),
            this.timing.listingMs,
          );
        }),
      ]);
      this.loggedListingFailure = null;
      return { ok: true, delegations };
    } catch (error) {
      const reason = boundErrorDetail(errorMessage(error));
      if (this.loggedListingFailure !== reason) {
        this.loggedListingFailure = reason;
        this.options.logger.event("checkout.release_listing_failed", { reason, pending: this.checks.size });
      }
      return { ok: false, reason };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private schedule(): void {
    if (this.stopped || this.timer !== null || this.checks.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, this.timing.tickMs);
    this.timer.unref();
  }
}

/**
 * Wait without keeping the process alive.
 *
 * @param ms - Milliseconds to wait
 * @returns Resolves after the wait
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/**
 * The `releaseCheckUntil` written at intent, so a server that dies mid-run
 * leaves an entry the next start keeps checking: `deadlineAt + 60 s + 20 min`.
 *
 * @param deadlineAt - The execution's deadline, in epoch milliseconds
 * @returns The checking deadline, in epoch milliseconds
 */
export function intentReleaseCheckUntil(deadlineAt: number): number {
  return deadlineAt + OUTCOME_RETRY_MS + RELEASE_WINDOW_MS;
}

/**
 * The descriptor a restarted server monitors for an inherited ledger entry:
 * a serverless entry whose `releaseCheckUntil` is still in the future, checked
 * with reason `restart`. An entry the earlier server had already enrolled is
 * checked at once; one it left mid-run is checked from `deadlineAt + 60 s`,
 * like an unknown outcome, because the command may still be running. Any
 * other entry gets today's single startup attempt instead.
 *
 * @param entry - A ledger entry left by an earlier server
 * @param now - Current time, in epoch milliseconds
 * @returns The descriptor to adopt, or null when the entry is not monitored
 */
export function inheritedDescriptor(entry: LedgerEntry, now: number): ReleaseDescriptor | null {
  if (!monitoredAfterRestart(entry, now) || typeof entry.releaseCheckUntil !== "string") return null;
  const checkUntil = Date.parse(entry.releaseCheckUntil);
  const enrolled = typeof entry.releaseReason === "string";
  const deadlineAt = Date.parse(entry.deadlineAt);
  const checkFrom = enrolled || !Number.isFinite(deadlineAt) ? now : Math.max(now, deadlineAt + OUTCOME_RETRY_MS);
  return {
    executionId: entry.executionId,
    label: null,
    route: "serverless",
    checkoutPaths: [...entry.checkoutPaths],
    recordedIds: entry.delegations.map((delegation) => ({
      clientId: delegation.clientId,
      inodeId: delegation.inodeId,
    })),
    ownedClientIds: [...(entry.ownedClientIds ?? [])],
    requesterClientId: null,
    reason: "restart",
    endedAt: now,
    checkFrom,
    checkUntil,
  };
}

/**
 * Whether a restarted server's release monitor, rather than the single
 * startup attempt, handles an inherited ledger entry: a serverless checkout
 * whose `releaseCheckUntil` is still in the future.
 *
 * @param entry - The inherited entry's route, paths and checking deadline
 * @param entry.route - Route the entry recorded; absent means dedicated
 * @param entry.checkoutPaths - Paths it checked out
 * @param entry.releaseCheckUntil - When checking stops, ISO 8601, when recorded
 * @param now - Current time, in epoch milliseconds
 * @returns True when the monitor adopts it
 */
export function monitoredAfterRestart(
  entry: {
    route?: "serverless" | "dedicated";
    checkoutPaths?: readonly string[];
    releaseCheckUntil?: string | null;
  },
  now: number,
): boolean {
  if (entry.route !== "serverless" || (entry.checkoutPaths ?? []).length === 0) return false;
  if (typeof entry.releaseCheckUntil !== "string") return false;
  const checkUntil = Date.parse(entry.releaseCheckUntil);
  return Number.isFinite(checkUntil) && checkUntil > now;
}

/**
 * The `releaseUnconfirmed` reason and `cleanup` detail for entries still
 * listed: `still held: <path> (<state>, <holder>)` for each.
 *
 * @param held - The entries that keep the checkout from being released
 * @returns One line naming every entry
 */
export function heldReason(held: readonly HeldDelegation[]): string {
  const entries = held.map(
    (entry) =>
      `${entry.path} (${entry.state}, ${entry.holder === "execution" ? "this execution" : "an unidentified client"})`,
  );
  return `still held: ${entries.join(", ")}`;
}

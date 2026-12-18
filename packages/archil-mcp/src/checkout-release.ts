/**
 * Release confirmation for checkouts, shared by every execution of one manager.
 *
 * Every execution that requested `checkoutPaths` enrols here when it ends,
 * whatever the ending. The first check runs inline, so the expected case
 * (Archil releases within milliseconds of the end) reports `released` in the
 * ending's own result; an entry the listing still shows is checked again a
 * few times 250 ms apart before it is handed to one shared timer. The inline
 * check has its own time budget, so a slow Archil never holds up the ending's
 * result for longer than {@link INLINE_BUDGET_MS} plus one listing bound. Each
 * timer tick takes a single delegation listing for every pending entry,
 * revokes only what {@link selectOrphanedDelegations} proves is the
 * execution's, and lets the next listing confirm. Every listing and revoke is
 * bounded, and each tick first settles the checks past their deadline, so a
 * stuck call never stops checking from ending: past the deadline the hold is
 * `releaseUnconfirmed` with the last thing seen as its reason.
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
/** Longest wait for one revoke, the same bound as a listing; a timeout counts as a failed revoke. */
export const RELEASE_REVOKE_MS = RELEASE_LISTING_MS;
/** The inline check's time budget on top of one listing bound: rechecks and revokes stop once it is spent. */
export const INLINE_BUDGET_MS = 1_000;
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
  /** Bound on one listing, and on one revoke. */
  listingMs: number;
  /** The inline check's budget on top of one listing bound. */
  inlineMs: number;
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
   * The clients this server attributes to each of its executions in a
   * listing, by evidence or by a running checkout of the path, mapped to the
   * execution's ID. An entry of a client attributed to another execution is
   * that execution's hold and does not keep this one from `released`.
   */
  holders?: (delegations: readonly Delegation[]) => ReadonlyMap<string, string>;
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
  /** A check (inline or a tick) is applying a listing to the entry; other ticks leave it alone. */
  busy: boolean;
}

type Listing = { ok: true; delegations: Delegation[] } | { ok: false; reason: string };

export class CheckoutReleaseMonitor {
  private readonly checks = new Map<string, PendingCheck>();
  private readonly settled = new Map<string, CheckoutHold>();
  private readonly timing: ReleaseTiming;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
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
      inlineMs: INLINE_BUDGET_MS,
      windowMs: RELEASE_WINDOW_MS,
      recheckMs: INLINE_RECHECK_MS,
      rechecks: INLINE_RECHECKS,
      ...options.timing,
    };
    this.now = options.now ?? Date.now;
  }

  /**
   * Enrol an ended execution and run its inline check: one listing, then up
   * to {@link INLINE_RECHECKS} more while its entries remain, all within
   * {@link INLINE_BUDGET_MS} plus one listing bound. An entry whose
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
    // Elapsed time, not the injectable epoch clock, which deadlines use.
    const until = performance.now() + this.timing.inlineMs + this.timing.listingMs;
    const left = (): number => until - performance.now();
    check.busy = true;
    try {
      for (let attempt = 0; attempt <= this.timing.rechecks; attempt++) {
        if (attempt > 0) {
          if (left() <= this.timing.recheckMs) break;
          await delay(this.timing.recheckMs);
        }
        if (this.checks.get(descriptor.executionId) !== check || left() <= 0) break;
        await this.check(check, await this.list(Math.min(this.timing.listingMs, left())), until);
        if (this.checks.get(descriptor.executionId) !== check) break;
      }
    } finally {
      check.busy = false;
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
   * One timer tick: settle every check past its deadline, then take a single
   * listing for every due entry no other check is busy with, and apply
   * selection, revocation and settlement. A failed or slow listing leaves
   * entries `releasing` until their deadline; a tick that is still waiting on
   * a bounded call does not hold up the next one.
   */
  async tick(): Promise<void> {
    // The next tick is due on time even if this one waits on a bounded call.
    this.schedule();
    try {
      const now = this.now();
      for (const check of [...this.checks.values()]) if (now >= check.descriptor.checkUntil) this.expire(check);
      const due = [...this.checks.values()].filter((check) => !check.busy && now >= check.descriptor.checkFrom);
      if (due.length === 0) return;
      for (const check of due) check.busy = true;
      try {
        const listing = await this.list();
        for (const check of due) {
          // A tick in flight issues nothing more once the monitor is stopped.
          if (this.stopped) break;
          if (this.checks.get(check.descriptor.executionId) !== check) continue;
          await this.check(check, listing);
        }
      } finally {
        for (const check of due) check.busy = false;
      }
    } finally {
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
      busy: false,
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
   * Each revoke is bounded, and none starts past `until`.
   *
   * @param check - The pending check
   * @param listing - A listing taken after any earlier revoke, or why it failed
   * @param until - When the caller's time budget ends, on the `performance.now()` clock; none for a tick
   */
  private async check(check: PendingCheck, listing: Listing, until = Number.POSITIVE_INFINITY): Promise<void> {
    const { descriptor } = check;
    if (!listing.ok) {
      check.lastSeen = `the delegation listing was unavailable: ${listing.reason}`;
      check.listed = false;
    } else {
      const others = [...(this.options.holders?.(listing.delegations) ?? new Map<string, string>())]
        .filter(([, executionId]) => executionId !== descriptor.executionId)
        .map(([clientId]) => clientId);
      const selection = selectOrphanedDelegations({
        route: descriptor.route,
        checkoutPaths: descriptor.checkoutPaths,
        delegations: listing.delegations,
        recordedIds: descriptor.recordedIds,
        ownedClientIds: descriptor.ownedClientIds,
        // A start that failed definitively never held its paths: an active entry there is the holder that blocked it.
        ...(descriptor.reason === "start_failure" ? { ignoreActive: true } : {}),
        ...(descriptor.requesterClientId === null ? {} : { requesterClientId: descriptor.requesterClientId }),
        ...(others.length === 0 ? {} : { otherExecutionClientIds: others }),
      });
      if (selection.targets.length === 0 && selection.held.length === 0 && selection.unresolved.length === 0) {
        this.settle(check, { state: "released" }, "released");
        return;
      }
      const blocking: HeldDelegation[] = [...selection.held];
      const byKey = new Map(listing.delegations.map((entry) => [`${entry.clientId}/${String(entry.inodeId)}`, entry]));
      for (const target of selection.targets) {
        const entry = byKey.get(`${target.clientId}/${String(target.inodeId)}`);
        if (entry !== undefined)
          blocking.push({ path: delegationDisplayPath(entry), state: delegationState(entry), holder: "execution" });
        const left = until - performance.now();
        if (left <= 0 || this.stopped) continue;
        try {
          await bounded(this.options.delegations.revoke(target), Math.min(this.timing.listingMs, left));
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
      check.lastSeen = blocking.length > 0 ? heldReason(blocking) : selection.unresolved.join("; ");
      check.listed = true;
    }
    // A check that outlived its deadline (or one a later tick already expired) does not report again.
    if (this.checks.get(descriptor.executionId) !== check) return;
    if (this.now() >= descriptor.checkUntil) this.expire(check);
    else this.options.onChange?.(descriptor.executionId, check.hold, null, check.lastSeen);
  }

  /**
   * Settle a check past its deadline as `releaseUnconfirmed`, quoting what it last saw.
   *
   * @param check - The pending check
   */
  private expire(check: PendingCheck): void {
    this.settle(check, { state: "releaseUnconfirmed", reason: check.lastSeen }, check.listed ? "held" : "unconfirmed");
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
   * @param limitMs - A shorter bound for this listing, within an inline budget
   * @returns The delegations, or why the listing failed
   */
  private async list(limitMs = this.timing.listingMs): Promise<Listing> {
    try {
      const delegations = await bounded(this.options.delegations.list(), limitMs);
      this.loggedListingFailure = null;
      return { ok: true, delegations };
    } catch (error) {
      const reason = boundErrorDetail(errorMessage(error));
      if (this.loggedListingFailure !== reason) {
        this.loggedListingFailure = reason;
        this.options.logger.event("checkout.release_listing_failed", { reason, pending: this.checks.size });
      }
      return { ok: false, reason };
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
 * Settle with a call's outcome, or reject once it has not answered in time.
 * The call itself is left to finish on its own.
 *
 * @param call - The pending call
 * @param ms - How long to wait for it
 * @returns The call's value
 * @throws {Error} `no answer within <s> s` past the bound, or the call's own error
 */
async function bounded<T>(call: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${String(ms / 1000)} s`)), ms);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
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

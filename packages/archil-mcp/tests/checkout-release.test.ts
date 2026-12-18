/**
 * Specifies the shared release monitor: the inline first check, one listing
 * per tick for every pending execution, confirmation only by a listing taken
 * after a revoke, the deadline, independence from execution records and the
 * ledger kept until release.
 *
 * @summary Unit tests for the checkout release monitor
 */
import { describe, expect, it } from "vitest";
import type { Delegation } from "../src/adapters/types.js";
import {
  CheckoutReleaseMonitor,
  heldReason,
  inheritedDescriptor,
  intentReleaseCheckUntil,
  type ReleaseDescriptor,
  type ReleaseLedger,
  type ReleaseSettlement,
} from "../src/checkout-release.js";
import type { CheckoutHold } from "../src/contracts.js";
import type { LedgerEntry, LedgerRelease } from "../src/ownership-store.js";
import { FakeDelegations, SilentLogger, until } from "./support/fakes.js";

const START = Date.parse("2026-12-18T00:00:00.000Z");
const WINDOW_MS = 20 * 60_000;

class RecordingLedger implements ReleaseLedger {
  readonly releases = new Map<string, LedgerRelease>();
  readonly removed: string[] = [];
  recordRelease(executionId: string, release: LedgerRelease): void {
    this.releases.set(executionId, release);
  }
  remove(executionId: string): void {
    this.removed.push(executionId);
  }
}

interface Rig {
  monitor: CheckoutReleaseMonitor;
  delegations: FakeDelegations;
  ledger: RecordingLedger;
  logger: SilentLogger;
  clock: { now: number };
  changes: { executionId: string; hold: CheckoutHold; settlement: ReleaseSettlement | null }[];
}

/**
 * A monitor whose timer never fires on its own, so each test drives `tick()` and the clock.
 *
 * @returns The monitor with its fakes, clock and recorded hold changes
 */
function rig(): Rig {
  const delegations = new FakeDelegations();
  const ledger = new RecordingLedger();
  const logger = new SilentLogger();
  const clock = { now: START };
  const changes: Rig["changes"] = [];
  const monitor = new CheckoutReleaseMonitor({
    delegations,
    ledger,
    logger,
    now: () => clock.now,
    timing: { tickMs: 3_600_000, recheckMs: 1, rechecks: 2, windowMs: WINDOW_MS },
    onChange: (executionId, hold, settlement) => changes.push({ executionId, hold, settlement }),
  });
  return { monitor, delegations, ledger, logger, clock, changes };
}

function descriptor(overrides: Partial<ReleaseDescriptor> = {}): ReleaseDescriptor {
  return {
    executionId: "exe-1",
    label: null,
    route: "serverless",
    checkoutPaths: ["/mnt/archil/project"],
    recordedIds: [{ clientId: "mine", inodeId: 1 }],
    ownedClientIds: ["mine"],
    requesterClientId: null,
    reason: "stopped",
    endedAt: START,
    checkFrom: START,
    checkUntil: START + WINDOW_MS,
    ...overrides,
  };
}

function held(overrides: Partial<Delegation> & { clientId: string; inodeId: number }): Delegation {
  return { path: "project", isPending: false, isOrphaned: false, ...overrides };
}

describe("CheckoutReleaseMonitor", () => {
  it("reports released from the inline first check when the listing is already empty", async () => {
    const r = rig();
    const hold = await r.monitor.enrol(descriptor());
    expect(hold).toEqual({ state: "released" });
    expect(r.delegations.listCalls).toBe(1);
    expect(r.monitor.pending).toBe(0);
    expect(r.ledger.removed).toEqual(["exe-1"]);
    const event = r.logger.events.find((entry) => entry.name === "checkout.release");
    expect(event?.fields).toMatchObject({ executionId: "exe-1", reason: "stopped", outcome: "released", revoked: 0 });
    r.monitor.stop();
  });

  it("rechecks inline before handing a still-listed entry to the timer", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1 })];
    const hold = await r.monitor.enrol(descriptor());
    expect(hold).toEqual({ state: "releasing", checkingUntil: new Date(START + WINDOW_MS).toISOString() });
    expect(r.delegations.listCalls).toBe(3);
    expect(r.monitor.pending).toBe(1);
    expect(r.ledger.releases.get("exe-1")).toMatchObject({
      ownedClientIds: ["mine"],
      releaseReason: "stopped",
      releaseCheckUntil: new Date(START + WINDOW_MS).toISOString(),
    });
    r.monitor.stop();
  });

  it("takes one listing per tick for every pending execution", async () => {
    const r = rig();
    r.delegations.delegations = [
      held({ clientId: "a", inodeId: 1, path: "one" }),
      held({ clientId: "b", inodeId: 2, path: "two" }),
      held({ clientId: "c", inodeId: 3, path: "three" }),
    ];
    for (const [index, path] of ["one", "two", "three"].entries()) {
      const client = ["a", "b", "c"][index] ?? "";
      await r.monitor.enrol(
        descriptor({
          executionId: `exe-${path}`,
          checkoutPaths: [`/mnt/archil/${path}`],
          recordedIds: [{ clientId: client, inodeId: index + 1 }],
          ownedClientIds: [client],
        }),
      );
    }
    expect(r.monitor.pending).toBe(3);
    const before = r.delegations.listCalls;
    r.delegations.delegations = [];
    await r.monitor.tick();
    expect(r.delegations.listCalls - before).toBe(1);
    expect(r.monitor.pending).toBe(0);
    for (const executionId of ["exe-one", "exe-two", "exe-three"])
      expect(r.monitor.hold(executionId)).toEqual({ state: "released" });
    r.monitor.stop();
  });

  it("revokes an owned orphaned entry and reports released only after the next listing", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1 })];
    await r.monitor.enrol(descriptor());
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1, isOrphaned: true })];
    await r.monitor.tick();
    expect(r.delegations.revokes).toEqual([{ clientId: "mine", inodeId: 1 }]);
    expect(r.monitor.hold("exe-1")?.state).toBe("releasing");
    r.clock.now += 5_000;
    await r.monitor.tick();
    expect(r.monitor.hold("exe-1")).toEqual({ state: "released" });
    const settled = r.changes.find((change) => change.settlement !== null)?.settlement;
    expect(settled).toMatchObject({ outcome: "released", revoked: 1, heldMs: 5_000 });
    r.monitor.stop();
  });

  it("stays releasing while the listing fails, then becomes releaseUnconfirmed at the deadline", async () => {
    const r = rig();
    r.delegations.listFailure = new Error("disk API down");
    const hold = await r.monitor.enrol(descriptor());
    expect(hold.state).toBe("releasing");
    await r.monitor.tick();
    await r.monitor.tick();
    expect(r.monitor.hold("exe-1")?.state).toBe("releasing");
    expect(r.logger.events.filter((event) => event.name === "checkout.release_listing_failed")).toHaveLength(1);
    r.clock.now = START + WINDOW_MS + 1;
    await r.monitor.tick();
    const final = r.monitor.hold("exe-1");
    expect(final?.state).toBe("releaseUnconfirmed");
    expect(final?.state === "releaseUnconfirmed" ? final.reason : "").toContain(
      "the delegation listing was unavailable: disk API down",
    );
    expect(r.monitor.pending).toBe(0);
    expect(r.ledger.removed).toEqual([]);
    expect(r.logger.events.find((event) => event.name === "checkout.release")?.fields).toMatchObject({
      outcome: "unconfirmed",
    });
    r.monitor.stop();
  });

  it("names the entry still held when the deadline passes with it listed", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1 })];
    await r.monitor.enrol(descriptor());
    r.clock.now = START + WINDOW_MS + 1;
    await r.monitor.tick();
    const final = r.monitor.hold("exe-1");
    expect(final?.state === "releaseUnconfirmed" ? final.reason : "").toContain(
      "still held: /mnt/archil/project (active, this execution)",
    );
    expect(r.logger.events.find((event) => event.name === "checkout.release")?.fields).toMatchObject({
      outcome: "held",
    });
    r.monitor.stop();
  });

  it("keeps its own descriptor, so a check outlives the execution record", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1 })];
    await r.monitor.enrol(descriptor({ label: "long tests" }));
    expect(r.monitor.descriptors()).toEqual([
      expect.objectContaining({ executionId: "exe-1", label: "long tests", ownedClientIds: ["mine"] }),
    ]);
    r.delegations.delegations = [];
    await r.monitor.tick();
    expect(r.monitor.hold("exe-1")).toEqual({ state: "released" });
    expect(r.monitor.descriptors()).toEqual([]);
    r.monitor.stop();
  });

  it("does not list before checkFrom, for an outcome that may still be running", async () => {
    const r = rig();
    const hold = await r.monitor.enrol(descriptor({ reason: "outcome_unknown", checkFrom: START + 120_000 }));
    expect(hold.state).toBe("releasing");
    expect(r.delegations.listCalls).toBe(0);
    await r.monitor.tick();
    expect(r.delegations.listCalls).toBe(0);
    r.clock.now = START + 120_000;
    await r.monitor.tick();
    expect(r.delegations.listCalls).toBe(1);
    r.monitor.stop();
  });

  it("keeps the ledger entry until release and removes it only then", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1 })];
    await r.monitor.enrol(descriptor());
    await r.monitor.tick();
    expect(r.ledger.removed).toEqual([]);
    expect(r.ledger.releases.has("exe-1")).toBe(true);
    r.delegations.delegations = [];
    await r.monitor.tick();
    expect(r.ledger.removed).toEqual(["exe-1"]);
    r.monitor.stop();
  });

  it("adopts an inherited check without an inline listing and confirms it on a tick", async () => {
    const r = rig();
    r.monitor.adopt(descriptor({ executionId: "exe-old", reason: "restart", recordedIds: [], ownedClientIds: [] }));
    expect(r.delegations.listCalls).toBe(0);
    expect(r.monitor.hold("exe-old")?.state).toBe("releasing");
    await r.monitor.tick();
    expect(r.monitor.hold("exe-old")).toEqual({ state: "released" });
    expect(r.ledger.removed).toEqual(["exe-old"]);
    r.monitor.stop();
  });
});

describe("bounded listing", () => {
  it("gives up on a listing that does not answer within the listing bound and stays releasing", async () => {
    const r = rig();
    const hung = new CheckoutReleaseMonitor({
      delegations: { list: () => new Promise(() => undefined), revoke: async () => undefined },
      ledger: r.ledger,
      logger: r.logger,
      now: () => r.clock.now,
      timing: { tickMs: 3_600_000, recheckMs: 1, rechecks: 0, listingMs: 20, windowMs: WINDOW_MS },
    });
    const hold = await hung.enrol(descriptor());
    expect(hold.state).toBe("releasing");
    expect(r.logger.events.find((event) => event.name === "checkout.release_listing_failed")?.fields.reason).toContain(
      "no answer within",
    );
    hung.stop();
  });
});

describe("deadlines and inherited entries", () => {
  function entry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
    return {
      executionId: "exe-old",
      route: "serverless",
      sandboxId: null,
      checkoutPaths: ["/mnt/archil/project"],
      delegations: [{ clientId: "mine", inodeId: 1 }],
      status: "intent",
      deadlineAt: new Date(START).toISOString(),
      cleanupAttempts: 0,
      lastCleanupError: null,
      updatedAt: new Date(START).toISOString(),
      ownedClientIds: ["mine"],
      releaseReason: null,
      releaseCheckUntil: new Date(START + 600_000).toISOString(),
      ...overrides,
    };
  }

  it("sets the intent deadline to 60 s plus the 20-minute window past the command deadline", () => {
    expect(intentReleaseCheckUntil(START)).toBe(START + 60_000 + WINDOW_MS);
  });

  it("monitors a serverless entry with a future deadline, from the retry time when it was left mid-run", () => {
    expect(inheritedDescriptor(entry(), START)).toMatchObject({
      executionId: "exe-old",
      reason: "restart",
      recordedIds: [{ clientId: "mine", inodeId: 1 }],
      ownedClientIds: ["mine"],
      requesterClientId: null,
      checkFrom: START + 60_000,
      checkUntil: START + 600_000,
    });
    expect(inheritedDescriptor(entry({ releaseReason: "stopped" }), START)?.checkFrom).toBe(START);
  });

  it("leaves every other entry to the single startup attempt", () => {
    expect(inheritedDescriptor(entry({ releaseCheckUntil: null }), START)).toBeNull();
    expect(inheritedDescriptor(entry({ releaseCheckUntil: undefined }), START)).toBeNull();
    expect(inheritedDescriptor(entry({ releaseCheckUntil: new Date(START).toISOString() }), START)).toBeNull();
    expect(inheritedDescriptor(entry({ route: "dedicated" }), START)).toBeNull();
    expect(inheritedDescriptor(entry({ checkoutPaths: [] }), START)).toBeNull();
  });

  it("names each held entry with its state and holder class", () => {
    expect(
      heldReason([
        { path: "/mnt/archil/a", state: "active", holder: "execution" },
        { path: "inode 6 (path unresolved)", state: "pending", holder: "unidentified" },
      ]),
    ).toBe(
      "still held: /mnt/archil/a (active, this execution), inode 6 (path unresolved) (pending, an unidentified client)",
    );
  });
});

describe("bounded revoke and inline budget", () => {
  /**
   * A monitor over the rig's listing whose revoke never answers.
   *
   * @param r - The rig whose listing, ledger, logger and clock it shares
   * @param timing - Listing bound, inline time and rechecks for the test
   * @param timing.listingMs - Bound on one listing and one revoke
   * @param timing.inlineMs - The inline budget on top of one listing bound
   * @param timing.rechecks - Inline rechecks after the first listing
   * @returns The monitor
   */
  function hungRevoke(r: Rig, timing: { listingMs: number; inlineMs?: number; rechecks?: number }) {
    return new CheckoutReleaseMonitor({
      delegations: { list: () => r.delegations.list(), revoke: () => new Promise(() => undefined) },
      ledger: r.ledger,
      logger: r.logger,
      now: () => r.clock.now,
      timing: { tickMs: 3_600_000, recheckMs: 1, rechecks: 2, windowMs: WINDOW_MS, ...timing },
      onChange: (executionId, hold, settlement) => r.changes.push({ executionId, hold, settlement }),
    });
  }

  it("treats a revoke that never answers as failed, then settles releaseUnconfirmed at the deadline", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1, isOrphaned: true })];
    const monitor = hungRevoke(r, { listingMs: 20 });
    await monitor.enrol(descriptor({ checkFrom: START + 1 }));
    r.clock.now = START + 1;
    await monitor.tick();
    expect(monitor.hold("exe-1")?.state).toBe("releasing");
    expect(r.logger.events.find((event) => event.name === "checkout.release_revoke_failed")?.fields.reason).toContain(
      "no answer within",
    );
    r.clock.now = START + WINDOW_MS + 1;
    await monitor.tick();
    expect(monitor.hold("exe-1")).toMatchObject({ state: "releaseUnconfirmed" });
    monitor.stop();
  });

  it("settles the deadline on a later tick while an earlier tick is still stuck", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1, isOrphaned: true })];
    const monitor = hungRevoke(r, { listingMs: 60_000 });
    await monitor.enrol(descriptor({ checkFrom: START + 1 }));
    r.clock.now = START + 1;
    void monitor.tick();
    await until(() => r.delegations.listCalls === 1);
    r.clock.now = START + WINDOW_MS + 1;
    const started = Date.now();
    await monitor.tick();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(monitor.hold("exe-1")).toMatchObject({ state: "releaseUnconfirmed" });
    expect(monitor.pending).toBe(0);
    monitor.stop();
  });

  it("returns from enrol within the inline budget when a revoke never answers", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1, isOrphaned: true })];
    const monitor = hungRevoke(r, { listingMs: 1_000, inlineMs: 100 });
    const started = Date.now();
    const hold = await monitor.enrol(descriptor());
    expect(Date.now() - started).toBeLessThan(1_100 + 400);
    expect(hold.state).toBe("releasing");
    monitor.stop();
  });

  it("returns from enrol within the inline budget when the listing does not answer", async () => {
    const r = rig();
    const monitor = new CheckoutReleaseMonitor({
      delegations: { list: () => new Promise(() => undefined), revoke: async () => undefined },
      ledger: r.ledger,
      logger: r.logger,
      now: () => r.clock.now,
      timing: { tickMs: 3_600_000, recheckMs: 1, rechecks: 2, listingMs: 200, inlineMs: 100, windowMs: WINDOW_MS },
    });
    const started = Date.now();
    const hold = await monitor.enrol(descriptor());
    // Unbounded, three 200 ms listings would take 600 ms; the budget is 100 ms plus one listing bound.
    expect(Date.now() - started).toBeLessThan(450);
    expect(hold.state).toBe("releasing");
    monitor.stop();
  });
});

describe("what blocks released", () => {
  it("keeps an unmatched pathless orphan releasing when nothing ties a client to the execution", async () => {
    const r = rig();
    r.delegations.delegations = [{ clientId: "c9", inodeId: 77, isPending: false, isOrphaned: true }];
    const hold = await r.monitor.enrol(descriptor({ recordedIds: [], ownedClientIds: [] }));
    expect(hold.state).toBe("releasing");
    expect(r.delegations.revokes).toEqual([]);
    r.monitor.stop();
  });

  it("does not count another execution of this server's hold against this execution's release", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "theirs", inodeId: 5 })];
    const monitor = new CheckoutReleaseMonitor({
      delegations: r.delegations,
      ledger: r.ledger,
      logger: r.logger,
      now: () => r.clock.now,
      timing: { tickMs: 3_600_000, recheckMs: 1, rechecks: 0, windowMs: WINDOW_MS },
      holders: () => new Map([["theirs", "exe-2"]]),
    });
    const hold = await monitor.enrol(descriptor({ recordedIds: [], ownedClientIds: [] }));
    expect(hold).toEqual({ state: "released" });
    expect(r.delegations.revokes).toEqual([]);
    monitor.stop();
  });

  it("still holds an entry evidence ties to this execution even when the attribution names another", async () => {
    const r = rig();
    r.delegations.delegations = [held({ clientId: "mine", inodeId: 1 })];
    const monitor = new CheckoutReleaseMonitor({
      delegations: r.delegations,
      ledger: r.ledger,
      logger: r.logger,
      now: () => r.clock.now,
      timing: { tickMs: 3_600_000, recheckMs: 1, rechecks: 0, windowMs: WINDOW_MS },
      holders: () => new Map([["mine", "exe-2"]]),
    });
    const hold = await monitor.enrol(descriptor());
    expect(hold.state).toBe("releasing");
    monitor.stop();
  });
});

describe("stopping", () => {
  it("issues no further revokes from a tick in flight once the monitor is stopped", async () => {
    const r = rig();
    r.delegations.delegations = [
      held({ clientId: "one", inodeId: 1, isOrphaned: true }),
      held({ clientId: "two", inodeId: 2, isOrphaned: true }),
    ];
    const revoked: string[] = [];
    let release: () => void = () => undefined;
    const monitor = new CheckoutReleaseMonitor({
      delegations: {
        list: () => r.delegations.list(),
        revoke: (target) => {
          revoked.push(target.clientId);
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      },
      ledger: r.ledger,
      logger: r.logger,
      now: () => r.clock.now,
      timing: { tickMs: 3_600_000, recheckMs: 1, rechecks: 0, listingMs: 5_000, windowMs: WINDOW_MS },
    });
    const later = { checkFrom: START + 1, recordedIds: [] };
    await monitor.enrol(descriptor({ ...later, executionId: "exe-1", ownedClientIds: ["one"] }));
    await monitor.enrol(descriptor({ ...later, executionId: "exe-2", ownedClientIds: ["two"] }));
    r.clock.now = START + 1;
    const tick = monitor.tick();
    await until(() => revoked.length === 1);
    monitor.stop();
    release();
    await tick;
    expect(revoked).toEqual(["one"]);
  });
});

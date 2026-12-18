/**
 * Exercises conservative delegation selection and verified revocation fallback.
 *
 * @summary Unit tests for host-side orphaned delegation cleanup
 */
import { describe, expect, it } from "vitest";
import type { Delegation, DelegationBackend } from "../src/adapters/types.js";
import { releaseOrphanedDelegations, selectOrphanedDelegations } from "../src/delegation-cleanup.js";
import { FakeDelegations } from "./support/fakes.js";

function delegation(overrides: Partial<Delegation> & { clientId: string; inodeId: number }): Delegation {
  return { path: "/mnt/archil/project", isPending: false, isOrphaned: true, ...overrides };
}

describe("selectOrphanedDelegations", () => {
  it("targets exact recorded IDs and never revokes a non-orphaned entry", () => {
    const selection = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [
        { clientId: "c1", inodeId: 1 },
        { clientId: "c1", inodeId: 2 },
        { clientId: "missing", inodeId: 3 },
      ],
      baselineClientIds: ["old"],
      delegations: [
        delegation({ clientId: "c1", inodeId: 1, path: "project" }),
        delegation({ clientId: "c1", inodeId: 2, path: "/", isOrphaned: false }),
        delegation({ clientId: "other", inodeId: 9, path: "project" }),
      ],
    });
    expect(selection.targets).toEqual([{ clientId: "c1", inodeId: 1 }]);
    expect(selection.unresolved.join(" ")).toContain("c1/2");
  });

  it("matches recorded canonical paths, excludes baseline clients and includes matched client siblings", () => {
    const selection = selectOrphanedDelegations({
      route: "dedicated",
      checkoutPaths: ["/mnt/archil/src/app"],
      recordedIds: [],
      baselineClientIds: ["old-client"],
      delegations: [
        delegation({ clientId: "old-client", inodeId: 1, path: "/mnt/archil/src/app" }),
        delegation({ clientId: "new", inodeId: 2, path: "src/../src/app" }),
        delegation({ clientId: "new", inodeId: 3, path: undefined }),
        delegation({ clientId: "other", inodeId: 4, path: "/mnt/archil/elsewhere" }),
      ],
    });
    expect(selection.targets).toEqual([
      { clientId: "new", inodeId: 2 },
      { clientId: "new", inodeId: 3 },
    ]);
    expect(selection.unresolved).toEqual([]);
  });

  it("leaves cleanup unconfirmed for an active matching entry and never guesses at a pathless orphan", () => {
    const active = selectOrphanedDelegations({
      route: "dedicated",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      baselineClientIds: [],
      delegations: [delegation({ clientId: "c1", inodeId: 1, isOrphaned: false })],
    });
    expect(active.targets).toEqual([]);
    expect(active.unresolved.join(" ")).toContain("not orphaned");

    const pathless = selectOrphanedDelegations({
      route: "dedicated",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      baselineClientIds: [],
      delegations: [delegation({ clientId: "c2", inodeId: 2, path: undefined })],
    });
    expect(pathless.targets).toEqual([]);
    expect(pathless.unresolved.join(" ")).toContain("no resolved path");
  });

  it("matches a new orphaned serverless root entry but not a dedicated or baseline root", () => {
    const serverless = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/missing"],
      recordedIds: [],
      baselineClientIds: ["old"],
      delegations: [
        delegation({ clientId: "old", inodeId: 1, path: "/" }),
        delegation({ clientId: "c1", inodeId: 2, path: "/" }),
      ],
    });
    expect(serverless.targets).toEqual([{ clientId: "c1", inodeId: 2 }]);

    const dedicated = selectOrphanedDelegations({
      route: "dedicated",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      baselineClientIds: [],
      delegations: [delegation({ clientId: "c1", inodeId: 2, path: "/" })],
    });
    expect(dedicated.targets).toEqual([]);
  });
});

describe("selection with owned clients", () => {
  it("revokes an orphaned entry of an owned client wherever it is", () => {
    const selection = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      ownedClientIds: ["mine"],
      delegations: [
        delegation({ clientId: "mine", inodeId: 1, path: "/mnt/archil/project" }),
        delegation({ clientId: "mine", inodeId: 2, path: "/mnt/archil/elsewhere" }),
      ],
    });
    expect(selection.targets).toEqual([
      { clientId: "mine", inodeId: 1 },
      { clientId: "mine", inodeId: 2 },
    ]);
    expect(selection.unresolved).toEqual([]);
    expect(selection.held).toEqual([]);
  });

  it("revokes every entry of a definitive start failure's requester, active or pending", () => {
    const selection = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      ownedClientIds: ["requester"],
      requesterClientId: "requester",
      delegations: [
        delegation({ clientId: "requester", inodeId: 1, isOrphaned: false }),
        delegation({ clientId: "requester", inodeId: 2, path: "/", isOrphaned: false, isPending: true }),
        delegation({ clientId: "holder", inodeId: 3, isOrphaned: false }),
      ],
    });
    expect(selection.targets).toEqual([
      { clientId: "requester", inodeId: 1 },
      { clientId: "requester", inodeId: 2 },
    ]);
    expect(selection.targets).not.toContainEqual({ clientId: "holder", inodeId: 3 });
    expect(selection.held).toEqual([]);
  });

  it("treats an owned client's active entry as held by the execution and never revokes it", () => {
    const selection = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [{ clientId: "mine", inodeId: 1 }],
      ownedClientIds: ["mine"],
      delegations: [delegation({ clientId: "mine", inodeId: 1, isOrphaned: false })],
    });
    expect(selection.targets).toEqual([]);
    expect(selection.held).toEqual([{ path: "/mnt/archil/project", state: "active", holder: "execution" }]);
  });

  it("lets an unknown client's active entry block release only when no owned client is known", () => {
    const later = delegation({ clientId: "later", inodeId: 9, isOrphaned: false });
    const known = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      ownedClientIds: ["mine"],
      delegations: [later],
    });
    expect(known.targets).toEqual([]);
    expect(known.held).toEqual([]);

    const unknown = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      ownedClientIds: [],
      delegations: [later],
    });
    expect(unknown.targets).toEqual([]);
    expect(unknown.held).toEqual([{ path: "/mnt/archil/project", state: "active", holder: "unidentified" }]);
  });
});

describe("selection blocks released for every reason it cannot confirm", () => {
  it("holds an unmatched pathless orphan as unidentified when no owned client is known", () => {
    const selection = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      delegations: [{ clientId: "c9", inodeId: 77, isPending: false, isOrphaned: true }],
    });
    expect(selection.targets).toEqual([]);
    expect(selection.held).toEqual([{ path: "inode 77 (path unresolved)", state: "orphaned", holder: "unidentified" }]);
    expect(selection.unresolved.join(" ")).toContain("no resolved path");
  });

  it("leaves another client's pathless orphan alone once an owned client is known", () => {
    const selection = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      ownedClientIds: ["mine"],
      delegations: [{ clientId: "c9", inodeId: 77, isPending: false, isOrphaned: true }],
    });
    expect(selection).toEqual({ targets: [], unresolved: [], held: [] });
  });

  it("pairs every unresolved reason with a held entry", () => {
    const cases = [
      [delegation({ clientId: "c1", inodeId: 1, path: "project", isOrphaned: false })],
      [{ clientId: "c9", inodeId: 77, isPending: false, isOrphaned: true }],
      [
        delegation({ clientId: "c1", inodeId: 1, path: "project" }),
        delegation({ clientId: "c1", inodeId: 2, path: "/", isOrphaned: false }),
      ],
    ];
    for (const delegations of cases) {
      const selection = selectOrphanedDelegations({
        route: "serverless",
        checkoutPaths: ["/mnt/archil/project"],
        recordedIds: [],
        delegations,
      });
      expect(selection.unresolved.length).toBeGreaterThan(0);
      expect(selection.held.length).toBeGreaterThan(0);
    }
  });

  it("skips the entries of clients another execution of this server holds", () => {
    const selection = selectOrphanedDelegations({
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      otherExecutionClientIds: ["theirs"],
      delegations: [
        delegation({ clientId: "theirs", inodeId: 5, path: "project", isOrphaned: false }),
        delegation({ clientId: "theirs", inodeId: 1, path: "/", isOrphaned: false }),
      ],
    });
    expect(selection).toEqual({ targets: [], unresolved: [], held: [] });
  });
});

describe("releaseOrphanedDelegations", () => {
  it("revokes only selected orphaned pairs, verifies they are gone and reports success", async () => {
    const backend = new FakeDelegations();
    backend.delegations = [
      delegation({ clientId: "c1", inodeId: 1, path: "project" }),
      delegation({ clientId: "other", inodeId: 2, path: "other-project", isOrphaned: false }),
    ];
    const result = await releaseOrphanedDelegations(backend, {
      route: "dedicated",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      baselineClientIds: [],
    });
    expect(result).toMatchObject({ ok: true, revoked: 1 });
    expect(backend.revokes).toEqual([{ clientId: "c1", inodeId: 1 }]);
    expect(backend.delegations).toHaveLength(1);
    expect(backend.listCalls).toBe(2);
  });

  it("fails when revocation throws or the entry remains, and when listing fails", async () => {
    const failing = new FakeDelegations();
    failing.delegations = [delegation({ clientId: "c1", inodeId: 1 })];
    failing.revokeFailure = new Error("revoke denied");
    const failed = await releaseOrphanedDelegations(failing, {
      route: "dedicated",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [{ clientId: "c1", inodeId: 1 }],
      baselineClientIds: [],
    });
    expect(failed.ok).toBe(false);
    expect(failed.detail).toContain("revoke denied");

    const ineffective = new FakeDelegations();
    ineffective.delegations = [delegation({ clientId: "c1", inodeId: 1 })];
    ineffective.removeOnRevoke = false;
    const remained = await releaseOrphanedDelegations(ineffective, {
      route: "dedicated",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      baselineClientIds: [],
    });
    expect(remained.ok).toBe(false);
    expect(remained.detail).toContain("remained after revocation");

    const unlisting: DelegationBackend & { listCalls: number } = {
      listCalls: 0,
      async list() {
        this.listCalls++;
        if (this.listCalls === 1) return [delegation({ clientId: "c1", inodeId: 1 })];
        throw new Error("list unavailable");
      },
      async revoke() {},
    };
    const verifyFailed = await releaseOrphanedDelegations(unlisting, {
      route: "dedicated",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      baselineClientIds: [],
    });
    expect(verifyFailed.ok).toBe(false);
    expect(verifyFailed.detail).toContain("verifying revocation failed");

    const offline = new FakeDelegations();
    offline.listFailure = new Error("disk API down");
    const listFailed = await releaseOrphanedDelegations(offline, {
      route: "serverless",
      checkoutPaths: ["/mnt/archil/project"],
      recordedIds: [],
      baselineClientIds: [],
    });
    expect(listFailed).toMatchObject({ ok: false, revoked: 0 });
    expect(listFailed.detail).toContain("disk API down");
  });
});

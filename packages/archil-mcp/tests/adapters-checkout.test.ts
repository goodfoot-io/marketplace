/**
 * Exercises checkout mount options, error classification and host delegation
 * adapter calls against minimal SDK stand-ins.
 *
 * @summary Unit tests for checkout support in the Archil adapters
 */
import type { Archil } from "disk";
import { describe, expect, it, vi } from "vitest";
import { ArchilDelegations, ArchilServerless, classify } from "../src/adapters/archil.js";
import { type LaunchSpec, ProviderError } from "../src/adapters/types.js";

const launch: LaunchSpec = {
  script: "true",
  env: {},
  vcpuCount: 2,
  memSizeMib: 4096,
  timeoutSeconds: 60,
  terminal: false,
  image: { kind: "baseImage", ref: "example:latest", source: "cli" },
};

describe("serverless checkout adapter", () => {
  it("passes checkoutPaths and queueMs with a conditional mount only when paths are requested", async () => {
    const calls: Record<string, unknown>[] = [];
    const fakeProcess = {
      id: "p1",
      output: (async function* () {})(),
      wait: async () => ({ status: "completed", exitCode: 0, reason: null }),
      sendInput: async () => undefined,
      closeStdin: async () => undefined,
      kill: async () => undefined,
      disconnect: async () => undefined,
    };
    const client = {
      exec: vi.fn(async (spec: Record<string, unknown>) => {
        calls.push(spec);
        return fakeProcess;
      }),
    } as unknown as Archil;
    const serverless = new ArchilServerless(client, "dsk-1");
    await serverless.start({ ...launch, checkoutPaths: ["docs", "src/app"] });
    expect(calls[0]?.disks).toEqual({
      "": {
        disk: "dsk-1",
        conditional: true,
        checkoutPaths: ["docs", "src/app"],
        queueMs: 5000,
      },
    });
    await serverless.start(launch);
    expect(calls[1]?.disks).toEqual({ "": { disk: "dsk-1", conditional: true } });
  });

  it("classifies checkout contention and mount initialization failures", async () => {
    expect(
      classify(
        new Error(
          "invalid_request: Exec failed: Delegation checkout timed out. Server details: checkout of inode failed after 5000 ms",
        ),
      ).kind,
    ).toBe("conflict");
    expect(
      classify(
        new Error(
          "We were unable to checkout the inode because another client has an outstanding delegation which conflicts with the checkout",
        ),
      ).kind,
    ).toBe("conflict");
    expect(classify(new Error("container_failed: Exec failed: initialization failed"), { checkout: true }).kind).toBe(
      "invalid",
    );
    expect(classify(new Error("container_failed: Exec failed: initialization failed")).kind).toBe("transport");
    const client = {
      exec: vi.fn(async () => {
        throw new Error("invalid_request: delegation checkout timed out");
      }),
    } as unknown as Archil;
    const serverless = new ArchilServerless(client, "dsk-1");
    await expect(serverless.start({ ...launch, checkoutPaths: ["project"] })).rejects.toMatchObject({
      name: "ProviderError",
      kind: "conflict",
    });
  });
});

describe("conflict requester", () => {
  /**
   * The conflict Archil returned in the live gate (main-26 note, run2), with
   * the blocker completed from run1, whose blocker matched a listed clientId.
   */
  const QUEUE_TIMEOUT =
    "invalid_request: Exec failed: Delegation checkout timed out. Server details: checkout of inode InodeId(0xffedc002) by client ClientIdV1(6466630794557318848) timed out after 12000 ms in the delegation queue; last observed blocker: target inode InodeId(0xffedc002) is delegated to client ClientIdV1(3420008345729305296)";

  it.skip("extracts the requesting client, not the blocker, from a queue timeout", () => {
    const failure = classify(new Error(QUEUE_TIMEOUT), { checkout: true });
    expect(failure.kind).toBe("conflict");
    expect(failure.requesterClientId).toBe("6466630794557318848");
  });

  it.skip("leaves the requester undefined when the message names none", () => {
    expect(
      classify(new Error("invalid_request: Exec failed: Delegation checkout timed out.")).requesterClientId,
    ).toBeUndefined();
    expect(
      classify(new Error("container_failed: Exec failed: initialization failed")).requesterClientId,
    ).toBeUndefined();
  });
});

describe("host delegation adapter", () => {
  it("lists delegations and revokes an exact clientId/inodeId pair", async () => {
    const listDelegations = vi.fn(async () => [
      { clientId: "c1", inodeId: 10, path: "project", isPending: false, isOrphaned: true },
      { clientId: "c2", inodeId: 20, isPending: false, isOrphaned: false },
    ]);
    const revokeDelegation = vi.fn(async () => undefined);
    const disk = { listDelegations, revokeDelegation };
    const get = vi.fn(async () => disk);
    const client = { disks: { get } } as unknown as Archil;
    const backend = new ArchilDelegations(client, "dsk-1");
    await expect(backend.list()).resolves.toEqual([
      { clientId: "c1", inodeId: 10, path: "project", isPending: false, isOrphaned: true },
      { clientId: "c2", inodeId: 20, isPending: false, isOrphaned: false },
    ]);
    await backend.revoke({ clientId: "c1", inodeId: 10 });
    expect(get).toHaveBeenCalledTimes(1);
    expect(revokeDelegation).toHaveBeenCalledWith({ clientId: "c1", inodeId: 10 });

    const failingClient = {
      disks: {
        get: async () => ({
          listDelegations: async () => {
            throw new Error("list denied");
          },
          revokeDelegation: async () => undefined,
        }),
      },
    } as unknown as Archil;
    const failing = new ArchilDelegations(failingClient, "dsk-1");
    await expect(failing.list()).rejects.toBeInstanceOf(ProviderError);
  });
});

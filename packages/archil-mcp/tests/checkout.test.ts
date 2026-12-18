/**
 * Exercises checkout path normalization and provider delegation path mapping.
 *
 * @summary Unit tests for checkout path policy
 */
import { describe, expect, it } from "vitest";
import {
  type CheckoutHolder,
  delegationWorkspacePath,
  MAX_CHECKOUT_PATHS,
  normalizeCheckoutPaths,
  renderHolders,
  requestedPathsText,
} from "../src/checkout.js";
import { DomainError } from "../src/errors.js";

describe("normalizeCheckoutPaths", () => {
  it("treats undefined and an empty list as no checkouts", () => {
    expect(normalizeCheckoutPaths(undefined)).toEqual([]);
    expect(normalizeCheckoutPaths([])).toEqual([]);
  });

  it("normalizes relative and absolute paths and sorts them by disk-relative path", () => {
    expect(normalizeCheckoutPaths(["z", "/mnt/archil/b/../a", "./z/../c//d", "path with space"])).toEqual([
      { absolute: "/mnt/archil/a", relative: "a", segments: ["a"], requested: "/mnt/archil/b/../a" },
      { absolute: "/mnt/archil/c/d", relative: "c/d", segments: ["c", "d"], requested: "./z/../c//d" },
      {
        absolute: "/mnt/archil/path with space",
        relative: "path with space",
        segments: ["path with space"],
        requested: "path with space",
      },
      { absolute: "/mnt/archil/z", relative: "z", segments: ["z"], requested: "z" },
    ]);
  });

  it("accepts a path whose .. stays under the mount", () => {
    expect(normalizeCheckoutPaths(["a/b/../c"]).map((path) => path.relative)).toEqual(["a/c"]);
    expect(normalizeCheckoutPaths(["/mnt/archil/a/b/../../c"]).map((path) => path.relative)).toEqual(["c"]);
  });

  it.each([
    "",
    ".",
    "..",
    "/",
    "/mnt/archil",
    "/mnt/archil/",
    "/mnt/archil/.",
    "/mnt/archil-other",
    "/etc/passwd",
    "../escape",
    "a/../../escape",
    "/mnt/archil/../escape",
    ".archil",
    "./.archil/data",
    "/mnt/archil/.archil",
    "a\u0000b",
  ])("rejects %j with INVALID_ARGUMENT", (path) => {
    try {
      normalizeCheckoutPaths([path]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe("INVALID_ARGUMENT");
    }
  });

  it("rejects duplicates after normalization and nested paths", () => {
    expect(() => normalizeCheckoutPaths(["foo", "/mnt/archil/foo"])).toThrow(DomainError);
    expect(() => normalizeCheckoutPaths(["foo", "foo/bar"])).toThrow(DomainError);
    expect(() => normalizeCheckoutPaths(["foo/bar", "foo"])).toThrow(DomainError);
    expect(() => normalizeCheckoutPaths(["foobar", "foo"])).not.toThrow();
  });

  it("enforces the path count and length limits", () => {
    const many = Array.from({ length: MAX_CHECKOUT_PATHS + 1 }, (_, index) => `p${String(index)}`);
    expect(() => normalizeCheckoutPaths(many)).toThrow(DomainError);
    expect(normalizeCheckoutPaths(many.slice(0, MAX_CHECKOUT_PATHS))).toHaveLength(MAX_CHECKOUT_PATHS);
    expect(() => normalizeCheckoutPaths(["a".repeat(4097)])).toThrow(DomainError);
    expect(normalizeCheckoutPaths(["a".repeat(4096)])).toHaveLength(1);
  });
});

describe("delegationWorkspacePath", () => {
  it("maps provider paths into canonical workspace paths", () => {
    expect(delegationWorkspacePath("/")).toBe("/mnt/archil");
    expect(delegationWorkspacePath("")).toBe("/mnt/archil");
    expect(delegationWorkspacePath("/mnt/archil")).toBe("/mnt/archil");
    expect(delegationWorkspacePath("src/app.ts")).toBe("/mnt/archil/src/app.ts");
    expect(delegationWorkspacePath("/mnt/archil/src/../app.ts")).toBe("/mnt/archil/app.ts");
    expect(delegationWorkspacePath("/other/path")).toBeUndefined();
    expect(delegationWorkspacePath("/mnt/archil/../other")).toBeUndefined();
    expect(delegationWorkspacePath("../other")).toBeUndefined();
    expect(delegationWorkspacePath(undefined)).toBeUndefined();
  });
});

describe("renderHolders", () => {
  const running: CheckoutHolder = {
    executionId: "exe-a",
    label: "tests",
    status: "running",
    runningSeconds: 12,
    own: true,
  };

  it("marks an own running holder and offers terminate_process for it", () => {
    expect(renderHolders({ holders: [running], otherClients: 0 }, 5)).toEqual({
      text: 'exe-a "tests" (running for 12 s; started through this server)',
      terminate: " If you no longer need exe-a, stop it with terminate_process.",
    });
  });

  it("asks to wait, never to terminate, for an own holder that ended or whose outcome is unknown", () => {
    const rendered = renderHolders(
      {
        holders: [
          { executionId: "exe-b", status: "exited", runningSeconds: 3, own: true },
          { executionId: "exe-c", status: "unknown", runningSeconds: 40, own: true },
        ],
        otherClients: 0,
      },
      5,
    );
    expect(rendered.text).toBe(
      "exe-b (exited for 3 s, cleanup not yet confirmed; started through this server) and exe-c (unknown for 40 s, outcome unknown; started through this server)",
    );
    expect(rendered.terminate).toBe(" For exe-b and exe-c, wait; their cleanup is still being confirmed.");
  });

  it("does not offer terminate_process for a holder not started through this server", () => {
    const rendered = renderHolders({ holders: [{ ...running, own: false }], otherClients: 0 }, 5);
    expect(rendered).toEqual({ text: 'exe-a "tests" (running for 12 s)', terminate: "" });
  });

  it("counts holders past the limit and clients it cannot map", () => {
    const holders: CheckoutHolder[] = ["exe-a", "exe-1", "exe-2", "exe-3"].map((executionId) => ({
      executionId,
      status: "running",
      runningSeconds: 12,
      own: true,
    }));
    expect(renderHolders({ holders, otherClients: 2 }, 1).text).toBe(
      "exe-a (running for 12 s; started through this server), 3 more executions and 2 other clients",
    );
    expect(renderHolders({ holders: [], otherClients: 1 }, 5).text).toBe("another client");
  });

  it("says another client when no holder could be identified", () => {
    expect(renderHolders({ holders: [], otherClients: 0 }, 5)).toEqual({ text: "another client", terminate: "" });
  });
});

describe("requestedPathsText", () => {
  it("names every path that fits, quoted as spelled", () => {
    expect(requestedPathsText(["./a/", "b"])).toBe('"./a/", "b"');
  });

  it("always names the first path and counts the rest once the budget is spent", () => {
    const long = Array.from({ length: 6 }, (_, index) => `p${index}/${"s".repeat(189)}`);
    expect(requestedPathsText(long)).toBe(`${JSON.stringify(long[0])} and 5 more paths`);
    expect(requestedPathsText([`a${"x".repeat(150)}`, `b${"x".repeat(150)}`])).toMatch(/ and 1 more path$/u);
  });

  it("cuts a first path that alone exceeds the byte budget at a character boundary and marks the cut", () => {
    const text = requestedPathsText(["漢".repeat(200), "b"]);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(240 + " and 1 more path".length);
    expect(text).toMatch(/^"漢+…" and 1 more path$/u);
  });
});

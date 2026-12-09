import { describe, expect, it } from "vitest";
import { DomainError } from "../src/errors.js";
import { absoluteFromKey, isReserved, resolveWorkspacePath } from "../src/paths.js";

/**
 * Checks how user-supplied paths map to object keys under `/mnt/archil`, including normalisation,
 * escapes from the workspace and the reserved provider namespace.
 *
 * @summary Tests for workspace path resolution and reserved-path detection
 */

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof DomainError ? error.code : "OTHER";
  }
  return undefined;
}

describe("resolveWorkspacePath", () => {
  it.each([
    [".", "/mnt/archil", ""],
    ["/mnt/archil", "/mnt/archil", ""],
    ["/mnt/archil/", "/mnt/archil", ""],
    ["notes/a.txt", "/mnt/archil/notes/a.txt", "notes/a.txt"],
    ["/mnt/archil/notes/a.txt", "/mnt/archil/notes/a.txt", "notes/a.txt"],
    ["./notes//./a.txt", "/mnt/archil/notes/a.txt", "notes/a.txt"],
    ["a/b/../c", "/mnt/archil/a/c", "a/c"],
    ["with space/é ü.txt", "/mnt/archil/with space/é ü.txt", "with space/é ü.txt"],
    ["%2e%2e/x", "/mnt/archil/%2e%2e/x", "%2e%2e/x"],
    ["~/x", "/mnt/archil/~/x", "~/x"],
  ])("resolves %j", (raw, absolute, key) => {
    const resolved = resolveWorkspacePath(raw);
    expect(resolved.absolute).toBe(absolute);
    expect(resolved.key).toBe(key);
    expect(resolved.segments.join("/")).toBe(key);
  });

  it.each(["/etc/passwd", "/mnt/archil-other/x", "/mnt", "..", "a/../..", "/mnt/archil/../etc", "../x"])(
    "rejects %j as UNSUPPORTED_PATH",
    (raw) => {
      expect(code(() => resolveWorkspacePath(raw))).toBe("UNSUPPORTED_PATH");
    },
  );

  it("rejects NUL", () => {
    expect(code(() => resolveWorkspacePath("a\0b"))).toBe("INVALID_ARGUMENT");
  });

  it("reserves only .archil directly under the disk root, as Archil does", () => {
    expect(isReserved(resolveWorkspacePath(".archil/x"))).toBe(true);
    expect(isReserved(resolveWorkspacePath("/mnt/archil/.archil"))).toBe(true);
    expect(isReserved(resolveWorkspacePath("a/.archil"))).toBe(false);
    expect(isReserved(resolveWorkspacePath("a/.archilx"))).toBe(false);
  });

  it("maps keys back to absolute paths", () => {
    expect(absoluteFromKey("")).toBe("/mnt/archil");
    expect(absoluteFromKey("dir/")).toBe("/mnt/archil/dir");
    expect(absoluteFromKey("a/b.txt")).toBe("/mnt/archil/a/b.txt");
  });
});

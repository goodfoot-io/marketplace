/**
 * Checks the in-memory edit engine behind edit_file: ordered exact replacement,
 * changed-line tracking through later edits, and the miss and ambiguity errors.
 *
 * @summary Unit tests for applyEdits
 */

import { describe, expect, it } from "vitest";
import { applyEdits, MAX_CHANGED_RANGES } from "../src/edit.js";
import { DomainError } from "../src/errors.js";

const one = (oldText: string, newText: string, replaceAll = false) => ({ oldText, newText, replaceAll });

function failure(run: () => unknown): DomainError {
  try {
    run();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}

describe("applyEdits", () => {
  it("tracks changed lines through edits that shift earlier ones", () => {
    const text = "a\nb\nc\nd\ne\n";
    const outcome = applyEdits(text, [one("d", "d1\nd2"), one("a\n", "")], "/mnt/archil/f");
    expect(outcome.text).toBe("b\nc\nd1\nd2\ne\n");
    // The deletion leaves an empty region at the start of line 1; the replacement moved up a line.
    expect(outcome.changedLines).toEqual([
      [1, 1],
      [3, 4],
    ]);
    expect(outcome.replacements).toBe(2);
  });

  it("merges a later edit that rewrites an earlier replacement", () => {
    const outcome = applyEdits("x\ny\nz\n", [one("y", "Y"), one("x\nY", "X\nY!")], "/mnt/archil/f");
    expect(outcome.text).toBe("X\nY!\nz\n");
    expect(outcome.changedLines).toEqual([[1, 2]]);
  });

  it("replaces every occurrence with replaceAll and caps the reported ranges", () => {
    const text = "k\n\n".repeat(80);
    const outcome = applyEdits(text, [one("k", "v", true)], "/mnt/archil/f");
    expect(outcome.replacements).toBe(80);
    expect(outcome.changedLines).toHaveLength(MAX_CHANGED_RANGES);
    expect(outcome.changedLines[1]).toEqual([3, 3]);
  });

  it("matches exactly, with no whitespace or line-ending normalization", () => {
    expect(failure(() => applyEdits("a\r\nb", [one("a\nb", "x")], "/mnt/archil/f")).code).toBe("EDIT_NO_MATCH");
    expect(failure(() => applyEdits("\tx", [one("    x", "y")], "/mnt/archil/f")).message).toContain(
      "except for whitespace",
    );
  });

  it("names the failing edit and says the earlier edits were applied to its text", () => {
    const error = failure(() => applyEdits("abc", [one("b", "B"), one("b", "x")], "/mnt/archil/f"));
    expect(error.code).toBe("EDIT_NO_MATCH");
    expect(error.message).toContain("edits[1]");
    expect(error.message).toContain("as the earlier edits left it");
  });

  it("lists the lines of an ambiguous match", () => {
    const error = failure(() => applyEdits("q\nq\nr\nq\n", [one("q", "Q")], "/mnt/archil/f"));
    expect(error.code).toBe("EDIT_AMBIGUOUS");
    expect(error.result()).toMatchObject({ editIndex: 0, matchCount: 3, matchLines: [1, 2, 4] });
  });

  it("redacts credentials quoted from the file", () => {
    const error = failure(() =>
      applyEdits("token = key-abcdefghijklmnop\n", [one("token = key-zzz", "x")], "/mnt/archil/f"),
    );
    expect(String(error.result().nearestLines)).toContain("key-<redacted>");
  });
});

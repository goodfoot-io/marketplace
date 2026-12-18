/**
 * Verifies handle resolution order, the suffix length boundary, ambiguity
 * across labels, suffixes and instances, and near-miss candidates.
 *
 * @summary Unit tests for execution handle resolution
 */

import { describe, expect, it } from "vitest";
import { DomainError } from "../src/errors.js";
import { type HandleCandidate, MIN_SUFFIX_LENGTH, resolveHandleReference } from "../src/execution-handles.js";

const rec = (executionId: string, label: string | null = null, serverInstanceId = "a"): HandleCandidate => ({
  executionId,
  label,
  status: "running",
  serverInstanceId,
});
const resolve = (reference: string, current: HandleCandidate[], persisted: HandleCandidate[] = []) =>
  resolveHandleReference(reference, current, persisted, (t) => t);
const failure = (fn: () => unknown): DomainError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
};

describe("resolveHandleReference", () => {
  it("uses 6 as the minimum suffix length", () => {
    expect(MIN_SUFFIX_LENGTH).toBe(6);
  });

  it("matches an exact ID in either source", () => {
    const a = rec("exe-aaa-abcdef123456");
    const b = rec("exe-bbb-zzzzzz654321", null, "b");
    expect(resolve(a.executionId, [a], [b])).toEqual({ kind: "exact", target: a });
    expect(resolve(b.executionId, [a], [b])).toEqual({ kind: "exact", target: b });
  });

  it("lets an exact ID beat a label or suffix that matches another execution", () => {
    const target = rec("exe-aaa-abcdef123456");
    const decoy = rec("exe-aaa-other0000000", target.executionId);
    expect(resolve(target.executionId, [decoy, target])).toEqual({ kind: "exact", target });
  });

  it("matches a label among this instance's records", () => {
    const a = rec("exe-aaa-abcdef123456", "build");
    expect(resolve("build", [a])).toEqual({ kind: "label", target: a });
  });

  it("ignores labels of persisted records", () => {
    const old = rec("exe-bbb-zzzzzz654321", "build", "b");
    expect(failure(() => resolve("build", [], [old])).code).toBe("EXECUTION_NOT_FOUND");
  });

  it("accepts a 6-character suffix and rejects a 5-character one", () => {
    const a = rec("exe-aaa-abcdef123456");
    expect(resolve("123456", [a])).toEqual({ kind: "suffix", target: a });
    expect(failure(() => resolve("23456", [a])).code).toBe("EXECUTION_NOT_FOUND");
  });

  it("resolves a suffix found only in the persisted source", () => {
    const old = rec("exe-bbb-zzzzzz654321", null, "b");
    expect(resolve("654321", [], [old])).toEqual({ kind: "suffix", target: old });
  });

  it("is ambiguous when a label and a suffix match different executions", () => {
    const a = rec("exe-aaa-abcdef123456", "123456");
    const b = rec("exe-aaa-qqqqqq123456");
    const error = failure(() => resolve("123456", [a, b]));
    expect(error.code).toBe("EXECUTION_AMBIGUOUS");
    expect(error.context.candidates).toEqual([a, b]);
  });

  it("counts one execution once when label and suffix both match it", () => {
    const a = rec("exe-aaa-abcdef123456", "123456");
    expect(resolve("123456", [a]).target).toBe(a);
  });

  it("is ambiguous when a suffix matches executions of two instances", () => {
    const a = rec("exe-aaa-abcdef123456");
    const b = rec("exe-bbb-zzzzzz123456", null, "b");
    const error = failure(() => resolve("123456", [a], [b]));
    expect(error.code).toBe("EXECUTION_AMBIGUOUS");
    expect(error.context.candidates).toEqual([a, b]);
  });

  it("does not double count the same execution present in both sources", () => {
    const a = rec("exe-aaa-abcdef123456");
    expect(resolve("123456", [a], [{ ...a }]).kind).toBe("suffix");
  });

  it("lists near-miss candidates for an unknown reference, nearest first, at most 5", () => {
    const records = ["abcdef", "abcdex", "abcdxx", "abcdfe", "abcdez", "abcdeh", "zzzzzz"].map((r) =>
      rec(`exe-aaa-${r}`),
    );
    const error = failure(() => resolve("abcdeg", records));
    expect(error.code).toBe("EXECUTION_NOT_FOUND");
    const ids = (error.context.candidates as HandleCandidate[]).map((c) => c.executionId);
    expect(ids).toHaveLength(5);
    expect(ids[0]).toBe("exe-aaa-abcdef");
    expect(ids).not.toContain("exe-aaa-zzzzzz");
  });

  it("includes labels within edit distance 2 as candidates", () => {
    const a = rec("exe-aaa-abcdef123456", "build");
    const error = failure(() => resolve("biuld", [a]));
    expect(error.context.candidates).toEqual([a]);
  });

  it("offers the ID whose end a mistyped, shortened or lengthened suffix means", () => {
    const a = rec("exe-aaa-0123456789abcdef");
    const other = rec("exe-aaa-fedcba9876543210");
    for (const typo of ["89abcdff", "89abdef", "89abccdef"])
      expect(failure(() => resolve(typo, [a, other])).context.candidates, typo).toEqual([a]);
  });

  it("returns an empty candidate list when nothing is close", () => {
    const a = rec("exe-aaa-abcdef123456", "build");
    expect(failure(() => resolve("nothing-like-it", [a])).context.candidates).toEqual([]);
  });
});

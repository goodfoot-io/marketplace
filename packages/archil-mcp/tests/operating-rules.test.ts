/**
 * Pins the operating rules the server publishes: the contract version that
 * identifies a session's tool contract.
 *
 * @summary Tests for the derived contract version
 */

import { describe, expect, it } from "vitest";
import { contractVersion, hashContract, type ToolContract } from "../src/contract-version.js";

const BASE: ToolContract = {
  names: ["read_file", "glob"],
  descriptions: { read_file: "Read a file.", glob: "Find files." },
  schemas: { read_file: { type: "object", properties: { path: { type: "string" } } }, glob: { type: "object" } },
};

describe("contract version", () => {
  it("is 8 hex digits and stable across calls", () => {
    expect(contractVersion()).toMatch(/^[0-9a-f]{8}$/u);
    expect(contractVersion()).toBe(contractVersion());
    expect(hashContract(BASE)).toBe(hashContract(structuredClone(BASE)));
  });

  it("changes when a name, a description or a schema property changes", () => {
    const base = hashContract(BASE);
    expect(hashContract({ ...BASE, names: ["read_file", "find"] })).not.toBe(base);
    expect(hashContract({ ...BASE, descriptions: { ...BASE.descriptions, glob: "Find files by pattern." } })).not.toBe(
      base,
    );
    expect(
      hashContract({
        ...BASE,
        schemas: { ...BASE.schemas, read_file: { type: "object", properties: { file: { type: "string" } } } },
      }),
    ).not.toBe(base);
  });

  it("ignores object key order", () => {
    expect(hashContract({ schemas: BASE.schemas, descriptions: BASE.descriptions, names: BASE.names })).toBe(
      hashContract(BASE),
    );
  });
});

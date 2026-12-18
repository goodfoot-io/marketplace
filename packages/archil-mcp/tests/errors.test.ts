/**
 * Verifies that error details are redacted and bounded to the small
 * model-facing budget while short errors stay unchanged.
 *
 * @summary Unit tests for error detail sanitization and truncation
 */

import { describe, expect, it } from "vitest";
import { classify } from "../src/adapters/archil.js";
import { TOOL_NAMES } from "../src/contracts.js";
import { boundErrorDetail, DEFAULT_RECOVERY, DomainError, ERROR_DETAIL_BYTES } from "../src/errors.js";

describe("error detail bounds", () => {
  it("leaves short details unchanged", () => {
    expect(boundErrorDetail("missing file")).toBe("missing file");
    const error = new DomainError("NOT_FOUND", "/mnt/archil/a does not exist.");
    expect(error.message).toBe("/mnt/archil/a does not exist.");
    expect(error.recovery).toBe("Check the path with list_files or glob.");
  });

  it("truncates long messages, recoveries and context strings with a marker", () => {
    const long = "x".repeat(5000);
    const detail = boundErrorDetail(long);
    expect(Buffer.byteLength(detail, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(detail.endsWith("… (truncated)")).toBe(true);
    const error = new DomainError("OUTCOME_UNKNOWN", long, {
      recovery: long,
      context: { detail: long, nested: { detail: long }, items: [long] },
    });
    const result = error.result() as {
      detail: string;
      nested: { detail: string };
      items: string[];
      error: { message: string; recovery: string };
    };
    expect(Buffer.byteLength(result.error.message, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(Buffer.byteLength(result.error.recovery, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(result.detail.endsWith("… (truncated)")).toBe(true);
    expect(result.nested.detail.endsWith("… (truncated)")).toBe(true);
    expect(result.items[0]?.endsWith("… (truncated)")).toBe(true);
  });

  it("bounds provider error messages during classification", () => {
    const classified = classify(new Error(`internal_server_error: ${"x".repeat(2000)}`));
    expect(classified.kind).toBe("unavailable");
    expect(Buffer.byteLength(classified.message, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(classified.message.endsWith("… (truncated)")).toBe(true);
  });

  it("keeps UTF-8 boundaries valid and redacts credentials before truncating", () => {
    const secret = "key-abcdefghijklmnop";
    const detail = boundErrorDetail(`${"é".repeat(1000)} ${secret}`);
    expect(Buffer.byteLength(detail, "utf8")).toBeLessThanOrEqual(ERROR_DETAIL_BYTES);
    expect(detail).not.toContain("�");
    const secretFirst = boundErrorDetail(`${secret} ${"é".repeat(1000)}`);
    expect(secretFirst).not.toContain(secret);
    expect(secretFirst).toContain("key-<redacted>");
  });
});

describe("default recovery", () => {
  const entries = Object.entries(DEFAULT_RECOVERY);

  it("never names an action no tool performs or tells a caller to drop expectedEtag", () => {
    for (const [code, recovery] of entries) {
      expect(recovery, code).not.toContain("exec_command in the holding execution");
      expect(recovery, code).not.toContain("without expectedEtag");
      expect(recovery, code).not.toMatch(/(drop|omit|remove)\b[^.]*expectedEtag/iu);
    }
  });

  it("names only tools this server has", () => {
    const tools = new Set<string>(TOOL_NAMES);
    for (const [code, recovery] of entries)
      for (const name of recovery.match(/\b[a-z]+(?:_[a-z]+)+\b/gu) ?? [])
        expect(tools.has(name), `${code}: ${name}`).toBe(true);
  });

  it("offers a checkout conflict only waiting, a longer checkoutWaitSeconds or other paths", () => {
    expect(DEFAULT_RECOVERY.DELEGATION_CONFLICT).toBe(
      "Retry after the holder finishes, pass a longer checkoutWaitSeconds, or use paths outside its checkout.",
    );
  });
});

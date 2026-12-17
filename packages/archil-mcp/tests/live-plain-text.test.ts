import { describe, expect, it } from "vitest";
import { parseToolText } from "./live/plain-text.js";

/**
 * Checks the live suites' plain-text parser on the one decision it makes before
 * parsing: whether an execution result is compact or verbose. It runs in the
 * ordinary suite because the live suites need Archil credentials.
 *
 * @summary Unit tests for verbose-versus-compact detection in the live result parser
 */

describe("live plain-text parser", () => {
  it("keeps a compact result compact when its output prints Status: and Record: lines", () => {
    const text = [
      "Execution: exe-0123456789ab-0011223344556677",
      "Exited with code 0 in 0.2s",
      "Output:",
      "header",
      "Status: x",
      "Record: y",
    ].join("\n");
    const result = parseToolText("read_process", text, false);
    expect(result.executionId).toBe("exe-0123456789ab-0011223344556677");
    expect(result.status).toBe("exited");
    expect(result.exitCode).toBe(0);
    expect(result).not.toHaveProperty("serverInstanceId");
  });

  it("recognises a verbose result by the Status: and Record: lines of its header", () => {
    const text = [
      "Execution: exe-0123456789ab-0011223344556677",
      "Record: operation op-1; server srv-1",
      "Status: Exited with code 0 in 0.2s",
      "Output:",
    ].join("\n");
    expect(parseToolText("read_process", text, false)).toMatchObject({ serverInstanceId: "srv-1", status: "exited" });
  });
});

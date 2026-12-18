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
      "Execution exe-0123456789ab-0011223344556677 is the handle for this run; final result; nothing after this page",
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
    expect(result.observationComplete).toBe(true);
  });

  it("reads the handle line, Run and Shown lines, and keeps the tail out of the head output", () => {
    const id = "exe-0123456789ab-0011223344556677";
    const text = [
      `Execution ${id} (label: build) is the handle for this run; final result; the rest: read_process executionId=${id} cursor=AQE`,
      "Exited with code 2 in 8.1s",
      "Run: 2 vCPU, 4096 MiB; operationId op-1",
      `Shown: bytes 0–10 of 40, then the last 6 bytes (34–40) after the "[… 24 bytes not shown; line break added …]" marker; rest: the call on line 1; end: read_process executionId=${id} from: "end"`,
      "Output:",
      "head line ",
      "[… 24 bytes not shown; line break added …]",
      "tail\n",
    ].join("\n");
    const result = parseToolText("exec_command", text, false);
    expect(result).toMatchObject({
      executionId: id,
      label: "build",
      nextCursor: "AQE",
      operationId: "op-1",
      resources: { vcpuCount: 2, memSizeMib: 4096 },
      shownTo: 10,
      unreadBytes: 30,
      hasMoreOutput: true,
      output: [{ stream: "stdout", data: "head line " }],
      tail: { from: 34, to: 40, output: [{ stream: "stdout", data: "tail\n" }] },
    });
    expect(result).not.toHaveProperty("observationComplete");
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

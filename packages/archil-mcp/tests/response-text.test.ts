/**
 * Covers the model-visible plain-text contract for every tool result shape:
 * the actionability-reviewed v2 examples, running and terminal execution
 * states, verbose records, paging, files, listings, errors and byte budgets.
 *
 * @summary Plain-text rendering tests for every tool result state
 */

import { describe, expect, it } from "vitest";
import { signalExitReason, signalledExitReason } from "../src/execution-manager.js";
import { renderResult, renderStatusLine } from "../src/response-text.js";
import { resultBytes, textBytes } from "../src/result-budget.js";
import { parseToolText } from "./live/plain-text.js";

const EXECUTION_ID = "exe-7f3a1c9e2b4d-9a8b7c6d5e4f3a2b";
const CURSOR = "AQAAAA4B7hQw9xYp2LmN";

function execution(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    resultKind: "execution",
    executionId: EXECUTION_ID,
    status: "exited",
    exitCode: 0,
    elapsedSeconds: 0.2,
    totalOutputBytes: 0,
    hasMoreOutput: false,
    nextCursor: CURSOR,
    output: [],
    ...extra,
  };
}

function compactState(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "running",
    exitCode: null,
    elapsedSeconds: 2,
    totalOutputBytes: 0,
    hasMoreOutput: false,
    nextCursor: CURSOR,
    output: [],
    ...extra,
  };
}

describe("v2 plain-text examples", () => {
  it.each([
    [
      "exec_command",
      execution({
        exitCode: 0,
        elapsedSeconds: 0.2,
        totalOutputBytes: 6,
        output: [{ stream: "stdout", data: "hello\n" }],
      }),
      [`Execution: ${EXECUTION_ID}`, "Exited with code 0 in 0.2s", "Output:", "hello", ""].join("\n"),
    ],
    [
      "read_process",
      execution({
        status: "running",
        exitCode: null,
        elapsedSeconds: 2,
        totalOutputBytes: 18,
        unreadBytes: 12,
        hasMoreOutput: true,
        output: [{ stream: "stdout", data: "hello\n" }],
      }),
      [
        `Execution: ${EXECUTION_ID}`,
        "Running for 2s; 12 bytes unread",
        `Next cursor: ${CURSOR}`,
        "Output:",
        "hello",
        "",
      ].join("\n"),
    ],
    [
      "write_stdin",
      {
        resultKind: "input",
        executionId: EXECUTION_ID,
        writeId: "wr-1a2b3c4d5e6f7a8b",
        deliveryStatus: "handedOff",
        ...compactState({
          status: "running",
          exitCode: null,
          stdinOpen: true,
          elapsedSeconds: 0.7,
          totalOutputBytes: 11,
          hasMoreOutput: false,
          nextCursor: "AQAAAAkA3f9Kx2mZq7Lp",
          output: [{ stream: "stdout", data: "42\n>>> " }],
        }),
      },
      [
        `Execution: ${EXECUTION_ID}`,
        "Input wr-1a2b3c4d5e6f7a8b handed off; still running (0.7s elapsed), stdin open",
        "Next cursor: AQAAAAkA3f9Kx2mZq7Lp",
        "Output:",
        "42",
        ">>> ",
      ].join("\n"),
    ],
    [
      "terminate_process",
      execution({
        exitCode: null,
        stopRequested: "user",
        stopReason: "user",
        exitReason: "The command and its environment were stopped on request.",
        elapsedSeconds: 1.8,
        durability: {
          status: "unverified",
          detail: "The command was stopped before completing; writes it had not flushed with fsync may be lost.",
        },
        totalOutputBytes: 8,
        output: [{ stream: "stdout", data: "working\n" }],
      }),
      [
        `Execution: ${EXECUTION_ID}`,
        "Stopped on request after 1.8s",
        "Durability unverified: the command was stopped before completing; writes it had not flushed with fsync may be lost.",
        "Output:",
        "working",
        "",
      ].join("\n"),
    ],
    [
      "list_processes",
      {
        resultKind: "listing",
        serverInstanceId: "srv-7f3a1c9e2b4d5678",
        executions: [
          {
            executionId: EXECUTION_ID,
            label: "dev server",
            commandSummary: "npm run dev",
            status: "running",
            exitCode: null,
            stdinOpen: true,
            elapsedSeconds: 12.4,
            totalOutputBytes: 812,
          },
        ],
      },
      [
        "Executions:",
        `- ${EXECUTION_ID} (dev server): npm run dev`,
        "  running for 12.4s, stdin open, 812 bytes output",
      ].join("\n"),
    ],
    [
      "read_file",
      {
        resultKind: "file",
        path: "/mnt/archil/src/app.ts",
        encoding: "utf8",
        content: "export const answer = 42;\n",
        sizeBytes: 26,
        etag: "97f9a8791605a8972c69cda67ae11f8e",
        lastModified: "2026-12-15T17:40:00.000Z",
        startLine: 1,
        endLine: 1,
        totalLines: 1,
        truncated: false,
      },
      [
        "Path: /mnt/archil/src/app.ts",
        "Line 1 of 1, 26 bytes",
        "ETag: 97f9a8791605a8972c69cda67ae11f8e",
        "Modified: 2026-12-15T17:40:00.000Z",
        "Content:",
        "export const answer = 42;",
        "",
      ].join("\n"),
    ],
    [
      "write_file",
      {
        resultKind: "file",
        path: "/mnt/archil/new.txt",
        sizeBytes: 6,
        mode: 420,
        etag: "b1946ac92492d2347c6235b4d2611184",
      },
      ["Wrote 6 bytes to /mnt/archil/new.txt; mode 420 (0644)", "ETag: b1946ac92492d2347c6235b4d2611184"].join("\n"),
    ],
    [
      "edit_file",
      {
        resultKind: "file",
        path: "/mnt/archil/src/app.ts",
        sizeBytes: 26,
        mode: 420,
        etag: "f75c48d41b1e8464d392bb6218dd7885",
        replacements: 1,
        changedLines: [[1, 1]],
      },
      [
        "Edited /mnt/archil/src/app.ts: 1 replacement, changed line 1",
        "26 bytes; mode 420 (0644); ETag: f75c48d41b1e8464d392bb6218dd7885",
      ].join("\n"),
    ],
    [
      "list_files",
      {
        resultKind: "files",
        path: "/mnt/archil",
        recursive: false,
        entries: [
          {
            path: "/mnt/archil/src",
            kind: "directory",
            sizeBytes: null,
            lastModified: "2026-12-15T17:40:00.000Z",
          },
          {
            path: "/mnt/archil/README.md",
            kind: "file",
            sizeBytes: 1280,
            lastModified: "2026-12-15T16:00:00.000Z",
          },
        ],
      },
      [
        "Immediate listing of /mnt/archil:",
        "- /mnt/archil/src — directory, modified 2026-12-15T17:40:00.000Z",
        "- /mnt/archil/README.md — file, 1280 bytes, modified 2026-12-15T16:00:00.000Z",
      ].join("\n"),
    ],
    [
      "stat_file",
      {
        resultKind: "file",
        path: "/mnt/archil/README.md",
        kind: "file",
        sizeBytes: 1280,
        etag: "6c1f4a2b9d8e7f6a5b4c3d2e1f0a9b8c",
        lastModified: "2026-12-15T16:00:00.000Z",
        contentType: "text/markdown; charset=utf-8",
      },
      [
        "File /mnt/archil/README.md: 1280 bytes, text/markdown; charset=utf-8",
        "ETag: 6c1f4a2b9d8e7f6a5b4c3d2e1f0a9b8c",
        "Modified: 2026-12-15T16:00:00.000Z",
      ].join("\n"),
    ],
    [
      "glob",
      {
        resultKind: "files",
        directory: "/mnt/archil",
        pattern: "**/*.ts",
        paths: ["/mnt/archil/src/app.ts"],
        scannedEntries: 7,
        scanLimitReached: false,
      },
      [
        "Search: **/*.ts in /mnt/archil",
        "Scanned: 7 entries, limit was not reached",
        "Paths:",
        "/mnt/archil/src/app.ts",
      ].join("\n"),
    ],
  ])("renders %s without JSON syntax", (_name, result, expected) => {
    const text = renderResult(result as Record<string, unknown>);
    expect(text).toBe(expected);
    expect(text).not.toContain("resultKind");
    expect(text).not.toContain("structuredContent");
  });
});

describe("compact execution states", () => {
  it("omits the terminal cursor and false details from a complete finished page", () => {
    expect(renderResult(execution({ nextCursor: CURSOR }))).toBe(
      [`Execution: ${EXECUTION_ID}`, "Exited with code 0 in 0.2s"].join("\n"),
    );
  });

  it("keeps the cursor while starting, running, paged, or still settling", () => {
    expect(renderResult(execution({ status: "starting", exitCode: null, elapsedSeconds: 0.5 }))).toBe(
      [`Execution: ${EXECUTION_ID}`, "Starting for 0.5s", `Next cursor: ${CURSOR}`].join("\n"),
    );
    expect(
      renderResult(
        execution({
          status: "starting",
          exitCode: null,
          elapsedSeconds: 35,
          startingForSeconds: 35,
          stdout: undefined,
        }),
      ),
    ).toContain("Still starting after 35s (likely provider fault)");
    expect(renderResult(execution({ status: "running", exitCode: null, elapsedSeconds: 1.2 }))).toBe(
      [`Execution: ${EXECUTION_ID}`, "Running for 1.2s", `Next cursor: ${CURSOR}`].join("\n"),
    );
    expect(
      renderResult(execution({ hasMoreOutput: true, unreadBytes: 4, output: [{ stream: "stdout", data: "x" }] })),
    ).toContain("4 bytes unread");
    expect(
      renderResult(
        execution({
          cleanup: { status: "inProgress", detail: "Stopping the execution environment." },
          durability: { status: "pending", detail: "Shared-disk finalization is not yet observed." },
        }),
      ),
    ).toBe(
      [
        `Execution: ${EXECUTION_ID}`,
        "Exited with code 0 in 0.2s",
        "Cleanup in progress: Stopping the execution environment.",
        "Durability pending: Shared-disk finalization is not yet observed.",
        `Next cursor: ${CURSOR}`,
      ].join("\n"),
    );
  });

  it("shows signal exits, stop reasons, timeout flags and pending stop requests", () => {
    expect(
      renderResult(
        execution({
          exitCode: -1,
          elapsedSeconds: 2,
          exitReason: signalledExitReason(true),
        }),
      ),
    ).toBe(
      [
        `Execution: ${EXECUTION_ID}`,
        "Ended by signal (exit code -1) after 2s: A signal ended the command, and Archil reports this as exit code -1 without naming the signal (the command ran kill, pkill or killall, which may have stopped its own shell)",
      ].join("\n"),
    );
    expect(
      renderResult(execution({ exitCode: 135, elapsedSeconds: 2, exitReason: signalExitReason(135) ?? "missing" })),
    ).toBe(
      [
        `Execution: ${EXECUTION_ID}`,
        "Exited with code 135 in 2s: Killed by SIGBUS (signal 7), reported as exit code 135",
      ].join("\n"),
    );
    // A state fact after the reason stays separable: the reason holds no "; " and no closing period.
    expect(
      renderResult(
        execution({
          exitCode: 141,
          elapsedSeconds: 2,
          exitReason: signalExitReason(141) ?? "missing",
          unreadBytes: 12,
        }),
      ),
    ).toContain(
      "Exited with code 141 in 2s: Killed by SIGPIPE (signal 13), reported as exit code 141: a pipeline stage wrote after its reader, such as head, closed, and pipefail makes that the pipeline's status; 12 bytes unread",
    );
  });

  it("parses back a signal reason and the state facts after it with the live result parser", () => {
    for (const [exitCode, exitReason] of [
      [141, signalExitReason(141, true) ?? "missing"],
      [-1, signalledExitReason(true)],
    ] as const) {
      const text = renderResult(execution({ exitCode, elapsedSeconds: 2, exitReason, unreadBytes: 12 }));
      expect(parseToolText("exec_command", text, false)).toMatchObject({ exitCode, exitReason, unreadBytes: 12 });
    }
    // A tail read reports its skipped bytes with a hint, which the parser must still count.
    const tail = renderResult(execution({ exitCode: 3, elapsedSeconds: 2, skippedBytes: 40, unreadBytes: 12 }));
    expect(tail).toContain('40 earlier bytes skipped (from: "start" reads them)');
    expect(parseToolText("read_process", tail, false)).toMatchObject({
      exitCode: 3,
      skippedBytes: 40,
      unreadBytes: 12,
    });
    expect(
      renderResult(
        execution({
          exitCode: null,
          elapsedSeconds: 1,
          stopRequested: "timeout",
          stopReason: "timeout",
          timeoutReached: true,
        }),
      ),
    ).toBe([`Execution: ${EXECUTION_ID}`, "Stopped on timeout after 1s"].join("\n"));
    expect(renderResult(execution({ exitCode: null, stopReason: "shutdown", elapsedSeconds: 3 }))).toContain(
      "Stopped by server shutdown after 3s",
    );
    expect(renderResult(execution({ exitCode: null, stopReason: "interrupted", elapsedSeconds: 3 }))).toContain(
      "Stopped unexpectedly after 3s",
    );
    expect(renderResult(execution({ exitCode: 0, stopRequested: "user", elapsedSeconds: 0.5 }))).toContain(
      "Exited with code 0 in 0.5s; stop requested: user",
    );
    expect(renderResult(execution({ exitCode: 0, timeoutReached: true }))).toContain(
      "Exited with code 0 in 0.2s; timeout reached",
    );
  });

  it("shows failed starts and unknown outcomes with their causes", () => {
    expect(
      renderResult(
        execution({
          status: "failedToStart",
          exitCode: null,
          startError: { code: "BOOTSTRAP_FAILED", message: "The guest bootstrap failed." },
        }),
      ),
    ).toBe(
      [`Execution: ${EXECUTION_ID}`, "Failed to start: BOOTSTRAP_FAILED — The guest bootstrap failed."].join("\n"),
    );
    expect(
      renderResult(
        execution({
          status: "unknown",
          exitCode: null,
          exitReason: "The provider connection closed before the exit status was observed.",
        }),
      ),
    ).toBe(
      [
        `Execution: ${EXECUTION_ID}`,
        "Outcome unknown after 0.2s: The provider connection closed before the exit status was observed.",
      ].join("\n"),
    );
  });

  it("shows paging, stdin, cleanup and output-loss facts", () => {
    const text = renderResult(
      execution({
        status: "running",
        exitCode: null,
        elapsedSeconds: 2,
        stdinOpen: true,
        skippedBytes: 40,
        unreadBytes: 12,
        hasMoreOutput: true,
        replayed: true,
        cleanup: { status: "unverified", detail: "Cleanup was not attempted: provider unreachable." },
        outputLoss: { reason: "transcriptLimit", droppedBytes: 2048, exact: true },
        output: [{ stream: "stdout", data: "a\n" }],
      }),
    );
    expect(text).toContain(`Execution: ${EXECUTION_ID} (replayed)`);
    expect(text).toContain(
      'Running for 2s; stdin open; 40 earlier bytes skipped (from: "start" reads them); 12 bytes unread',
    );
    expect(text).toContain("Cleanup unverified: Cleanup was not attempted: provider unreachable.");
    expect(text).toContain("Output loss: 2048 bytes dropped (transcript limit)");
    expect(text).toContain(`Next cursor: ${CURSOR}`);
    expect(
      renderResult(execution({ status: "running", exitCode: null, elapsedSeconds: 2, stdinOpen: false })),
    ).toContain("Running for 2s; stdin closed");
    expect(
      renderResult(
        execution({
          outputLoss: { reason: "globalLimit", droppedBytes: 100, exact: false },
        }),
      ),
    ).toContain("Output loss: ~100 bytes dropped (global limit)");
  });

  it("labels interleaved output streams and preserves raw output", () => {
    const text = renderResult(
      execution({
        output: [
          { stream: "stdout", data: "out\n" },
          { stream: "stderr", data: "err\n" },
          { stream: "stdout", data: "more" },
        ],
      }),
    );
    expect(text).toBe(
      [
        `Execution: ${EXECUTION_ID}`,
        "Exited with code 0 in 0.2s",
        "Output:",
        "[stdout]",
        "out",
        "[stderr]",
        "err",
        "[stdout]",
        "more",
      ].join("\n"),
    );
  });
});

describe("renderStatusLine", () => {
  it.each([
    ["starting", execution({ status: "starting", exitCode: null, elapsedSeconds: 0.5 }), "Starting for 0.5s"],
    [
      "slow to start",
      execution({ status: "starting", exitCode: null, elapsedSeconds: 35, startingForSeconds: 35 }),
      "Still starting after 35s (likely provider fault)",
    ],
    ["running", execution({ status: "running", exitCode: null, elapsedSeconds: 42 }), "Running for 42s"],
    ["exited", execution({ exitCode: 7, elapsedSeconds: 1.5 }), "Exited with code 7 in 1.5s"],
    [
      "stopped on request",
      execution({ exitCode: null, elapsedSeconds: 3, stopReason: "user" }),
      "Stopped on request after 3s",
    ],
  ])("equals the second line of the compact result in the %s state", (_state, record, expected) => {
    expect(renderStatusLine(record)).toBe(expected);
    expect(renderResult(record).split("\n")[1]).toBe(expected);
  });
});

describe("compact input states", () => {
  it("renders custom write states, replay and delivery failure detail", () => {
    expect(
      renderResult({
        resultKind: "input",
        executionId: EXECUTION_ID,
        writeId: "wr-2",
        deliveryStatus: "failed",
        detail: "The execution ended before the input was delivered.",
        ...compactState({ status: "exited", exitCode: 1, elapsedSeconds: 0.4 }),
      }),
    ).toBe(
      [
        `Execution: ${EXECUTION_ID}`,
        "Input wr-2 failed: The execution ended before the input was delivered; exited with code 1 in 0.4s",
      ].join("\n"),
    );
    expect(
      renderResult({
        resultKind: "input",
        executionId: EXECUTION_ID,
        writeId: "wr-3",
        deliveryStatus: "handedOff",
        replayed: true,
        ...compactState({ status: "exited", exitCode: 0, elapsedSeconds: 0.1 }),
      }),
    ).toBe([`Execution: ${EXECUTION_ID}`, "Input wr-3 (replayed) handed off; exited with code 0 in 0.1s"].join("\n"));
    expect(
      renderResult({
        resultKind: "input",
        executionId: EXECUTION_ID,
        writeId: "wr-4",
        deliveryStatus: "indeterminate",
        detail: "The provider did not confirm delivery.",
        ...compactState({ status: "running", exitCode: null, stdinOpen: true, elapsedSeconds: 0.7 }),
      }),
    ).toContain(
      "Input wr-4 delivery indeterminate: The provider did not confirm delivery; still running (0.7s elapsed), stdin open",
    );
  });
});

describe("verbose results", () => {
  it("renders the full execution record without duplicate or false filler", () => {
    const text = renderResult({
      resultKind: "execution",
      executionId: EXECUTION_ID,
      operationId: "op-42",
      serverInstanceId: "srv-1",
      accepted: true,
      status: "exited",
      label: null,
      commandSummary: "echo hi",
      cwd: "/mnt/archil",
      resources: { vcpuCount: 2, memSizeMib: 4096 },
      createdAt: "2026-12-15T00:00:00.000Z",
      startedAt: "2026-12-15T00:00:00.100Z",
      exitedAt: "2026-12-15T00:00:00.200Z",
      deadlineAt: "2026-12-15T00:05:00.000Z",
      elapsedSeconds: 0.2,
      timeoutSeconds: 300,
      timeoutReached: false,
      stopRequested: null,
      stopReason: null,
      exitCode: 0,
      signal: null,
      exitReason: null,
      startError: null,
      stdinOpen: false,
      terminal: true,
      outputClosed: true,
      totalOutputBytes: 6,
      outputLoss: null,
      invalidUtf8Observed: false,
      cleanup: { status: "confirmed", detail: "The execution environment is stopped and deleted." },
      durability: { status: "confirmed", detail: "A clean stop flushed the shared workspace before deletion." },
      completionConfirmed: true,
      retention: { targetSeconds: 3600, expiresAt: "2026-12-15T01:00:00.000Z", expired: false },
      replayed: true,
      readFromCursor: "c0",
      nextCursor: "c1",
      earliestCursor: "c0",
      latestCursor: "c1",
      outputBytes: 6,
      hasMoreOutput: false,
      effectiveWaitSeconds: 0,
      observationComplete: true,
      output: [{ sequence: 1, offset: 2, stream: "stdout", data: "hello\n" }],
    });
    expect(text).toBe(
      [
        `Execution: ${EXECUTION_ID} (replayed)`,
        "Record: operation op-42; server srv-1",
        "Command: echo hi",
        "CWD: /mnt/archil",
        "Resources: 2 vCPU, 4096 MiB, timeout 300s",
        "Times: accepted 2026-12-15T00:00:00.000Z; started 2026-12-15T00:00:00.100Z; exited 2026-12-15T00:00:00.200Z; deadline 2026-12-15T00:05:00.000Z",
        "Status: Exited with code 0 in 0.2s",
        "Flags: terminal output; output closed; completion confirmed",
        "Cleanup confirmed: the execution environment is stopped and deleted.",
        "Durability confirmed: a clean stop flushed the shared workspace before deletion.",
        "Retention: 3600s; expires 2026-12-15T01:00:00.000Z",
        "Page: total 6 bytes; page 6 bytes; read from c0; next c1; earliest c0; latest c1; observation complete",
        "Output:",
        "event 1, stdout, sequence 1, byte offset 2, 6 bytes:",
        "hello\n",
      ].join("\n"),
    );
    expect(text).not.toMatch(/\bnull\b|false|not yet/u);
  });

  it("puts a signal's exit reason in the status line once, for 128+N and for -1", () => {
    const record = (exitCode: number, exitReason: string) => ({
      resultKind: "execution",
      executionId: EXECUTION_ID,
      operationId: "op-42",
      serverInstanceId: "srv-1",
      status: "exited",
      commandSummary: "make",
      elapsedSeconds: 2,
      stopRequested: null,
      stopReason: null,
      exitCode,
      exitReason,
      stateVersion: 3,
      output: [],
    });
    const named = renderResult(record(135, signalExitReason(135) ?? "missing"));
    expect(named).toContain(
      "Status: Exited with code 135 in 2s: Killed by SIGBUS (signal 7), reported as exit code 135",
    );
    expect(named).not.toContain("Exit reason:");
    const unnamed = renderResult(record(-1, signalledExitReason(false)));
    expect(unnamed).toContain(`Status: Ended by signal (exit code -1) after 2s: ${signalledExitReason(false)}`);
    expect(unnamed).not.toContain("Exit reason:");
  });

  it("renders verbose write results with delivery fields and summary", () => {
    const text = renderResult({
      resultKind: "input",
      executionId: EXECUTION_ID,
      writeId: "wr-1",
      replayed: true,
      bytesAccepted: 3,
      closeStdin: true,
      deliveryStatus: "handedOff",
      detail: "",
      operationId: "op-1",
      serverInstanceId: "srv-1",
      accepted: true,
      status: "running",
      label: "interactive",
      commandSummary: "python3 -i",
      cwd: "/mnt/archil",
      resources: { vcpuCount: 1, memSizeMib: 512 },
      createdAt: "2026-12-15T00:00:00.000Z",
      startedAt: null,
      exitedAt: null,
      deadlineAt: "2026-12-15T00:05:00.000Z",
      elapsedSeconds: 1,
      timeoutSeconds: 300,
      timeoutReached: false,
      stopRequested: null,
      stopReason: null,
      exitCode: null,
      signal: null,
      exitReason: null,
      startError: null,
      stdinOpen: true,
      terminal: false,
      outputClosed: false,
      totalOutputBytes: 4,
      outputLoss: null,
      invalidUtf8Observed: false,
      cleanup: { status: "notRequested", detail: "The execution environment is active." },
      durability: { status: "pending", detail: "Shared-disk finalization is not yet observed." },
      completionConfirmed: false,
      retention: { targetSeconds: 3600, expiresAt: null, expired: false },
      readFromCursor: "c0",
      nextCursor: "c1",
      earliestCursor: "c0",
      latestCursor: "c1",
      outputBytes: 0,
      unreadBytes: 4,
      hasMoreOutput: true,
      effectiveWaitSeconds: 2,
      observationComplete: false,
      output: [],
    });
    expect(text).toContain(`Execution: ${EXECUTION_ID}`);
    expect(text).toContain("Input wr-1 (replayed) handed off, 3 bytes accepted, close stdin");
    expect(text).toContain("Record: operation op-1; server srv-1");
    expect(text).toContain("Command: python3 -i (label: interactive)");
    expect(text).toContain(
      "Times: accepted 2026-12-15T00:00:00.000Z; started not yet; exited not yet; deadline 2026-12-15T00:05:00.000Z",
    );
    expect(text).toContain("Status: Running for 1s; stdin open");
    expect(text).toContain("Cleanup not requested: the execution environment is active.");
    expect(text).toContain("Durability pending: Shared-disk finalization is not yet observed.");
    expect(text).toContain(
      "Page: total 4 bytes; page 0 bytes; read from c0; next c1; earliest c0; latest c1; unread 4 bytes; wait up to 2s",
    );
    expect(text).toContain("Output: none");
    expect(text).not.toContain("not replayed");
    expect(text).not.toContain("closeStdin");
  });
});

describe("list_processes states", () => {
  it("renders empty listings, paging tokens, operation lookups and server info", () => {
    expect(renderResult({ resultKind: "listing", serverInstanceId: "srv", executions: [] })).toBe("Executions: none");
    const serverInfo = renderResult({
      resultKind: "listing",
      serverInstanceId: "srv",
      workspaceRoot: "/mnt/archil",
      contract: "0a1b2c3d",
      defaults: {
        cwd: "/mnt/archil",
        toolsDir: "/opt/tools",
        vcpuCount: 2,
        memSizeMib: 4096,
        timeoutSeconds: 600,
        image: { baseImage: "node:24" },
        user: "0:0",
      },
      capabilities: { stdin: true, terminal: { supported: true, cols: 80, rows: 24 } },
      limits: { maxConcurrentExecutions: 16, activeExecutions: 1, resultBytes: 40000 },
      executions: [],
      continuationToken: "tok-1",
    });
    expect(serverInfo).toBe(
      [
        "Workspace root: /mnt/archil",
        "Contract: 0a1b2c3d",
        "Defaults: cwd /mnt/archil; tools /opt/tools; 2 vCPU; 4096 MiB; 600s timeout; image baseImage node:24; user 0:0",
        "Capabilities: stdin; terminal 80x24",
        "Limits: maxConcurrentExecutions 16, activeExecutions 1, resultBytes 40000",
        "Executions: none",
        "Continue with continuationToken tok-1",
      ].join("\n"),
    );
    expect(
      renderResult({
        resultKind: "listing",
        serverInstanceId: "srv",
        executions: [],
        operation: {
          operationId: "op-1",
          status: "found",
          execution: {
            executionId: "exe-1",
            commandSummary: "echo hi",
            ...compactState({ status: "exited", exitCode: 0 }),
          },
        },
      }),
    ).toBe(["Operation op-1: found", "- exe-1: echo hi", "  exited with code 0 in 2s"].join("\n"));
    expect(
      renderResult({
        resultKind: "listing",
        serverInstanceId: "srv",
        executions: [],
        operation: { operationId: "op-2", status: "notFound" },
      }),
    ).toBe("Operation op-2: not found (a missing record does not prove the command never ran)");
    expect(
      renderResult({
        resultKind: "listing",
        serverInstanceId: "srv",
        executions: [],
        operation: { operationId: "op-3", status: "expired" },
      }),
    ).toContain("Operation op-3: expired (its record was discarded; this does not prove the command never ran)");
  });

  it("renders compact state details and verbose entries in listings", () => {
    expect(
      renderResult({
        resultKind: "listing",
        serverInstanceId: "srv",
        executions: [
          {
            executionId: "exe-1",
            commandSummary: "sleep 100",
            ...compactState({
              status: "exited",
              exitCode: null,
              stopRequested: "user",
              stopReason: "user",
              elapsedSeconds: 1.8,
              durability: {
                status: "unverified",
                detail: "The command was stopped before completing; writes it had not flushed with fsync may be lost.",
              },
              outputLoss: { reason: "spoolWriteFailed", droppedBytes: 12, exact: true },
            }),
          },
        ],
      }),
    ).toBe(
      [
        "Executions:",
        "- exe-1: sleep 100",
        "  stopped on request after 1.8s",
        "  Durability unverified: the command was stopped before completing; writes it had not flushed with fsync may be lost.",
        "  Output loss: 12 bytes dropped (spool write failed)",
      ].join("\n"),
    );
    const verbose = renderResult({
      resultKind: "listing",
      serverInstanceId: "srv",
      executions: [
        {
          resultKind: "execution",
          executionId: "exe-2",
          operationId: "op-2",
          serverInstanceId: "srv",
          accepted: true,
          status: "exited",
          label: "build",
          commandSummary: "make",
          cwd: "/mnt/archil",
          resources: { vcpuCount: 1, memSizeMib: 512 },
          createdAt: "2026-12-15T00:00:00.000Z",
          startedAt: "2026-12-15T00:00:00.100Z",
          exitedAt: "2026-12-15T00:00:00.200Z",
          deadlineAt: "2026-12-15T00:05:00.000Z",
          elapsedSeconds: 0.2,
          timeoutSeconds: 300,
          timeoutReached: false,
          stopRequested: null,
          stopReason: null,
          exitCode: 0,
          signal: null,
          exitReason: null,
          startError: null,
          stdinOpen: false,
          terminal: false,
          outputClosed: true,
          totalOutputBytes: 0,
          outputLoss: null,
          invalidUtf8Observed: false,
          cleanup: { status: "notRequired", detail: "No execution environment was created." },
          durability: { status: "confirmed", detail: "Confirmed." },
          completionConfirmed: true,
          retention: { targetSeconds: 3600, expiresAt: "2026-12-15T01:00:00.000Z", expired: false },
        },
      ],
    });
    expect(verbose).toContain("- exe-2 (build): make");
    expect(verbose).toContain("  Status: Exited with code 0 in 0.2s");
    expect(verbose).toContain("  Flags: output closed; completion confirmed");
    expect(verbose).not.toContain("State version");
    expect(verbose).not.toContain("  Command: make");
  });
});

describe("file tool states", () => {
  it("renders truncated, cut and past-end text pages", () => {
    const base = {
      resultKind: "file",
      path: "/mnt/archil/doc.txt",
      encoding: "utf8",
      content: "one\ntwo\n",
      sizeBytes: 100,
      etag: "etag",
      lastModified: "2026-12-15T00:00:00.000Z",
      startLine: 1,
      endLine: 2,
      totalLines: 10,
      truncated: true,
      nextOffset: 3,
    };
    expect(renderResult(base)).toBe(
      [
        "Path: /mnt/archil/doc.txt",
        "Lines 1-2 of 10, 100 bytes",
        "ETag: etag",
        "Modified: 2026-12-15T00:00:00.000Z",
        "Continue with offset 3",
        "Content:",
        "one",
        "two",
        "",
      ].join("\n"),
    );
    expect(renderResult({ ...base, nextOffset: 2, cutLine: 2, nextLineCharOffset: 5 })).toContain(
      "Continue with offset 2 and lineCharOffset 5 (line 2 was cut)",
    );
    expect(
      renderResult({
        ...base,
        content: "",
        startLine: 12,
        endLine: 11,
        truncated: false,
        nextOffset: undefined,
        cutLine: undefined,
        nextLineCharOffset: undefined,
        totalLines: 10,
        etag: null,
        lastModified: null,
        sizeBytes: null,
      }),
    ).toBe(["Path: /mnt/archil/doc.txt", "Line 12 (past end) of 10", "Content:", ""].join("\n"));
    expect(
      renderResult({
        ...base,
        totalLines: null,
        truncated: true,
        nextOffset: 3,
        cutLine: undefined,
        nextLineCharOffset: undefined,
      }),
    ).toContain("Lines 1-2, 100 bytes");
  });

  it("renders base64 chunks and whole files", () => {
    const base = {
      resultKind: "file",
      path: "/mnt/archil/bin.dat",
      encoding: "base64",
      content: "QUJD",
      sizeBytes: 3,
      etag: "etag",
      lastModified: "2026-12-15T00:00:00.000Z",
      offsetBytes: 0,
      truncated: false,
    };
    expect(renderResult(base)).toBe(
      [
        "Path: /mnt/archil/bin.dat",
        "Base64: 3 bytes",
        "ETag: etag",
        "Modified: 2026-12-15T00:00:00.000Z",
        "Content:",
        "QUJD",
      ].join("\n"),
    );
    expect(renderResult({ ...base, content: "", sizeBytes: 0 })).toContain("Base64: 0 bytes");
    expect(
      renderResult({
        ...base,
        sizeBytes: 1000,
        offsetBytes: 300,
        truncated: true,
        continuationToken: "tok",
        etag: null,
        lastModified: null,
      }),
    ).toBe(
      [
        "Path: /mnt/archil/bin.dat",
        "Base64: bytes 300-302 of 1000",
        "Continue with continuationToken tok",
        "Content:",
        "QUJD",
      ].join("\n"),
    );
  });

  it("renders writes, edits and stat results without absent fields", () => {
    expect(renderResult({ resultKind: "file", path: "/mnt/archil/a", sizeBytes: 1, mode: 493, etag: null })).toBe(
      "Wrote 1 byte to /mnt/archil/a; mode 493 (0755)",
    );
    expect(
      renderResult({
        resultKind: "file",
        path: "/mnt/archil/a",
        sizeBytes: 20,
        mode: 420,
        etag: null,
        replacements: 3,
        changedLines: [
          [1, 1],
          [4, 6],
        ],
      }),
    ).toBe(["Edited /mnt/archil/a: 3 replacements, changed lines 1, 4-6", "20 bytes; mode 420 (0644)"].join("\n"));
    expect(
      renderResult({
        resultKind: "file",
        path: "/mnt/archil/a",
        kind: "file",
        sizeBytes: 5,
        etag: null,
        lastModified: null,
        contentType: null,
      }),
    ).toBe("File /mnt/archil/a: 5 bytes");
    expect(
      renderResult({
        resultKind: "file",
        path: "/mnt/archil/d",
        kind: "directory",
        sizeBytes: null,
        etag: null,
        lastModified: null,
      }),
    ).toBe("Directory /mnt/archil/d");
    expect(
      renderResult({
        resultKind: "file",
        path: "/mnt/archil/d",
        kind: "directory",
        sizeBytes: null,
        etag: null,
        lastModified: "2026-12-15T00:00:00.000Z",
      }),
    ).toBe("Directory /mnt/archil/d: modified 2026-12-15T00:00:00.000Z");
  });

  it("renders recursive listings with exclusions and continuation", () => {
    expect(
      renderResult({
        resultKind: "files",
        path: "/mnt/archil",
        recursive: true,
        entries: [],
        excluded: { count: 2, directories: ["/mnt/archil/.git", "/mnt/archil/node_modules"] },
        continuationToken: "tok",
      }),
    ).toBe(
      [
        "Recursive listing of /mnt/archil:",
        "(empty)",
        "Excluded 2 directories: /mnt/archil/.git, /mnt/archil/node_modules",
        "Continue with continuationToken tok",
      ].join("\n"),
    );
    expect(
      renderResult({
        resultKind: "files",
        path: "/mnt/archil",
        recursive: true,
        entries: [{ path: "/mnt/archil/a", kind: "file", sizeBytes: 1, lastModified: null }],
        excluded: { count: 5, directories: ["/mnt/archil/.git"] },
      }),
    ).toBe(
      [
        "Recursive listing of /mnt/archil:",
        "- /mnt/archil/a — file, 1 byte",
        "Excluded 5 directories (first 1): /mnt/archil/.git",
      ].join("\n"),
    );
  });

  it("renders glob scan limits, exclusions and empty results", () => {
    expect(
      renderResult({
        resultKind: "files",
        directory: "/mnt/archil",
        pattern: "**/*.ts",
        paths: [],
        scannedEntries: 1,
        scanLimitReached: true,
        excluded: { count: 1, directories: ["/mnt/archil/node_modules"] },
        continuationToken: "tok",
      }),
    ).toBe(
      [
        "Search: **/*.ts in /mnt/archil",
        "Scanned: 1 entry, limit was reached",
        "Excluded 1 directory: /mnt/archil/node_modules",
        "Paths: none",
        "Continue with continuationToken tok",
      ].join("\n"),
    );
  });
});

describe("native read results", () => {
  it("renders a numbered tail page with the forward read before it", () => {
    expect(
      renderResult({
        resultKind: "file",
        path: "/mnt/archil/logs/app.log",
        encoding: "utf8",
        from: "end",
        content: "line 9\nline 10\n",
        sizeBytes: 70,
        etag: "etag-70",
        lastModified: "2026-12-17T22:45:42.000Z",
        startByte: 56,
        endByte: 70,
        startLine: 9,
        endLine: 10,
        totalLines: 10,
        previous: { offset: 7, limit: 2 },
      }),
    ).toBe(
      [
        "Path: /mnt/archil/logs/app.log",
        "End of file: lines 9-10 of 10",
        "Read at: size 70 bytes, ETag etag-70, modified 2026-12-17T22:45:42.000Z",
        "Earlier lines: offset 7 limit 2",
        "Content:",
        "line 9\nline 10\n",
      ].join("\n"),
    );
  });

  it("renders a tail page past the counted size with byte positions and the backward call", () => {
    const page = {
      resultKind: "file",
      path: "/mnt/archil/logs/test.log",
      encoding: "utf8",
      from: "end",
      content: "done\n",
      sizeBytes: 1088895,
      etag: "a694",
      lastModified: null,
      startByte: 1088890,
      endByte: 1088895,
      startLine: null,
      endLine: null,
      totalLines: null,
      previous: { beforeByte: 1088890 },
    };
    expect(renderResult(page)).toBe(
      [
        "Path: /mnt/archil/logs/test.log",
        "End of file: bytes 1088890-1088894 of 1088895 (line numbers are not counted past 1 MiB)",
        "Read at: size 1088895 bytes, ETag a694",
        'Earlier lines: from "end" with beforeByte 1088890',
        "Content:",
        "done\n",
      ].join("\n"),
    );
    expect(
      renderResult({ ...page, endByte: 1088893, startByte: 1000, cutLine: true, previous: { beforeByte: 1000 } }),
    ).toContain(
      'Before byte 1088893: bytes 1000-1088892 of 1088895 (line numbers are not counted past 1 MiB)\nRead at: size 1088895 bytes, ETag a694\nEarlier lines: from "end" with beforeByte 1000 (the first line starts before byte 1000)',
    );
    expect(
      renderResult({
        ...page,
        content: "",
        sizeBytes: 0,
        startByte: 0,
        endByte: 0,
        startLine: 1,
        endLine: 0,
        totalLines: 0,
        previous: undefined,
      }),
    ).toContain("End of file: empty");
  });

  it("renders grep matches with what was scanned, skipped and excluded, and why it stopped", () => {
    const page = {
      resultKind: "matches",
      pattern: "OperationBudget",
      regex: false,
      ignoreCase: false,
      directory: "/mnt/archil/packages",
      matches: [
        { path: "/mnt/archil/packages/a.ts", line: 22, text: "import { OperationBudget } from x;" },
        { path: "/mnt/archil/packages/b.js", line: 1, text: "…OperationBudget…", cut: true },
      ],
      filesScanned: 412,
      bytesRead: 3100000,
      skipped: { binary: 3, empty: 5 },
      excluded: { count: 1, directories: ["/mnt/archil/packages/a/node_modules"] },
      stoppedBy: "matchLimit",
      continuationToken: "tok",
    };
    expect(renderResult(page)).toBe(
      [
        'Search: "OperationBudget" (literal) in /mnt/archil/packages',
        "Scanned: 412 files, 3100000 bytes read; skipped 3 binary, 5 empty files, symlinks or special files",
        "Excluded 1 directory: /mnt/archil/packages/a/node_modules",
        "Stopped: the match limit was reached",
        "/mnt/archil/packages/a.ts:22:import { OperationBudget } from x;",
        "/mnt/archil/packages/b.js:1:…OperationBudget…",
        "Continue with continuationToken tok",
      ].join("\n"),
    );
    expect(
      renderResult({
        ...page,
        regex: true,
        ignoreCase: true,
        matches: [],
        filesScanned: 1,
        bytesRead: 1,
        skipped: { binary: 0, empty: 0 },
        excluded: undefined,
        restartedFile: "/mnt/archil/packages/a.ts",
        stoppedBy: null,
        continuationToken: undefined,
      }),
    ).toBe(
      [
        'Search: "OperationBudget" (regex, ignoring case) in /mnt/archil/packages',
        "Scanned: 1 file, 1 byte read",
        "Restarted: /mnt/archil/packages/a.ts changed during the search and was searched again from line 1",
        "Search complete",
        "No matches",
      ].join("\n"),
    );
    for (const [stoppedBy, line] of [
      ["resultBytes", "Stopped: the result byte limit was reached"],
      ["budget", "Stopped: the time budget ran out"],
      ["bytesLimit", "Stopped: this call read its 64 MiB limit"],
    ])
      expect(renderResult({ ...page, stoppedBy })).toContain(`\n${line}\n`);
    // A search that could not cover a file in full names it and does not call itself complete.
    expect(
      renderResult({
        ...page,
        matches: [],
        unsearched: {
          count: 5,
          earlier: 1,
          files: [
            { path: "/mnt/archil/packages/min.js", reason: "longLine" },
            { path: "/mnt/archil/logs/run.log", reason: "changed" },
            { path: "/mnt/archil/logs/job.log", reason: "grew", searchedBytes: 2097152, sizeBytes: 2100000 },
          ],
        },
        excluded: undefined,
        stoppedBy: null,
        continuationToken: undefined,
      }),
    ).toBe(
      [
        'Search: "OperationBudget" (literal) in /mnt/archil/packages',
        "Scanned: 412 files, 3100000 bytes read; skipped 3 binary, 5 empty files, symlinks or special files",
        'Not searched in full: 5 files (1 named on an earlier page, 1 not listed); search them with grep -n in exec_command, or read the end with read_file from "end"',
        "- /mnt/archil/packages/min.js: a line over 1 MiB was not searched; the lines around it were",
        "- /mnt/archil/logs/run.log: it changed on every read, so it was not searched",
        '- /mnt/archil/logs/job.log: grew from 2097152 to 2100000 bytes during the search; it was searched up to byte 2097152, so read what was appended with read_file from "end"',
        "Search finished, except for the files not searched in full",
        "No matches",
      ].join("\n"),
    );
  });

  it("renders symbolic links and special files in stat, listings and glob", () => {
    expect(
      renderResult({
        resultKind: "file",
        path: "/mnt/archil/link",
        kind: "special",
        sizeBytes: null,
        etag: null,
        lastModified: "2026-12-09T01:21:33.000Z",
      }),
    ).toBe(
      [
        "Symlink or special file /mnt/archil/link: the object API cannot read it or where it points; run readlink in exec_command.",
        "Modified: 2026-12-09T01:21:33.000Z",
      ].join("\n"),
    );
    expect(
      renderResult({
        resultKind: "files",
        path: "/mnt/archil",
        recursive: false,
        entries: [{ path: "/mnt/archil/link", kind: "special", sizeBytes: null, lastModified: null }],
      }),
    ).toBe(["Immediate listing of /mnt/archil:", "- /mnt/archil/link — symlink or special file"].join("\n"));
    expect(
      renderResult({
        resultKind: "files",
        directory: "/mnt/archil",
        pattern: "*",
        paths: ["/mnt/archil/a", "/mnt/archil/link"],
        special: ["/mnt/archil/link"],
        scannedEntries: 2,
        scanLimitReached: false,
      }),
    ).toBe(
      [
        "Search: * in /mnt/archil",
        "Scanned: 2 entries, limit was not reached",
        "Paths:",
        "/mnt/archil/a",
        "/mnt/archil/link (symlink or special file)",
      ].join("\n"),
    );
  });
});

describe("error results", () => {
  it("renders code, message, recovery and context without JSON syntax", () => {
    expect(
      renderResult({
        resultKind: "error",
        executionId: "exe-1",
        restartCursor: "c0",
        retryable: true,
        error: { code: "CURSOR_EXPIRED", message: "Output is gone.", recovery: "Continue from the restart cursor." },
      }),
    ).toBe(
      [
        "Error CURSOR_EXPIRED: Output is gone.",
        "Recovery: Continue from the restart cursor.",
        "executionId: exe-1",
        "restartCursor: c0",
        "retryable: true",
      ].join("\n"),
    );
    expect(
      renderResult({
        resultKind: "error",
        accepted: false,
        outputLoss: { reason: "reclaimed", droppedBytes: 120, exact: true },
        error: { code: "CURSOR_EXPIRED", message: "Output is gone.", recovery: "Continue." },
      }),
    ).toBe(
      [
        "Error CURSOR_EXPIRED: Output is gone.",
        "Recovery: Continue.",
        "accepted: false",
        "outputLoss:",
        "  reason: reclaimed",
        "  droppedBytes: 120",
        "  exact: true",
      ].join("\n"),
    );
    expect(
      renderResult({
        resultKind: "error",
        editIndex: 0,
        matchCount: 2,
        matchLines: [1, 4],
        nearestLines: null,
        error: { code: "EDIT_AMBIGUOUS", message: "Ambiguous.", recovery: "Make unique." },
      }),
    ).toContain(["matchCount: 2", "matchLines: 1, 4", "nearestLines: none"].join("\n"));
    expect(
      renderResult({
        resultKind: "error",
        editIndex: 1,
        nearestLines: "1\talpha\n3\tgamma",
        error: { code: "EDIT_NO_MATCH", message: "Not found.", recovery: "Copy exact text." },
      }),
    ).toContain(["nearestLines:", "  1\talpha", "  3\tgamma"].join("\n"));
  });
});

describe("budget accounting", () => {
  it("measures the rendered UTF-8 text bytes exactly", () => {
    const result = execution({
      output: [{ stream: "stdout", data: "héllo\n" }],
    });
    const text = renderResult(result);
    expect(textBytes(text)).toBe(Buffer.byteLength(text, "utf8"));
    expect(resultBytes(result)).toBe(Buffer.byteLength(text, "utf8"));
    expect(resultBytes(result)).toBeGreaterThan(text.length - 1);
  });
});

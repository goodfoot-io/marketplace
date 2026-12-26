/**
 * Covers the model-visible plain-text contract for every tool result shape:
 * the actionability-reviewed v2 examples, running and terminal execution
 * states, verbose records, paging, files, listings, errors and byte budgets.
 *
 * @summary Plain-text rendering tests for every tool result state
 */

import { describe, expect, it } from "vitest";
import { signalExitReason, signalledExitReason } from "../src/execution-manager.js";
import { DURABILITY_ACTIONS, renderListingHeader, renderResult, renderStatusLine } from "../src/response-text.js";
import { resultBytes, textBytes } from "../src/result-budget.js";
import { parseToolText } from "./live/plain-text.js";

const EXECUTION_ID = "exe-7f3a1c9e2b4d-9a8b7c6d5e4f3a2b";
const CURSOR = "AQAAAA4B7hQw9xYp2LmN";
/** The handle line of a resting result with nothing after its page. */
const FINAL = `Execution ${EXECUTION_ID} is the handle for this run; final result; nothing after this page`;
/**
 * The handle line of a result whose run can still change.
 *
 * @param cursor - The cursor the line names
 * @param until - What `until: "exit"` waits for
 * @returns The handle line
 */
const RUNNING = (cursor = CURSOR, until = "the end") =>
  `Execution ${EXECUTION_ID} is the handle for this run; next: read_process executionId=${EXECUTION_ID} cursor=${cursor} (until: "exit" waits for ${until})`;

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
        resting: true,
        operationId: "op-1",
        resources: { vcpuCount: 2, memSizeMib: 4096 },
        output: [{ stream: "stdout", data: "hello\n" }],
      }),
      [FINAL, "Exited with code 0 in 0.2s", "Run: 2 vCPU, 4096 MiB; operationId op-1", "Output:", "hello", ""].join(
        "\n",
      ),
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
        shownFrom: 0,
        shownTo: 6,
        outputEnd: 18,
        outputStart: 0,
        output: [{ stream: "stdout", data: "hello\n" }],
      }),
      [
        RUNNING(),
        "Running for 2s",
        `Shown: bytes 0–6 of 18; 12 bytes after are unread; rest: the call on line 1; end: read_process executionId=${EXECUTION_ID} from: "end"`,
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
        RUNNING("AQAAAAkA3f9Kx2mZq7Lp"),
        "Input wr-1a2b3c4d5e6f7a8b handed off; still running (0.7s elapsed), stdin open",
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
        resting: true,
        output: [{ stream: "stdout", data: "working\n" }],
      }),
      [
        FINAL,
        "Stopped on request after 1.8s",
        `Durability unverified: the command was stopped before completing; writes it had not flushed with fsync may be lost — ${DURABILITY_ACTIONS.unverified}`,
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
            quietSeconds: 3.1,
            outputSeen: true,
            totalOutputBytes: 812,
            operationId: "op-dev",
            resources: { vcpuCount: 2, memSizeMib: 4096 },
          },
        ],
      },
      [
        "Executions on this server instance (srv-7f3a1c9e2b4d5678): 1 listed",
        `- ${EXECUTION_ID} (dev server): npm run dev`,
        "  running for 12.4s, quiet for 3.1s, stdin open, 812 bytes output",
        "  Run: 2 vCPU, 4096 MiB; operationId op-dev",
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
  it("says final and omits false details from a complete finished page", () => {
    expect(renderResult(execution({ nextCursor: CURSOR, resting: true }))).toBe(
      [FINAL, "Exited with code 0 in 0.2s"].join("\n"),
    );
  });

  it("names the next call while starting, running, paged, or still settling", () => {
    expect(renderResult(execution({ status: "starting", exitCode: null, elapsedSeconds: 0.5 }))).toBe(
      [RUNNING(), "Starting for 0.5s"].join("\n"),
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
    ).toContain("Still starting after 35s");
    expect(renderResult(execution({ status: "running", exitCode: null, elapsedSeconds: 1.2 }))).toBe(
      [RUNNING(), "Running for 1.2s"].join("\n"),
    );
    expect(
      renderResult(
        execution({
          resting: true,
          hasMoreOutput: true,
          unreadBytes: 4,
          shownFrom: 0,
          shownTo: 1,
          outputEnd: 5,
          outputStart: 0,
          output: [{ stream: "stdout", data: "x" }],
        }),
      ),
    ).toContain("4 bytes after are unread");
    expect(
      renderResult(
        execution({
          cleanup: { status: "inProgress", detail: "Stopping the execution environment." },
          durability: { status: "pending", detail: "Shared-disk finalization is not yet observed." },
        }),
      ),
    ).toBe(
      [
        RUNNING(CURSOR, "the final state"),
        "Exited with code 0 in 0.2s",
        "Cleanup in progress: Stopping the execution environment.",
        `Durability pending: Shared-disk finalization is not yet observed — ${DURABILITY_ACTIONS.pending}`,
      ].join("\n"),
    );
  });

  it("shows signal exits, stop reasons, timeout flags and pending stop requests", () => {
    expect(
      renderResult(
        execution({
          resting: true,
          exitCode: -1,
          elapsedSeconds: 2,
          exitReason: signalledExitReason(true),
        }),
      ),
    ).toBe(
      [
        FINAL,
        "Ended by signal (exit code -1) after 2s: A signal ended the command, and Archil reports this as exit code -1 without naming the signal (the command ran kill, pkill or killall, which may have stopped its own shell)",
      ].join("\n"),
    );
    expect(
      renderResult(
        execution({ resting: true, exitCode: 135, elapsedSeconds: 2, exitReason: signalExitReason(135) ?? "missing" }),
      ),
    ).toBe([FINAL, "Exited with code 135 in 2s: Killed by SIGBUS (signal 7), reported as exit code 135"].join("\n"));
    // A state fact after the reason stays separable: the reason holds no "; " and no closing period.
    expect(
      renderResult(
        execution({
          exitCode: 141,
          elapsedSeconds: 2,
          exitReason: signalExitReason(141) ?? "missing",
          stopRequested: "user",
        }),
      ),
    ).toContain(
      "Exited with code 141 in 2s: Killed by SIGPIPE (signal 13), reported as exit code 141: a pipeline stage wrote after its reader, such as head, closed, and pipefail makes that the pipeline's status; stop requested: user",
    );
    expect(
      renderResult(
        execution({
          resting: true,
          exitCode: null,
          elapsedSeconds: 1,
          stopRequested: "timeout",
          stopReason: "timeout",
          timeoutReached: true,
        }),
      ),
    ).toBe([FINAL, "Stopped on timeout after 1s"].join("\n"));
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

  it("says when a lost run was last heard from, where a record came from and whether a stop was delivered", () => {
    const lost = renderResult(
      execution({
        status: "unknown",
        exitCode: null,
        elapsedSeconds: 735,
        sinceContactSeconds: 40,
        stopRequested: "user",
        stopDelivery: "notDelivered",
        stopReason: "interrupted",
        exitReason: "The server instance ended while it was running.",
        earlierInstance: true,
        outputRetained: false,
      }),
    );
    expect(lost).toContain("Outcome unknown after 735s");
    expect(lost).toContain(
      "; last contact 40s ago; from an earlier server instance, no output kept; stop requested: user (not delivered: no live connection to the command)",
    );
    expect(renderResult(execution({ status: "running", exitCode: null, outputRetained: false }))).toContain(
      "from another live server instance, no output kept",
    );
    expect(
      renderResult(execution({ status: "unknown", exitCode: null, stopRequested: "user", stopDelivery: "failed" })),
    ).toContain("stop requested: user (sending it failed)");
  });

  it("never tells the caller to wait on another instance's record whose durability is still pending", () => {
    const text = renderResult(
      execution({ durability: { status: "pending", detail: "Recorded elsewhere." }, outputRetained: false }),
    );
    expect(text).toContain("Durability pending: Recorded elsewhere — the instance that ran it confirms it");
    expect(text).not.toContain('until: "exit"');
  });

  it("parses back a signal reason, the state facts after it and the window line with the live result parser", () => {
    for (const [exitCode, exitReason] of [
      [141, signalExitReason(141, true) ?? "missing"],
      [-1, signalledExitReason(true)],
    ] as const) {
      const text = renderResult(execution({ exitCode, elapsedSeconds: 2, exitReason, stopRequested: "user" }));
      expect(parseToolText("exec_command", text, false)).toMatchObject({ exitCode, exitReason, stopRequested: "user" });
    }
    // A tail read reports its skipped bytes on the window line with a hint, which the parser must still count.
    const tail = renderResult(
      execution({
        exitCode: 3,
        elapsedSeconds: 2,
        skippedBytes: 40,
        unreadBytes: 12,
        shownFrom: 40,
        shownTo: 52,
        outputEnd: 64,
        outputStart: 0,
      }),
    );
    expect(tail).toContain('the 40 earlier bytes are not shown (from: "start" reads them)');
    expect(parseToolText("read_process", tail, false)).toMatchObject({
      exitCode: 3,
      skippedBytes: 40,
      unreadBytes: 12,
    });
  });

  it("shows failed starts and unknown outcomes with their causes", () => {
    expect(
      renderResult(
        execution({
          status: "failedToStart",
          exitCode: null,
          resting: true,
          startError: { code: "BOOTSTRAP_FAILED", message: "The guest bootstrap failed." },
        }),
      ),
    ).toBe(
      [FINAL, "Failed to start: BOOTSTRAP_FAILED — The guest bootstrap failed; the command did not run"].join("\n"),
    );
    expect(
      renderResult(
        execution({
          status: "unknown",
          exitCode: null,
          resting: true,
          operationId: "op-9",
          exitReason: "The provider connection closed before the exit status was observed.",
        }),
      ),
    ).toBe(
      [
        FINAL,
        "Outcome unknown after 0.2s: The provider connection closed before the exit status was observed; the command may have run — look it up with list_processes operationId=op-9 before running it again",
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
        shownFrom: 40,
        shownTo: 42,
        outputEnd: 54,
        outputStart: 0,
        replayed: true,
        cleanup: { status: "unverified", detail: "Cleanup was not attempted: provider unreachable." },
        outputLoss: { reason: "transcriptLimit", droppedBytes: 2048, exact: true },
        output: [{ stream: "stdout", data: "a\n" }],
      }),
    );
    expect(text).toContain(`Execution ${EXECUTION_ID} (replayed) is the handle for this run; next: `);
    expect(text).toContain("\nRunning for 2s; stdin open\n");
    expect(text).toContain(
      'Shown: bytes 40–42 of 54; the 40 earlier bytes are not shown (from: "start" reads them); 12 bytes after are unread',
    );
    expect(text).toContain("Cleanup unverified: Cleanup was not attempted: provider unreachable.");
    expect(text).toContain("Output loss: 2048 bytes dropped (transcript limit)");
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
        resting: true,
        output: [
          { stream: "stdout", data: "out\n" },
          { stream: "stderr", data: "err\n" },
          { stream: "stdout", data: "more" },
        ],
      }),
    );
    expect(text).toBe(
      [FINAL, "Exited with code 0 in 0.2s", "Output:", "[stdout]", "out", "[stderr]", "err", "[stdout]", "more"].join(
        "\n",
      ),
    );
  });
});

describe("renderStatusLine", () => {
  it.each([
    ["starting", execution({ status: "starting", exitCode: null, elapsedSeconds: 0.5 }), "Starting for 0.5s"],
    [
      "slow to start",
      execution({ status: "starting", exitCode: null, elapsedSeconds: 35, startingForSeconds: 35 }),
      "Still starting after 35s",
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
        RUNNING(CURSOR, "the final state"),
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
        ...compactState({ status: "exited", exitCode: 0, elapsedSeconds: 0.1, resting: true }),
      }),
    ).toBe([FINAL, "Input wr-3 (replayed) handed off; exited with code 0 in 0.1s"].join("\n"));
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
      cleanup: { status: "notRequired", detail: "Serverless execution environments are retired by the provider." },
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
    expect(text).toContain("Cleanup not required: Serverless execution environments are retired by the provider.");
    expect(text).toContain(
      "Durability pending: Shared-disk finalization is not yet observed — read again with the next cursor on the latest Page: line",
    );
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
    expect(renderResult({ resultKind: "listing", serverInstanceId: "srv", executions: [] })).toBe(
      "Executions on this server instance (srv): none",
    );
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
        "Executions on this server instance (srv): none",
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
    ).toBe(
      ["Operation op-1: found on this server instance", "- exe-1: echo hi", "  exited with code 0 in 2s"].join("\n"),
    );
    expect(
      renderResult({
        resultKind: "listing",
        serverInstanceId: "srv",
        executions: [],
        operation: { operationId: "op-2", status: "notFound" },
      }),
    ).toBe("Operation op-2: not found on this server instance (a missing record does not prove the command never ran)");
    expect(
      renderResult({
        resultKind: "listing",
        serverInstanceId: "srv",
        executions: [],
        operation: { operationId: "op-3", status: "expired" },
      }),
    ).toContain(
      "Operation op-3: expired on this server instance (its record was discarded; this does not prove the command never ran)",
    );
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
        "Executions on this server instance (srv): 1 listed",
        "- exe-1: sleep 100",
        "  stopped on request after 1.8s",
        `  Durability unverified: the command was stopped before completing; writes it had not flushed with fsync may be lost — ${DURABILITY_ACTIONS.unverified}`,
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

describe("checkout holds", () => {
  const PATHS = ["/mnt/archil/a", "/mnt/archil/b"];

  it.each([
    [{ state: "held" }, "held"],
    [
      { state: "releasing", checkingUntil: "2026-12-18T00:20:00.000Z" },
      "releasing (checking until 2026-12-18T00:20:00.000Z)",
    ],
    [{ state: "released" }, "released"],
    [
      { state: "releaseUnconfirmed", reason: "still held: /mnt/archil/a (active, another client)" },
      "release unconfirmed: still held: /mnt/archil/a (active, another client)",
    ],
  ])("renders the Checkout line for hold %o", (hold, text) => {
    const rendered = renderResult(execution({ checkout: { paths: PATHS, hold } }));
    expect(rendered).toContain(`Checkout: /mnt/archil/a, /mnt/archil/b — ${text}`);
  });

  it("names the first paths of a long checkout and counts the rest, so the line stays within a result", () => {
    // Sixteen paths of about 3.9 KB each, the most a call may name, would make a 63 KB line.
    const long = Array.from({ length: 16 }, (_, index) => `/mnt/archil/near-${String(index)}/${"s".repeat(3900)}`);
    const rendered = renderResult(execution({ checkout: { paths: long, hold: { state: "released" } } }));
    const line = rendered.split("\n").find((text) => text.startsWith("Checkout: ")) ?? "";
    expect(line).toBe(`Checkout: ${long[0] ?? ""} and 15 more paths — released`);
    const short = Array.from({ length: 20 }, (_, index) => `/mnt/archil/p${String(index)}/${"d".repeat(60)}`);
    const shortLine =
      renderResult(execution({ checkout: { paths: short } }))
        .split("\n")
        .find((text) => text.startsWith("Checkout: ")) ?? "";
    expect(shortLine).toMatch(/^Checkout: \/mnt\/archil\/p0\/d+, .+ and \d+ more paths$/u);
    expect(shortLine.length).toBeLessThan(1200);
  });

  it("renders a starting execution's checkout with its paths only", () => {
    const rendered = renderResult(execution({ status: "starting", exitCode: null, checkout: { paths: PATHS } }));
    expect(rendered).toContain("Checkout: /mnt/archil/a, /mnt/archil/b");
    expect(rendered).not.toContain("Checkout: /mnt/archil/a, /mnt/archil/b —");
  });

  it("renders the Checkout line on listing entries", () => {
    const rendered = renderResult({
      resultKind: "listing",
      serverInstanceId: "srv",
      executions: [
        {
          executionId: "exe-1",
          commandSummary: "make test",
          ...compactState({ checkout: { paths: PATHS, hold: { state: "held" } } }),
        },
      ],
    });
    expect(rendered).toContain("  Checkout: /mnt/archil/a, /mnt/archil/b — held");
  });

  it("renders listed holds with their state and holder", () => {
    const rendered = renderResult({
      resultKind: "listing",
      serverInstanceId: "srv",
      executions: [],
      checkouts: {
        status: "listed",
        entries: [
          { path: "/mnt/archil/a", state: "active", holder: { executionId: "exe-1", label: "long tests" } },
          { path: "/mnt/archil/b", state: "orphaned", holder: "another client" },
          { path: "inode 6 (path unresolved)", state: "pending", holder: "another client" },
          { path: "/mnt/archil/c", state: "pending", holder: { executionId: "exe-2" } },
          { path: "/mnt/archil", state: "active", holder: "this server's running executions" },
          { path: "/mnt/archil", state: "orphaned", holder: "implicit mount-root delegation" },
        ],
        more: 3,
      },
    });
    expect(rendered).toContain("Checkouts:");
    expect(rendered).toContain('/mnt/archil/a (active, held by exe-1 "long tests")');
    expect(rendered).toContain("/mnt/archil/b (orphaned, held by another client)");
    expect(rendered).toContain("inode 6 (path unresolved) (pending, queued by another client)");
    expect(rendered).toContain("/mnt/archil/c (pending, queued by exe-2)");
    expect(rendered).toContain("/mnt/archil (active, held by this server's running executions)");
    expect(rendered).toContain(
      "/mnt/archil (orphaned, implicit mount-root delegation of a writing mount; does not block the file tools)",
    );
    expect(rendered).not.toContain("pending, held by");
    expect(rendered).toContain("3 more");
  });

  it("says an empty listing has no holds and a failed one is unavailable, never none", () => {
    const listing = (checkouts: Record<string, unknown>) =>
      renderResult({ resultKind: "listing", serverInstanceId: "srv", executions: [], checkouts });
    expect(listing({ status: "listed", entries: [], more: 0 })).toContain("Checkouts: none");
    const unavailable = listing({ status: "unavailable", reason: "disk API down" });
    expect(unavailable).toContain("Checkouts: listing unavailable (disk API down)");
    expect(unavailable).not.toContain("Checkouts: none");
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

  it("renders the Content MD5 of whole-file reads, writes and edits on its own line", () => {
    const md5 = "0cc175b9c0f1b6a831c399e269772661";
    const page = {
      resultKind: "file",
      path: "/mnt/archil/a",
      encoding: "utf8",
      content: "a",
      sizeBytes: 1,
      etag: "etag-1",
      lastModified: null,
      contentMd5: md5,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: false,
    };
    expect(renderResult(page)).toBe(
      ["Path: /mnt/archil/a", "Line 1 of 1, 1 byte", "ETag: etag-1", `Content MD5: ${md5}`, "Content:", "a"].join("\n"),
    );
    const tail = renderResult({
      ...page,
      from: "end",
      startByte: 0,
      endByte: 1,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      truncated: undefined,
    });
    expect(tail.split("\n")).toContain(`Content MD5: ${md5}`);
    const chunk = renderResult({
      resultKind: "file",
      path: "/mnt/archil/a",
      encoding: "base64",
      content: "YQ==",
      sizeBytes: 1,
      etag: null,
      lastModified: null,
      contentMd5: md5,
      offsetBytes: 0,
      truncated: false,
    });
    expect(chunk.split("\n")).toContain(`Content MD5: ${md5}`);
    expect(
      renderResult({ resultKind: "file", path: "/mnt/archil/a", sizeBytes: 1, mode: 420, etag: "e", contentMd5: md5 }),
    ).toBe(["Wrote 1 byte to /mnt/archil/a; mode 420 (0644)", "ETag: e", `Content MD5: ${md5}`].join("\n"));
    const edited = renderResult({
      resultKind: "file",
      path: "/mnt/archil/a",
      sizeBytes: 1,
      mode: 420,
      etag: "e",
      contentMd5: md5,
      replacements: 1,
      changedLines: [[1, 1]],
    });
    expect(edited).toBe(
      [
        "Edited /mnt/archil/a: 1 replacement, changed line 1",
        "1 byte; mode 420 (0644); ETag: e",
        `Content MD5: ${md5}`,
      ].join("\n"),
    );
    for (const [tool, text] of [
      ["read_file", renderResult(page)],
      ["read_file", chunk],
      [
        "write_file",
        renderResult({
          resultKind: "file",
          path: "/mnt/archil/a",
          sizeBytes: 1,
          mode: 420,
          etag: "e",
          contentMd5: md5,
        }),
      ],
      ["edit_file", edited],
    ] as const)
      expect(parseToolText(tool, text, false), tool).toMatchObject({ contentMd5: md5 });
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

describe("result headers", () => {
  const HANDLE = `Execution ${EXECUTION_ID} is the handle for this run; `;
  const NEXT = `next: read_process executionId=${EXECUTION_ID} cursor=${CURSOR}`;
  const END_CALL = `end: read_process executionId=${EXECUTION_ID} from: "end"`;
  const firstLine = (result: Record<string, unknown>): string => renderResult(result).split("\n")[0] ?? "";

  it.each([
    ["starting", { status: "starting", exitCode: null }, `${NEXT} (until: "exit" waits for the end)`],
    ["running", { status: "running", exitCode: null }, `${NEXT} (until: "exit" waits for the end)`],
    [
      "ended but still settling",
      { durability: { status: "pending", detail: "Not yet known." } },
      `${NEXT} (until: "exit" waits for the final state)`,
    ],
    [
      "resting with output after the page unread",
      { resting: true, unreadBytes: 40, hasMoreOutput: true },
      `final result; the rest: read_process executionId=${EXECUTION_ID} cursor=${CURSOR}`,
    ],
    ["resting after a head page that holds everything", { resting: true }, "final result; nothing after this page"],
    [
      "resting after a read of the end",
      { resting: true, skippedBytes: 900, shownFrom: 900, shownTo: 1000, outputEnd: 1000, outputStart: 0 },
      "final result; nothing after this page",
    ],
  ])("names the next call or the final result when %s", (_name, extra, ending) => {
    const result = execution(extra);
    expect(firstLine(result)).toBe(`${HANDLE}${ending}`);
    const text = renderResult(result);
    expect(text).not.toContain("Next cursor");
    expect(text.split(CURSOR).length).toBeLessThanOrEqual(2);
  });

  it("puts the label and the replay on the handle line", () => {
    expect(firstLine(execution({ label: "build", replayed: true, resting: true }))).toBe(
      `Execution ${EXECUTION_ID} (label: build) (replayed) is the handle for this run; final result; nothing after this page`,
    );
  });

  it("opens a write_stdin result with the handle line, then the input line", () => {
    const text = renderResult({
      resultKind: "input",
      executionId: EXECUTION_ID,
      writeId: "w1",
      deliveryStatus: "handedOff",
      ...compactState({ stdinOpen: true, elapsedSeconds: 0.7 }),
    });
    expect(text.split("\n").slice(0, 2)).toEqual([
      `${HANDLE}${NEXT} (until: "exit" waits for the end)`,
      "Input w1 handed off; still running (0.7s elapsed), stdin open",
    ]);
  });

  it("shows the run's resources and operationId on a Run line, and only when the result carries them", () => {
    const facts = { operationId: "op-5f1c", resources: { vcpuCount: 2, memSizeMib: 4096 } };
    const first = renderResult(execution({ resting: true, ...facts })).split("\n");
    expect(first[2]).toBe("Run: 2 vCPU, 4096 MiB; operationId op-5f1c");
    expect(renderResult(execution({ resting: true }))).not.toContain("Run:");
    // A compact result with an operationId stays compact.
    expect(renderResult(execution({ resting: true, ...facts }))).not.toContain("Record:");
    const listing = renderResult({
      resultKind: "listing",
      serverInstanceId: "srv-1",
      executions: [
        { executionId: "exe-1", commandSummary: "make", ...compactState({ status: "exited", exitCode: 0 }), ...facts },
      ],
    });
    expect(listing.split("\n").slice(1)).toEqual([
      "- exe-1: make",
      "  exited with code 0 in 2s",
      "  Run: 2 vCPU, 4096 MiB; operationId op-5f1c",
    ]);
  });

  it.each([
    [
      "bytes after the page unread",
      { unreadBytes: 73728, shownFrom: 0, shownTo: 24576, outputEnd: 98304, outputStart: 0 },
      `Shown: bytes 0–24576 of 98304; 73728 bytes after are unread; rest: the call on line 1; ${END_CALL}`,
    ],
    [
      "earlier bytes skipped",
      { skippedBytes: 30000, shownFrom: 30000, shownTo: 30412, outputEnd: 30412, outputStart: 0 },
      'Shown: bytes 30000–30412 of 30412; the 30000 earlier bytes are not shown (from: "start" reads them)',
    ],
    [
      "output dropped before the retained start",
      { shownFrom: 1048576, shownTo: 1073152, outputEnd: 1073152, outputStart: 1048576 },
      "Shown: bytes 1048576–1073152 of 1073152; output before byte 1048576 was dropped (see Output loss)",
    ],
    [
      "skipped and dropped together",
      { skippedBytes: 11424, shownFrom: 1060000, shownTo: 1073152, outputEnd: 1073152, outputStart: 1048576 },
      'Shown: bytes 1060000–1073152 of 1073152; the 11424 earlier retained bytes are not shown (from: "start" reads them); output before byte 1048576 was dropped (see Output loss)',
    ],
  ])("states the window when %s", (_name, extra, line) => {
    const lines = renderResult(execution({ resting: true, ...extra })).split("\n");
    expect(lines).toContain(line);
  });

  it("prints no window line for a cursor page that starts past byte 0 and holds the rest", () => {
    const text = renderResult(
      execution({ resting: true, shownFrom: 4096, shownTo: 8000, outputEnd: 8000, outputStart: 0 }),
    );
    expect(text).not.toContain("Shown:");
    expect(text).not.toContain("earlier");
  });

  it("announces the tail marker on the window line and puts it on its own line", () => {
    const base = {
      resting: true,
      unreadBytes: 13843,
      hasMoreOutput: true,
      shownFrom: 0,
      shownTo: 18432,
      outputEnd: 32275,
      outputStart: 0,
    };
    const ended = renderResult(
      execution({
        ...base,
        output: [{ stream: "stdout", data: "head\n" }],
        tail: { from: 26131, to: 32275, output: [{ stream: "stdout", data: "tail\n" }], lineBreakAdded: false },
      }),
    );
    expect(ended).toContain(
      `Shown: bytes 0–18432 of 32275, then the last 6144 bytes (26131–32275) after the "[… 7699 bytes not shown …]" marker; rest: the call on line 1; ${END_CALL}`,
    );
    expect(ended.endsWith("Output:\nhead\n[… 7699 bytes not shown …]\ntail\n")).toBe(true);
    const midLine = renderResult(
      execution({
        ...base,
        output: [{ stream: "stdout", data: "head without newline" }],
        tail: { from: 26131, to: 32275, output: [{ stream: "stdout", data: "tail\n" }], lineBreakAdded: true },
      }),
    );
    expect(midLine).toContain('after the "[… 7699 bytes not shown; line break added …]" marker');
    expect(
      midLine.endsWith("Output:\nhead without newline\n[… 7699 bytes not shown; line break added …]\ntail\n"),
    ).toBe(true);
  });

  it("labels each stream of the tail after the marker when streams are interleaved", () => {
    const text = renderResult(
      execution({
        resting: true,
        unreadBytes: 100,
        shownFrom: 0,
        shownTo: 300,
        outputEnd: 600,
        outputStart: 0,
        output: [{ stream: "stdout", data: "out\n" }],
        tail: { from: 500, to: 600, output: [{ stream: "stderr", data: "err\n" }], lineBreakAdded: false },
      }),
    );
    expect(text.endsWith("Output:\n[stdout]\nout\n[… 200 bytes not shown …]\n[stderr]\nerr\n")).toBe(true);
  });

  it("says how long a running call waited and how long the command has been quiet", () => {
    const running = execution({
      status: "running",
      exitCode: null,
      elapsedSeconds: 42,
      waitedSeconds: 10,
      quietSeconds: 31.2,
      outputSeen: true,
    });
    expect(renderResult(running).split("\n")[1]).toBe(
      "Running for 42s; waited 10s; quiet for 31.2s (output redirected to a file is not shown here: read it with read_file)",
    );
    const silent = execution({
      status: "running",
      exitCode: null,
      elapsedSeconds: 5,
      waitedSeconds: 5,
      quietSeconds: 5,
      outputSeen: false,
    });
    expect(renderResult(silent).split("\n")[1]).toBe(
      "Running for 5s; waited 5s; no output yet (output redirected to a file is not shown here: read it with read_file)",
    );
    expect(renderStatusLine({ status: "running", elapsedSeconds: 42, quietSeconds: 31.2, outputSeen: true })).toBe(
      "Running for 42s; quiet for 31.2s",
    );
  });

  it("heads a listing with this server instance, the count and the completed runs it hides", () => {
    expect(renderListingHeader("srv-1", 0, 0)).toBe("Executions on this server instance (srv-1): none");
    expect(renderListingHeader("srv-1", 2, 0)).toBe("Executions on this server instance (srv-1): 2 listed");
    expect(renderListingHeader("srv-1", 0, 3)).toBe(
      "Executions on this server instance (srv-1): none; 3 completed hidden (includeCompleted: true)",
    );
    expect(renderResult({ resultKind: "listing", serverInstanceId: "srv-1", executions: [], hiddenCompleted: 3 })).toBe(
      "Executions on this server instance (srv-1): none; 3 completed hidden (includeCompleted: true)",
    );
    const running = renderResult({
      resultKind: "listing",
      serverInstanceId: "srv-1",
      hiddenCompleted: 1,
      executions: [
        {
          executionId: "exe-1",
          label: "build",
          commandSummary: "yarn test",
          ...compactState({ elapsedSeconds: 42, quietSeconds: 31.2, outputSeen: true, totalOutputBytes: 18213 }),
        },
      ],
    });
    expect(running.split("\n")).toEqual([
      "Executions on this server instance (srv-1): 1 listed; 1 completed hidden (includeCompleted: true)",
      "- exe-1 (build): yarn test",
      "  running for 42s, quiet for 31.2s, 18213 bytes output",
    ]);
    const lookup = (status: string) =>
      renderResult({
        resultKind: "listing",
        serverInstanceId: "srv-1",
        executions: [],
        operation: { operationId: "op-1", status },
      });
    expect(lookup("notFound")).toBe(
      "Operation op-1: not found on this server instance (a missing record does not prove the command never ran)",
    );
    expect(lookup("expired")).toBe(
      "Operation op-1: expired on this server instance (its record was discarded; this does not prove the command never ran)",
    );
  });

  it("states what a start outcome means without guessing a cause", () => {
    expect(renderStatusLine({ status: "starting", elapsedSeconds: 31, startingForSeconds: 31 })).toBe(
      "Still starting after 31s",
    );
    expect(
      renderStatusLine({
        status: "failedToStart",
        exitCode: null,
        elapsedSeconds: 0.4,
        startError: { code: "PROVIDER_REJECTED", message: "bad image" },
      }),
    ).toBe("Failed to start: PROVIDER_REJECTED — bad image; the command did not run");
    expect(
      renderStatusLine({
        status: "unknown",
        exitCode: null,
        elapsedSeconds: 3,
        exitReason: "The connection closed before Archil confirmed the start.",
        operationId: "op-7",
      }),
    ).toBe(
      "Outcome unknown after 3s: The connection closed before Archil confirmed the start; the command may have run — look it up with list_processes operationId=op-7 before running it again",
    );
    const base = {
      status: "unknown",
      exitCode: null,
      elapsedSeconds: 3,
      exitReason: "The connection closed.",
      operationId: "op-7",
    };
    expect(renderStatusLine({ ...base, operationIdSet: true })).toBe(
      "Outcome unknown after 3s: The connection closed; the command may have run — look it up with list_processes operationId=op-7, then call exec_command with the same operationId and arguments to rejoin it rather than start a second run",
    );
    expect(renderStatusLine({ ...base, operationIdSet: false })).toBe(
      "Outcome unknown after 3s: The connection closed; the command may have run — no operationId was set, so a rerun starts a second command: check the command's side effects first (the server generated op-7, which list_processes operationId=op-7 still finds)",
    );
  });

  it("appends what to do to each durability state that needs it, in results, listings and verbose records", () => {
    const states = [
      ["pending", "Not yet known."],
      ["unverified", "The command was stopped before completing."],
      ["failed", "Archil reported a commit failure."],
    ] as const;
    for (const [status, detail] of states) {
      const compact = renderResult(execution({ durability: { status, detail } }));
      expect(compact).toContain(
        `Durability ${status}: ${lowerArticle(detail).replace(/\.$/u, "")} — ${DURABILITY_ACTIONS[status]}`,
      );
      const listing = renderResult({
        resultKind: "listing",
        serverInstanceId: "srv-1",
        executions: [
          { executionId: "exe-1", commandSummary: "make", ...compactState({ durability: { status, detail } }) },
        ],
      });
      expect(listing).toContain(`  Durability ${status}: ${lowerArticle(detail).replace(/\.$/u, "")} — `);
      expect(listing).not.toContain("cursor on line 1");
    }
    expect(DURABILITY_ACTIONS.pending).toBe('read again with the cursor on line 1; until: "exit" waits for it');
    expect(
      renderResult(
        execution({
          serverInstanceId: "srv-1",
          operationId: "op-1",
          durability: { status: "pending", detail: "Not yet known." },
        }),
      ),
    ).toContain(
      'Durability pending: Not yet known — read again with the next cursor on the latest Page: line; until: "exit" waits for it',
    );
    expect(renderResult(execution({ durability: { status: "confirmed", detail: "Confirmed." } }))).not.toContain(" — ");
  });
});

function lowerArticle(text: string): string {
  return text.replace(/^(The|A|An) /u, (article) => article.toLowerCase());
}

describe("result header review findings", () => {
  it("leaves the lookup advice out of listing entries, which are that lookup", () => {
    const unknown = {
      status: "unknown",
      exitCode: null,
      elapsedSeconds: 3,
      exitReason: "The connection closed.",
      operationId: "op-7",
    };
    const listing = renderResult({
      resultKind: "listing",
      serverInstanceId: "srv-1",
      executions: [],
      operation: {
        operationId: "op-7",
        status: "found",
        execution: { executionId: "exe-1", commandSummary: "make", ...compactState(unknown) },
      },
    });
    expect(listing.split("\n")).toContain(
      "  outcome unknown after 3s: The connection closed; the command may have run",
    );
    expect(listing).not.toContain("list_processes");
    expect(renderResult(execution({ ...unknown, resting: true }))).toContain(
      "look it up with list_processes operationId=op-7",
    );
  });

  it("keeps the redirected-output hint inside one status part", () => {
    const line = renderResult(
      execution({
        status: "running",
        exitCode: null,
        elapsedSeconds: 4,
        waitedSeconds: 1,
        quietSeconds: 2,
        outputSeen: true,
      }),
    ).split("\n")[1];
    expect(line?.split("; ")).toEqual([
      "Running for 4s",
      "waited 1s",
      "quiet for 2s (output redirected to a file is not shown here: read it with read_file)",
    ]);
  });
});
